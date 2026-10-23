-- Phase 7: operator live-translation view.
--
-- A Dubai brokerage frequently pairs an Arabic-speaking lead with an
-- English-speaking sales director (or the reverse). The lead page can now
-- render each message with an on-demand translation into the operator's
-- locale; this column caches those translations per message so each one is
-- paid for exactly once:  {"en": "...", "ar": "..."}.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS translations jsonb;
