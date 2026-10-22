-- Phase 3 (Option B) rollout flag: how listing facts reach replies.
--   'guard'        — pilot behaviour: the model writes literal digits and the
--                    layer-1 numeric guard checks them afterwards.
--   'placeholders' — the model writes {{listing:ref:price}} and the render
--                    step substitutes the value a tool actually returned; an
--                    unresolved reference blocks the reply (regenerate once,
--                    then escalate). The numeric guard stays on as backstop.
ALTER TABLE brokerages
  ADD COLUMN IF NOT EXISTS grounding_mode text NOT NULL DEFAULT 'guard';
ALTER TABLE brokerages DROP CONSTRAINT IF EXISTS brokerages_grounding_mode_check;
ALTER TABLE brokerages
  ADD CONSTRAINT brokerages_grounding_mode_check
  CHECK (grounding_mode IN ('guard', 'placeholders'));
