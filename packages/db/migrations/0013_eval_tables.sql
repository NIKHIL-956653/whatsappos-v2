-- Phase 0: eval harness tables.
--
-- Every later phase is judged against the baseline-v1 tag by the eval
-- harness (tools/eval). A run is one invocation of the harness over the case
-- set; a turn result is one inbound → reply pair with its deterministic
-- checks, latency, and cost. Rows are append-only history: the dashboard
-- and CI gate (Phase 2) read them, nothing updates them.
--
-- Both tables are independent of the production flow — the agent never
-- reads or writes them — so this migration is safe to apply at any time.

CREATE TABLE IF NOT EXISTS eval_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  brokerage_id uuid REFERENCES brokerages(id) ON DELETE CASCADE,
  -- Short git SHA of the code under test; null when run outside a checkout.
  git_sha text,
  -- Free-form, e.g. "baseline-v1" or "P1 arabic STOP".
  label text,
  -- live: real Anthropic calls, nothing recorded.
  -- record: real calls, responses written to the cassette directory.
  -- replay: no network; every call served from the cassette (CI mode).
  mode text NOT NULL CONSTRAINT eval_runs_mode_check CHECK (mode IN ('live', 'record', 'replay')),
  brain_model text NOT NULL,
  classifier_model text NOT NULL,
  -- EVAL_FIXED_NOW used for the run, so prompts can be reproduced.
  fixed_now timestamptz,
  cases_total integer NOT NULL DEFAULT 0,
  cases_passed integer NOT NULL DEFAULT 0,
  turns_total integer NOT NULL DEFAULT 0,
  turns_passed integer NOT NULL DEFAULT 0,
  -- Aggregates computed at the end of the run: per-language pass rate,
  -- latency p50/p95, total cost. Shape owned by apps/worker/src/eval.
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE INDEX IF NOT EXISTS eval_runs_started_idx ON eval_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS eval_turn_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  -- Case file name without extension, e.g. "en/qualify-2br-marina".
  case_key text NOT NULL,
  language text NOT NULL CONSTRAINT eval_turn_results_language_check CHECK (language IN ('en', 'ar', 'hi')),
  turn_index integer NOT NULL,
  inbound_body text NOT NULL,
  -- Null when the agent stayed silent (e.g. opted-out lead).
  reply_body text,
  -- Script-based label of the reply: en | ar | hi | mixed | none.
  reply_language text,
  -- AgentResult kind[:reason], e.g. "replied", "silent:opted_out", "fallback:outage".
  outcome text NOT NULL,
  conversation_id uuid,
  -- [{ "check": "reply_script", "expected": "ar", "actual": "en", "passed": false }, …]
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  passed boolean NOT NULL,
  -- Harness wall time around runAgent, ms.
  latency_ms integer,
  -- Per-stage snapshot copied from messages.agent_action_json.timing (AI replies only).
  timing jsonb,
  model_calls integer NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  cache_read_tokens bigint NOT NULL DEFAULT 0,
  cost_usd numeric(10, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS eval_turn_results_run_case_turn_uniq
  ON eval_turn_results (run_id, case_key, turn_index);

COMMENT ON TABLE eval_runs IS 'One eval harness invocation (tools/eval). Append-only.';
COMMENT ON TABLE eval_turn_results IS 'One inbound→reply pair of an eval run with checks, latency and cost.';
