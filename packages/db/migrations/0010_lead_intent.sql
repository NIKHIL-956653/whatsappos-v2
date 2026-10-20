-- Lead intent: invest / live_in / flip / unspecified.
-- Captured by the new ask_intent picker early in qualification (right
-- after ask_transaction_type if transaction_type=buy_ready). Drives
-- branched downstream prompts: investors want ROI/yield/payback;
-- end-users want lifestyle (commute, schools, gym).
--
-- Rent flow doesn't get this picker — renters are by definition end-users.
-- Off-plan flow already has its own deferred-handover semantics so the
-- intent question doesn't fit; off-plan leads are skipped.
--
-- See ARCHITECTURE.md § Investor vs end-user qualification.

ALTER TABLE leads
  ADD COLUMN IF NOT EXISTS intent text;

ALTER TABLE leads
  DROP CONSTRAINT IF EXISTS leads_intent_check;
ALTER TABLE leads
  ADD CONSTRAINT leads_intent_check
  CHECK (intent IS NULL OR intent IN ('invest', 'live_in', 'flip', 'unspecified'));
