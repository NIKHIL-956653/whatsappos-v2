-- Outbound media filename for /chat UI rendering of brochure PDFs.
-- Twilio itself derives the WhatsApp-displayed filename from the
-- Content-Disposition of mediaUrl; this column is for our own UI only.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS media_filename text;
