-- Viewing reconfirmation crons: 24h-before reminder + 2h-before "still
-- coming?" ping. Plus a no_show_count column on leads for future
-- dashboard "Mark no-show" UX (column added now so the cron's deferred
-- enhancement doesn't need another migration).
--
-- Dubai viewing no-show rates run 20-40% — the reminders capture
-- meaningful agent time. See ARCHITECTURE.md § Viewing reconfirmation.

ALTER TABLE viewings
  ADD COLUMN IF NOT EXISTS reminder_24h_sent_at timestamp with time zone,
  ADD COLUMN IF NOT EXISTS reminder_2h_sent_at timestamp with time zone;

ALTER TABLE leads
  ADD COLUMN IF NOT EXISTS no_show_count integer DEFAULT 0;

-- Cron filter index: confirmed viewings whose reminders haven't fired yet.
-- Partial index keeps it tight (most viewings are not in the reminder
-- window or are already past).
CREATE INDEX IF NOT EXISTS viewings_reminder_24h_pending_idx
  ON viewings(scheduled_at)
  WHERE status = 'confirmed' AND reminder_24h_sent_at IS NULL;

CREATE INDEX IF NOT EXISTS viewings_reminder_2h_pending_idx
  ON viewings(scheduled_at)
  WHERE status = 'confirmed' AND reminder_2h_sent_at IS NULL;
