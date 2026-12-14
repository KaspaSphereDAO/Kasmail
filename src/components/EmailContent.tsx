// src/components/EmailContent.tsx
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Email, EmailAttachment } from '../lib/types'
import { getAttachments, isPlaceholderBody } from '../lib/attachments'
import {
  Paperclip,
  FileText,
  Image as ImageIcon,
  File as FileIcon,
  Download,
  Eye,
  X,
  ExternalLink,
  AlignLeft,
  Code2,
} from 'lucide-react'

// ─── Helpers ─────────────────────────────────────────────────────────────────

const isImage = (a: EmailAttachment) => a.type.startsWith('image/')
const isPdf = (a: EmailAttachment) =>
  a.type === 'application/pdf' || a.name.toLowerCase().endsWith('.pdf')

function formatSize(bytes: number): string {
  if (!bytes) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function downloadUrl(a: EmailAttachment): string {
  // Supabase Storage sets Content-Disposition: attachment when `download` is present
  if (a.url.includes('/storage/v1/object/')) {
    const sep = a.url.includes('?') ? '&' : '?'
    return `${a.url}${sep}download=${encodeURIComponent(a.name)}`
  }
  return a.url
}

// ─── HTML body (sandboxed: no scripts, links open in a new tab) ──────────────

function HtmlBody({ html }: { html: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(200)

  const srcDoc = useMemo(
    () => `<!doctype html><html><head><meta charset="utf-8">
<base target="_blank">
<style>
  html,body{margin:0;padding:0;background:#fff;color:#111;}
  body{padding:20px;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;word-wrap:break-word;overflow-wrap:anywhere;}
  img{max-width:100%;height:auto;}
  table{max-width:100%;}
  pre{white-space:pre-wrap;}
</style></head><body>${html}</body></html>`,
    [html]
  )

  useEffect(() => {
    const iframe = iframeRef.current
    if (!iframe) return
    let observer: ResizeObserver | null = null

    const measure = () => {
      const doc = iframe.contentDocument
      if (doc?.documentElement) setHeight(doc.documentElement.scrollHeight + 4)
    }
    const onLoad = () => {
      measure()
      const body = iframe.contentDocument?.body
      if (body) {
        observer = new ResizeObserver(measure)
        observer.observe(body)
      }
    }

    iframe.addEventListener('load', onLoad)
    return () => {
      iframe.removeEventListener('load', onLoad)
      observer?.disconnect()
    }
  }, [srcDoc])

  return (
    <iframe
      ref={iframeRef}
      title="Email content"
      srcDoc={srcDoc}
      // allow-same-origin (without allow-scripts) lets us measure height; scripts never run
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      className="w-full rounded-xl bg-white border border-gray-800/40"
      style={{ height }}
    />
  )
}

// ─── Attachments ─────────────────────────────────────────────────────────────

function AttachmentPreview({
  attachment,
  onClose,
}: {
  attachment: EmailAttachment
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex flex-col"
      onClick={onClose}
    >
      <div
        className="flex items-center justify-between gap-3 px-4 sm:px-6 py-3 border-b border-gray-800/60 bg-gray-950/90"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-sm font-medium text-white truncate">{attachment.name}</p>
        <div className="flex items-center gap-2 shrink-0">
          <a
            href={attachment.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-gray-900/60 border border-gray-800 hover:border-gray-700 text-xs"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Open</span>
          </a>
          <a
            href={downloadUrl(attachment)}
            download={attachment.name}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-xs font-semibold"
          >
            <Download className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Download</span>
          </a>
          <button
            onClick={onClose}
            aria-label="Close preview"
            className="p-2 rounded-lg bg-gray-900/60 border border-gray-800 hover:border-gray-700"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div
        className="flex-1 min-h-0 flex items-center justify-center p-4 sm:p-6"
        onClick={(e) => e.stopPropagation()}
      >
        {isImage(attachment) ? (
          <img
            src={attachment.url}
            alt={attachment.name}
            className="max-w-full max-h-full object-contain rounded-lg"
          />
        ) : (
          <iframe
            src={attachment.url}
            title={attachment.name}
            className="w-full h-full max-w-5xl rounded-lg bg-white"
          />
        )}
      </div>
    </div>
  )
}

function AttachmentList({ attachments }: { attachments: EmailAttachment[] }) {
  const [preview, setPreview] = useState<EmailAttachment | null>(null)

  return (
    <div className="mt-8 pt-6 border-t border-gray-800/40">
      <div className="flex items-center gap-2 mb-4">
        <Paperclip className="w-4 h-4 text-gray-400" />
        <h3 className="text-sm font-semibold text-gray-200">
          {attachments.length} Attachment{attachments.length !== 1 ? 's' : ''}
        </h3>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {attachments.map((a) => {
          const canPreview = isImage(a) || isPdf(a)
          return (
            <div
              key={a.url}
              className="rounded-xl border border-gray-800/60 bg-gray-900/30 overflow-hidden"
            >
              {isImage(a) && (
                <button
                  onClick={() => setPreview(a)}
                  className="block w-full h-40 bg-gray-950/60 border-b border-gray-800/60"
                >
                  <img
                    src={a.url}
                    alt={a.name}
                    loading="lazy"
                    className="w-full h-full object-contain"
                  />
                </button>
              )}

              <div className="flex items-center gap-3 p-3">
                <div
                  className={`shrink-0 p-2 rounded-lg border ${
                    isPdf(a)
                      ? 'bg-red-500/10 border-red-500/20'
                      : isImage(a)
                      ? 'bg-cyan-500/10 border-cyan-500/20'
                      : 'bg-gray-800/40 border-gray-700/40'
                  }`}
                >
                  {isPdf(a) ? (
                    <FileText className="w-4 h-4 text-red-400" />
                  ) : isImage(a) ? (
                    <ImageIcon className="w-4 h-4 text-cyan-400" />
                  ) : (
                    <FileIcon className="w-4 h-4 text-gray-400" />
                  )}
                </div>

                <div className="flex-1 min-w-0">
                  <p className="text-sm text-white truncate" title={a.name}>
                    {a.name}
                  </p>
                  <p className="text-[11px] text-gray-500">
                    {[a.type.split('/').pop()?.toUpperCase(), formatSize(a.size)]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {canPreview && (
                    <button
                      onClick={() => setPreview(a)}
                      aria-label={`Preview ${a.name}`}
                      title="Preview"
                      className="p-2 rounded-lg bg-gray-800/50 border border-gray-700/50 hover:border-gray-600"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                  )}
                  <a
                    href={downloadUrl(a)}
                    download={a.name}
                    aria-label={`Download ${a.name}`}
                    title="Download"
                    className="p-2 rounded-lg bg-emerald-500/15 border border-emerald-500/25 hover:border-emerald-500/50 text-emerald-300"
                  >
                    <Download className="w-4 h-4" />
                  </a>
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {preview && <AttachmentPreview attachment={preview} onClose={() => setPreview(null)} />}
    </div>
  )
}

// ─── Main ────────────────────────────────────────────────────────────────────

export default function EmailContent({ email }: { email: Email }) {
  const html = email.content?.trim() || ''
  const text = isPlaceholderBody(email.body) ? '' : email.body || ''
  const [view, setView] = useState<'html' | 'text'>(html ? 'html' : 'text')

  const all = getAttachments(email)
  // Inline images are already embedded in the HTML body
  const attachments = html ? all.filter((a) => !a.inline) : all

  return (
    <div>
      {html && text && (
        <div className="flex justify-end mb-3">
          <div className="flex items-center gap-1 bg-gray-900/50 rounded-lg p-1 border border-gray-800/50">
            <button
              onClick={() => setView('html')}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition-all ${
                view === 'html' ? 'bg-gray-800 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              <Code2 className="w-3 h-3" />
              Formatted
            </button>
            <button
              onClick={() => setView('text')}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition-all ${
                view === 'text' ? 'bg-gray-800 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              <AlignLeft className="w-3 h-3" />
              Plain text
            </button>
          </div>
        </div>
      )}

      {html && view === 'html' ? (
        <HtmlBody html={html} />
      ) : text ? (
        <div className="whitespace-pre-wrap break-words leading-relaxed text-gray-200 text-[15px]">
          {text}
        </div>
      ) : (
        <p className="text-sm italic text-gray-500">
          {attachments.length ? 'No message text — see attachments below.' : 'This message has no content.'}
        </p>
      )}

      {attachments.length > 0 && <AttachmentList attachments={attachments} />}
    </div>
  )
}
