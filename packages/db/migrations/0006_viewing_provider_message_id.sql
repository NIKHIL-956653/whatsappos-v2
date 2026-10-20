-- Adds the provider message id (Twilio MessageSid for WhatsApp, Slack ts
-- for Slack) to viewing_confirmations. The agent-actions handler uses
-- this to correlate an incoming agent button-tap to the right viewing:
--
--   Bot sends agent_viewing_confirm template with body+buttons → Twilio
--   assigns it MessageSid OUTBOUND_SID → we store
--   viewing_confirmations.provider_message_id = OUTBOUND_SID.
--
--   Agent taps Confirm → Twilio webhook fires with
--   OriginalRepliedMessageSid = OUTBOUND_SID → agent-actions.ts looks up
--   viewing_id by provider_message_id.
--
-- Day 3 of the Slack→WA rip-out (locked decision #8). Day 4 wires the
-- send paths to populate this column.

ALTER TABLE viewing_confirmations
  ADD COLUMN IF NOT EXISTS provider_message_id text;

-- Used by twilio-inbound.ts → agent-actions.ts to resolve which viewing
-- an agent's button-tap refers to. Partial index because most rows are
-- Slack (sent_via='slack') and have null provider_message_id.
CREATE INDEX IF NOT EXISTS viewing_confirmations_provider_msg_idx
  ON viewing_confirmations(provider_message_id)
  WHERE provider_message_id IS NOT NULL;
