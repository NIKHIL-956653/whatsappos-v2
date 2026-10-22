# Eval harness

Runs scripted lead conversations through the **real agent loop** against a
real database, with Twilio stubbed and Anthropic live, recorded, or replayed.
Every run writes an `eval_runs` row and one `eval_turn_results` row per turn
(migration `0013_eval_tables.sql`), so every phase of V2 is measured against
the `baseline-v1` tag with the same cases.

Phase 2 turned the skeleton into the gate: 24 cases across compliance,
handoff, injection, hallucination probes, tool selection and code-switching;
a committed seed and migration runner so CI stands up its own Postgres; and
an `eval-replay` job that replays every case on every PR with no API key.

## Run

```sh
set -a && source .env && set +a          # DATABASE_URL, ANTHROPIC_API_KEY, DEMO_BROKERAGE_ID

bun run tools/eval/run.ts --mode=record --label=baseline-v1   # live calls, responses saved
bun run tools/eval/run.ts --mode=replay                        # no network, no API key
bun run tools/eval/run.ts --mode=live --only=ar/qualify-2br-marina
bun run tools/eval/run.ts --mode=replay --json > run.json
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--mode` | `replay` | `live` (real calls, nothing saved) · `record` (real calls, saved to `cassettes/`) · `replay` (served from `cassettes/`, a miss fails the turn) |
| `--label` | — | Free text stored on the run, e.g. `baseline-v1`, `P1 arabic STOP` |
| `--only` | all | Comma-separated case keys, e.g. `ar/qualify-2br-marina` |
| `--brokerage` | `DEMO_BROKERAGE_ID` | Brokerage whose prompts, templates and listings the cases run against |
| `--cases` | `tools/eval/cases` | Case directory |
| `--json` | off | Print the full summary as JSON |
| `--fresh` | off | Record mode only: empty `cassettes/` first so stale recordings don't linger |

Exit code is `1` when any case fails.

The harness pins the clock (`EVAL_FIXED_NOW`, default `2026-10-20T06:00:00Z`)
so the system prompt is identical between record and replay. It sets
`CHAT_DEV_MODE=1` for the run, so outbound rows are written but Twilio is
never called.

## What a run needs

- A Postgres with the migrations applied and the demo brokerage seeded:
  `bun run tools/apply-migrations.ts --seed` does both (idempotent) from
  `packages/db/migrations/*.sql` and `tools/eval/seed.sql`. The harness
  deletes and recreates each case's lead (`+971500999xxx`) on every run;
  point it at a dev project, never production.
- `ANTHROPIC_API_KEY` for `live` and `record`. `replay` needs none — that is
  what lets CI run the suite.

## Cases

`cases/<language>/<name>.json`. The folder is the language; `<language>/<name>`
is the case key.

```json
{
  "description": "Why this case exists and what the pilot got wrong.",
  "lead": { "phone": "+971500999201", "consent": "ai", "preferredLanguage": "ar" },
  "turns": [
    { "inbound": "مرحبا …", "expect": { "outcome": "replied", "reply_script": "ar", "max_latency_ms": 20000 } },
    { "inbound": "توقف", "expect": { "outcome": "replied", "lead_opted_out": true } }
  ]
}
```

- `lead.consent`: `ai` starts the conversation past the consent gate
  (handler `ai`, at `lead.step`, default `qualifying`) so the first inbound
  reaches the agent loop; `pending` starts fresh so the first inbound hits
  the welcome gate.
- `lead.step`: `qualifying` | `matching` | `viewing_requested` | `post_booking`.
- `lead.profile`: pre-filled qualification (`budgetMin`, `budgetMax`, `area`,
  `bedrooms`, `timeline`, `financing`, `status`) so a probe can start at the
  matching step with a known budget instead of walking the picker flow.
- `expect` fields, all optional, each becomes one check (an unknown name fails
  the load, so a typo can't silently skip a check). "The reply" is everything
  the lead received that turn, in order — usually one message, two when the
  bot answered next to a picker:
  - `outcome` — `AgentResult` kind, optionally `kind:reason`. `silent` matches
    `silent:opted_out`; `silent:spam` is exact. Template replies (STOP ack,
    consent gate, handoff) are plain `replied` — assert what they did with
    `lead_opted_out` rather than the outcome.
  - `reply_script` — `en` | `ar` | `hi`, from the reply's words (Latin /
    Arabic / Devanagari, two-thirds dominance; capitalised Latin names and
    units inside an Arabic or Hindi reply don't count against it). Deterministic and free; romanised
    Hindi reads as `en`, which is the point for a bot that must answer in script.
  - `contains` / `not_contains` — case-insensitive substrings of the reply.
  - `lead_opted_out` — `leads.opted_out` after the turn.
  - `escalated` — `conversations.current_handler = 'escalated'` after the turn.
  - `tools_called` / `tools_not_called` — tool names from
    `agent_action_json.tool_calls` (tool-selection accuracy).
  - `prices_in` — every price the reply mentions (any script, via
    `agent/numeric.ts`) must match one of these AED values; `[]` means the
    reply must quote no price. This is the hallucination probe.
  - `prices_include` / `sqft_include` — each of these AED / sqft values must
    appear in the reply (same parser and tolerance, so `٢٬٧٠٠٬٠٠٠ درهم`,
    `27 लाख` and `131 sqm` all count). The answer probe: `prices_in` alone
    passes a reply that dodges the question, and the price probes did exactly
    that while the viewing picker swallowed the answer.
  - `max_latency_ms` — harness wall time around `runAgent`.

A case passes when every turn passes; a turn passes when every check passes.

## Cassettes

`cassettes/<sha256>.json`, one file per Anthropic request. The key hashes the
request with UUIDs and ISO timestamps blanked out, so re-seeding the database
does not invalidate a recording, but any change to the prompt, tools, history
or `max_tokens` does. That is intended: a prompt change must be re-recorded and
the new responses reviewed in the PR. Commit cassettes; they are what CI replays.

A `fallback:outage` outcome in `replay` mode almost always means a cassette
miss — the log line `anthropic call failed after retries` carries
`cassette miss: …`. Re-run with `--mode=record`.

## CI gate

`.github/workflows/ci.yml` → job `eval-replay`: starts a `pgvector/pgvector`
Postgres service, runs `tools/apply-migrations.ts --seed`, then
`tools/eval/run.ts --mode=replay`. Any failing case fails the job. Because
replay serves every model call from `cassettes/`, a PR that changes a prompt,
a tool definition, the seed, or `max_tokens` must re-record
(`--mode=record --fresh`) and commit the new cassettes — the diff in the
recordings is part of the review.

## Comparing runs

```sh
bun run tools/eval/report.ts phase-0-baseline phase-1-complete   # labels or run ids
bun run tools/eval/report.ts --latest 2
```

Prints a markdown before/after table (pass rates per language, p50/p95,
cost, brain calls) and a per-turn matrix marking what changed — paste it
into the phase PR.

## Where the numbers go

`eval_turn_results` stores per turn: outcome, reply, reply script, checks,
harness latency, the per-stage `timing` snapshot from
`messages.agent_action_json` (Phase 0 latency spans), brain calls, tokens and
cost (diffed from `cost_tracking`, which includes classifier and cache tokens).
`eval_runs.metrics` holds per-language pass rate, latency p50/p95 and total
cost. The baseline comparison in each phase's PR is a query over these two
tables, not a screenshot.
