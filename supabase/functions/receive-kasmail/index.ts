// supabase/functions/receive-kasmail/index.ts
//
// Receives Resend `email.received` webhooks and stores the full message.
//
// Resend webhooks only carry METADATA (from/to/subject/attachment ids) — never the
// body. The body (text + html) and attachment files must be fetched separately from
// the Resend Receiving API, which is what this function does.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   RESEND_API_KEY          required
//   RESEND_WEBHOOK_SECRET   recommended (whsec_..., from Resend → Webhooks → endpoint)
//   SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Backfill emails previously stored as "(no content)":
//   curl -X POST https://<ref>.supabase.co/functions/v1/receive-kasmail \
//     -H "Authorization: Bearer <SERVICE_ROLE_KEY>" \
//     -H "Content-Type: application/json" -d '{"action":"backfill"}'

import { createClient } from 'npm:@supabase/supabase-js@2.90.1'

const RESEND_API = 'https://api.resend.com'
// Domains Resend routes to us (comma-separated override via KASMAIL_DOMAINS)
const EMAIL_DOMAINS = (Deno.env.get('KASMAIL_DOMAINS') ?? 'kasmail.org,kasmail.com')
  .split(',')
  .map((d) => d.trim().toLowerCase())
const BUCKET = 'inbound-attachments'
// The previous handler stored "(No content)"; matched case-insensitively
const PLACEHOLDER_BODY = '(no content)'
const SIGNED_URL_TTL = 60 * 60 * 24 * 365 * 10 // 10 years
const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') ?? ''
const WEBHOOK_SECRET = Deno.env.get('RESEND_WEBHOOK_SECRET') ?? ''
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

const supabase = createClient(Deno.env.get('SUPABASE_URL') ?? '', SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
})

interface StoredAttachment {
  name: string
  type: string
  size: number
  url: string
  path: string
  inline: boolean
  content_id: string | null
}

interface ReceivedEmail {
  id: string
  from: string
  to: string[] | string
  cc?: string[] | null
  subject: string | null
  html: string | null
  text: string | null
  created_at: string
}

interface WebhookData {
  email_id: string
  from: string
  to: string[] | string
  cc?: string[] | null
  subject: string | null
  created_at: string
}

interface ReceivedAttachment {
  id: string
  filename: string | null
  size: number | null
  content_type: string | null
  content_disposition: string | null
  content_id: string | null
  download_url: string
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

// ─── Resend API ──────────────────────────────────────────────────────────────

async function resend<T>(path: string): Promise<T> {
  const res = await fetch(`${RESEND_API}${path}`, {
    headers: { Authorization: `Bearer ${RESEND_API_KEY}` },
  })
  if (!res.ok) {
    // Status first so it's visible in Resend's truncated webhook log.
    // 401/403 here usually means RESEND_API_KEY is "Sending access" only — it needs Full access.
    throw new Error(`Resend ${res.status} ${await res.text()} (GET ${path})`)
  }
  return (await res.json()) as T
}

async function listAttachments(emailId: string): Promise<ReceivedAttachment[]> {
  const all: ReceivedAttachment[] = []
  let after: string | null = null
  do {
    const qs = new URLSearchParams({ limit: '100' })
    if (after) qs.set('after', after)
    const page = await resend<{ data: ReceivedAttachment[]; has_more: boolean }>(
      `/emails/receiving/${emailId}/attachments?${qs}`
    )
    all.push(...page.data)
    after = page.has_more && page.data.length ? page.data[page.data.length - 1].id : null
  } while (after)
  return all
}

// ─── Webhook signature (Svix) ────────────────────────────────────────────────

async function verifySignature(req: Request, payload: string): Promise<boolean> {
  if (!WEBHOOK_SECRET) return true // not configured — accept (logged at boot)

  const id = req.headers.get('svix-id')
  const timestamp = req.headers.get('svix-timestamp')
  const signatures = req.headers.get('svix-signature')
  if (!id || !timestamp || !signatures) return false

  // Reject replays older/newer than 5 minutes
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false

  const secret = Uint8Array.from(atob(WEBHOOK_SECRET.replace(/^whsec_/, '')), (c) =>
    c.charCodeAt(0)
  )
  const key = await crypto.subtle.importKey(
    'raw',
    secret,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const mac = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${payload}`)
  )
  const expected = btoa(String.fromCharCode(...new Uint8Array(mac)))

  return signatures
    .split(' ')
    .map((s) => s.split(',')[1])
    .some((sig) => sig === expected)
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function extractAddress(value: string): string {
  const match = value.match(/<([^>]+)>/)
  return (match ? match[1] : value).trim().toLowerCase()
}

function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const isPlaceholder = (body: string | null) =>
  (body ?? '').trim().toLowerCase() === PLACEHOLDER_BODY

function safeFilename(name: string): string {
  return name.replace(/[^\w.\-]+/g, '_').slice(0, 120) || 'file'
}

/** Map every @kasmail.org recipient (to + cc) to a wallet address. */
async function resolveRecipients(addresses: string[]): Promise<string[]> {
  const wallets = new Set<string>()
  for (const raw of addresses) {
    const addr = extractAddress(raw)
    const [local, domain] = addr.split('@')
    if (!local || !EMAIL_DOMAINS.includes(domain)) continue

    const { data } = await supabase
      .from('profiles')
      .select('wallet_address')
      .eq('username', local)
      .maybeSingle()
    if (data?.wallet_address) wallets.add(data.wallet_address)
    else console.warn(`[receive] no KasMail user for ${addr}`)
  }
  return [...wallets]
}

let bucketReady = false
async function ensureBucket() {
  if (bucketReady) return
  const { data } = await supabase.storage.getBucket(BUCKET)
  if (!data) {
    const { error } = await supabase.storage.createBucket(BUCKET, { public: false })
    if (error && !/already exists/i.test(error.message)) throw error
  }
  bucketReady = true
}

/** Download each attachment from Resend and copy it into Supabase Storage. */
async function storeAttachments(emailId: string): Promise<StoredAttachment[]> {
  const items = await listAttachments(emailId)
  if (!items.length) return []
  await ensureBucket()

  const stored: StoredAttachment[] = []
  for (const item of items) {
    try {
      if (item.size && item.size > MAX_ATTACHMENT_BYTES) {
        console.warn(`[receive] skipping oversized attachment ${item.filename}`)
        continue
      }
      const res = await fetch(item.download_url)
      if (!res.ok) throw new Error(`download failed (${res.status})`)
      const bytes = new Uint8Array(await res.arrayBuffer())

      const name = item.filename || `attachment-${item.id}`
      const type = item.content_type || 'application/octet-stream'
      const path = `${emailId}/${item.id}-${safeFilename(name)}`

      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .upload(path, bytes, { contentType: type, upsert: true })
      if (upErr) throw upErr

      const { data: signed, error: signErr } = await supabase.storage
        .from(BUCKET)
        .createSignedUrl(path, SIGNED_URL_TTL)
      if (signErr || !signed) throw signErr ?? new Error('could not sign url')

      stored.push({
        name,
        type,
        size: item.size ?? bytes.byteLength,
        url: signed.signedUrl,
        path,
        inline: item.content_disposition === 'inline' && !!item.content_id,
        content_id: item.content_id,
      })
    } catch (err) {
      console.error(`[receive] attachment ${item.filename} failed:`, err)
    }
  }
  return stored
}

/** Fetch full content for a received email and return the DB fields. */
async function fetchContent(emailId: string) {
  const email = await resend<ReceivedEmail>(`/emails/receiving/${emailId}`)
  const attachments = await storeAttachments(emailId)
  const first = attachments.find((a) => !a.inline) ?? null

  const text = email.text?.trim() || (email.html ? htmlToText(email.html) : '')

  return {
    email,
    fields: {
      body: text || PLACEHOLDER_BODY,
      content: email.html || null,
      attachments: attachments.length ? attachments : null,
      attachment_url: first?.url ?? null,
      attachment_name: first?.name ?? null,
      attachment_type: first?.type ?? null,
      resend_email_id: emailId,
    },
  }
}

// ─── Handlers ────────────────────────────────────────────────────────────────

/** Content fields, or a placeholder (keeping resend_email_id for backfill) if Resend fails. */
async function fetchContentSafe(emailId: string) {
  try {
    return { fields: (await fetchContent(emailId)).fields, contentError: null }
  } catch (err) {
    const contentError = err instanceof Error ? err.message : String(err)
    console.error(`[receive] could not fetch content for ${emailId}: ${contentError}`)
    return {
      fields: { body: PLACEHOLDER_BODY, resend_email_id: emailId },
      contentError,
    }
  }
}

async function handleReceived(meta: WebhookData) {
  const emailId = meta.email_id

  // Webhooks can be retried — if already stored, only fill in missing content
  const { data: existing } = await supabase
    .from('emails')
    .select('id, body')
    .eq('resend_email_id', emailId)
  if (existing?.length) {
    const empty = existing.filter((r) => isPlaceholder(r.body))
    if (!empty.length) return json({ ok: true, duplicate: true })
    const { fields, contentError } = await fetchContentSafe(emailId)
    if (contentError) return json({ ok: true, duplicate: true, content_error: contentError })
    const { error } = await supabase
      .from('emails')
      .update(fields)
      .in('id', empty.map((r) => r.id))
    if (error) throw error
    return json({ ok: true, filled: empty.length })
  }

  // Sender, recipients and subject come from the webhook itself, so the email is
  // always delivered — even if the Resend Receiving API call below fails.
  const to = Array.isArray(meta.to) ? meta.to : [meta.to]
  const recipients = await resolveRecipients([...to, ...(meta.cc ?? [])])
  if (!recipients.length) {
    return json({ ok: true, stored: 0, reason: 'no matching KasMail recipient' })
  }

  const { fields, contentError } = await fetchContentSafe(emailId)

  const rows = recipients.map((wallet) => ({
    from_wallet: `external:${extractAddress(meta.from)}`,
    to_wallet: wallet,
    subject: meta.subject || '(No subject)',
    read: false,
    archived: false,
    created_at: meta.created_at || new Date().toISOString(),
    ...fields,
  }))

  const { error } = await supabase.from('emails').insert(rows)
  if (error) throw error

  const attachmentCount = 'attachments' in fields ? fields.attachments?.length ?? 0 : 0
  console.log(
    `[receive] stored ${emailId} for ${rows.length} recipient(s), ` +
      `${attachmentCount} attachment(s)${contentError ? ' — CONTENT MISSING' : ''}`
  )
  return json({ ok: true, stored: rows.length, content_error: contentError })
}

/** Re-fetch content for rows that were saved as "(no content)" by the old handler. */
async function handleBackfill() {
  const { data: broken, error } = await supabase
    .from('emails')
    .select('id, from_wallet, subject, created_at, resend_email_id')
    .like('from_wallet', 'external:%')
    .ilike('body', PLACEHOLDER_BODY)
  if (error) throw error
  if (!broken?.length) return json({ ok: true, fixed: 0, message: 'nothing to backfill' })

  // Collect recent received emails from Resend
  const received: ReceivedEmail[] = []
  let after: string | null = null
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ limit: '100' })
    if (after) qs.set('after', after)
    const res = await resend<{ data: ReceivedEmail[]; has_more: boolean }>(
      `/emails/receiving?${qs}`
    )
    received.push(...res.data)
    if (!res.has_more || !res.data.length) break
    after = res.data[res.data.length - 1].id
  }

  const results: { id: string; status: string }[] = []
  for (const row of broken) {
    // Rows from this handler already know their Resend id
    if (row.resend_email_id) {
      try {
        const { fields } = await fetchContent(row.resend_email_id)
        const { error: upErr } = await supabase.from('emails').update(fields).eq('id', row.id)
        if (upErr) throw upErr
        results.push({ id: row.id, status: 'fixed' })
      } catch (err) {
        results.push({ id: row.id, status: `error: ${err instanceof Error ? err.message : err}` })
      }
      continue
    }

    // Old rows may hold the raw header, e.g. "Jane <jane@x.com>"
    const sender = extractAddress(row.from_wallet.replace('external:', ''))
    const rowTime = new Date(row.created_at).getTime()

    // Match on sender + subject, closest timestamp within 15 minutes
    const match = received
      .filter(
        (r) =>
          extractAddress(r.from) === sender &&
          (r.subject || '(No subject)') === (row.subject || '(No subject)') &&
          Math.abs(new Date(r.created_at).getTime() - rowTime) < 15 * 60 * 1000
      )
      .sort(
        (a, b) =>
          Math.abs(new Date(a.created_at).getTime() - rowTime) -
          Math.abs(new Date(b.created_at).getTime() - rowTime)
      )[0]

    if (!match) {
      results.push({ id: row.id, status: 'no match in Resend' })
      continue
    }

    try {
      const { fields } = await fetchContent(match.id)
      const { error: upErr } = await supabase.from('emails').update(fields).eq('id', row.id)
      if (upErr) throw upErr
      results.push({ id: row.id, status: 'fixed' })
    } catch (err) {
      results.push({ id: row.id, status: `error: ${err instanceof Error ? err.message : err}` })
    }
  }

  return json({
    ok: true,
    fixed: results.filter((r) => r.status === 'fixed').length,
    results,
  })
}

if (!WEBHOOK_SECRET) {
  console.warn('[receive] RESEND_WEBHOOK_SECRET not set — webhook signatures are NOT verified')
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  if (!RESEND_API_KEY) return json({ error: 'RESEND_API_KEY not configured' }, 500)

  const payload = await req.text()

  try {
    // Admin backfill — requires the service role key
    if (req.headers.get('authorization') === `Bearer ${SERVICE_ROLE_KEY}`) {
      const body = JSON.parse(payload || '{}')
      if (body.action === 'backfill') return await handleBackfill()
    }

    if (!(await verifySignature(req, payload))) {
      return json({ error: 'Invalid webhook signature' }, 401)
    }

    const event = JSON.parse(payload)
    if (event.type !== 'email.received' || !event.data?.email_id) {
      return json({ ok: true, ignored: event.type ?? 'unknown' })
    }

    return await handleReceived(event.data as WebhookData)
  } catch (err) {
    console.error('[receive] error:', err)
    // 500 makes Resend retry the webhook later
    return json({ error: err instanceof Error ? err.message : 'Internal error' }, 500)
  }
})
