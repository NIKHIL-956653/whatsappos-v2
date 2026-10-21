-- Phase 5: prompt-cache effectiveness per eval turn. cache_read_tokens has
-- been recorded since 0013; the write side is what the cached-prefix split
-- is meant to drive down, so it is recorded too and the run metric
-- (cache.read_pct) is computed from both.
ALTER TABLE eval_turn_results
  ADD COLUMN IF NOT EXISTS cache_write_tokens bigint NOT NULL DEFAULT 0;
