// src/lib/attachments.ts
import { supabase } from './supabaseClient'
import type { Email, EmailAttachment } from './types'

/** Body stored by the old inbound handler ("(No content)") when it couldn't read the message. */
export const isPlaceholderBody = (body: string | null | undefined) =>
  (body ?? '').trim().toLowerCase() === '(no content)'

export function getAttachments(email: Email): EmailAttachment[] {
  if (email.attachments?.length) return email.attachments

  // Legacy single-attachment columns
  if (email.attachment_url) {
    return [
      {
        name: email.attachment_name || 'attachment',
        type: email.attachment_type || 'application/octet-stream',
        size: 0,
        url: email.attachment_url,
        inline: false,
      },
    ]
  }

  // Internal messages store a storage path in `attachment`
  if (email.attachment) {
    const { data } = supabase.storage.from('attachments').getPublicUrl(email.attachment)
    const name = email.attachment.replace(/^\d+_/, '')
    return [{ name, type: guessType(name), size: 0, url: data.publicUrl, inline: false }]
  }

  return []
}

function guessType(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase()
  if (ext === 'pdf') return 'application/pdf'
  if (ext === 'png') return 'image/png'
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'webp') return 'image/webp'
  return 'application/octet-stream'
}

