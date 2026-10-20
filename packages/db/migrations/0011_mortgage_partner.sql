-- Mortgage advisor handoff for financed leads. 40-50% of Dubai buyers
-- finance; today the bot asks `financing` then ignores the answer.
-- This migration adds 3 columns on brokerages so the bot can offer a
-- warm handoff to the brokerage's mortgage partner (referral fee revenue
-- stream brokers already have offline but currently lose to the AI flow).
--
-- All three nullable: brokerages without a mortgage partner just don't
-- get the handoff offered. The bot's escalate_to_mortgage_advisor tool
-- checks these are set before firing.
--
-- See ARCHITECTURE.md § Mortgage advisor handoff.

ALTER TABLE brokerages
  ADD COLUMN IF NOT EXISTS mortgage_partner_name text,
  ADD COLUMN IF NOT EXISTS mortgage_partner_phone text,
  ADD COLUMN IF NOT EXISTS mortgage_partner_intro text;

-- Audit-log event type for mortgage handoff. This is a new lifecycle
-- event distinct from regular escalations because the lead is being
-- routed OUT of the brokerage's own pipeline to a partner.
ALTER TABLE audit_log
  DROP CONSTRAINT IF EXISTS audit_log_event_type_check;
ALTER TABLE audit_log
  ADD CONSTRAINT audit_log_event_type_check
  CHECK (event_type IN (
    'pii_deletion_requested',
    'pii_deletion_approved',
    'pii_deletion_executed',
    'ai_paused',
    'ai_resumed',
    'daily_spend_cap_hit',
    'per_conversation_cap_hit',
    'manual_db_edit',
    'broker_setting_change',
    'member_invited',
    'member_role_changed',
    'member_removed',
    'mortgage_handoff'
  ));
