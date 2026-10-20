-- Per-brokerage notification channel. Front door for the Slack → WhatsApp
-- transition (locked design decision #8, 2026-05-15).
--
-- Routing: 'slack' (existing behavior, preserved for transition), 'whatsapp'
-- (new default for new brokerages), 'both' (transition mode — fire both),
-- 'none' (test envs / brokerages that opted out — audit-logged only).
--
-- See ARCHITECTURE.md § Notification routing.

ALTER TABLE brokerages
  ADD COLUMN IF NOT EXISTS notification_channel text DEFAULT 'whatsapp';

ALTER TABLE brokerages
  DROP CONSTRAINT IF EXISTS brokerages_notification_channel_check;
ALTER TABLE brokerages
  ADD CONSTRAINT brokerages_notification_channel_check
  CHECK (notification_channel IN ('slack', 'whatsapp', 'both', 'none'));

-- Existing brokerages stay on Slack to preserve their current operational
-- flow during the transition. They'll be migrated individually as the
-- broker confirms readiness (i.e., agents accept that viewing-confirm DMs
-- now arrive on WhatsApp instead of Slack). New brokerages onboarded after
-- this migration default to 'whatsapp' via the column DEFAULT.
UPDATE brokerages
SET notification_channel = 'slack'
WHERE notification_channel IS NULL OR notification_channel = 'whatsapp';
