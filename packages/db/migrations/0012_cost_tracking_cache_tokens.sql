-- Phase 0 instrumentation: prompt-cache token accounting.
--
-- run.ts has sent cache_control on the system prompt since the pilot, so
-- every brain call returns cache_creation_input_tokens and
-- cache_read_input_tokens. cost_tracking only ever recorded input + output,
-- and estimateAnthropicCostUsd ignored cache tokens entirely. Cache writes
-- bill at 1.25x base input and reads at 0.1x, so the H1 daily cap and the H2
-- per-conversation cap have been running on under-counted spend.
--
-- Both columns default 0: existing rows and the H1/H2 RPCs are unaffected
-- (the RPCs sum anthropic_estimated_usd, which now includes cache cost).
-- Phase 5 asserts anthropic_cache_read_tokens > 0 to prove caching works.

ALTER TABLE cost_tracking
  ADD COLUMN IF NOT EXISTS anthropic_cache_creation_tokens bigint DEFAULT 0,
  ADD COLUMN IF NOT EXISTS anthropic_cache_read_tokens bigint DEFAULT 0;

COMMENT ON COLUMN cost_tracking.anthropic_cache_creation_tokens IS
  'Prompt-cache tokens written on this call (billed at 1.25x base input).';
COMMENT ON COLUMN cost_tracking.anthropic_cache_read_tokens IS
  'Prompt-cache tokens read on this call (billed at 0.1x base input).';
