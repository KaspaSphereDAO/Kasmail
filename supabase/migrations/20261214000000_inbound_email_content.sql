-- Full inbound email content: multiple attachments + Resend id for dedupe/backfill.
-- Body text is stored in `body`, the original HTML in `content` (both existing columns).

ALTER TABLE emails
    ADD COLUMN IF NOT EXISTS attachments     JSONB,
    ADD COLUMN IF NOT EXISTS resend_email_id TEXT;

CREATE INDEX IF NOT EXISTS idx_emails_resend_email_id ON emails(resend_email_id);
