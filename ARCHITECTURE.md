# ARCHITECTURE.md — Autometa AI WhatsApp Lead OS

This file is the **as-built** reference for the Pilot 1 implementation. Read it
before touching code. It complements `CLAUDE.md` (which describes the working
style and ground rules); this file describes what actually exists.

If anything in this file conflicts with `product-design.md`, **this file
wins** — that is the pre-build spec; this is the live state. Spec
divergences are flagged inline.

---

## 30-second overview

WhatsApp-based AI lead concierge for Dubai real-estate brokerages. A lead
texts a Twilio sandbox number; the system runs them through a 9-step
pre-check chain, optionally a consent gate, then a Claude Sonnet 4.6 agent
loop with 8 tools that hit Supabase Postgres. The agent qualifies leads,
matches listings (DB-grounded, never hallucinated), proposes viewings to
human agents via Slack DMs (humans confirm — bot never auto-confirms), and
escalates anything outside scope. Background crons run follow-ups, daily
reports, cost alerts, and an Anthropic outage auto-recover.

**Stack:** Bun + Hono + BullMQ on Upstash Redis + Supabase Postgres + pgvector
+ Drizzle + Anthropic SDK (Sonnet 4.6 for the brain, Haiku 4.5 for
classifiers) + OpenAI (Whisper voice + text-embedding-3-small embeddings) +
Twilio WhatsApp + @slack/web-api + Sentry + PostHog. Single tenant per
Supabase project for pilot 1 (multi-tenancy + RLS deferred to pilot 2).

**Status:** Pilot 1 is feature-complete. All 5 build stages + Stage A test
hardening + Stage B real-WhatsApp testing + dashboard rebuild + Google Calendar
integration + PWA all shipped to `main`. 20/20 acceptance tests pass.

**Recently completed (post-original-build):**
1. Operator dashboard with sidebar layout, brand palette, edit forms (agents +
   listings), settings page, dev mode flow trace, lead "Analyse conversation"
   magic button, search, filters, AI pause toggle, confirmation modals, toasts
2. Google Calendar OAuth integration → real free-slot proposals via new
   `propose_viewing_slots` tool; Friday-aware (`businessDays` filter)
3. Bug fixes from real-phone testing (10+ items — see "Bugs fixed during real-WhatsApp testing" below)
4. Latency wins: debounce 8s→4s, max_tokens 1024→512, parallel tool dispatch,
   Anthropic prompt caching enabled
5. After-hours stamp removed from post-checks (Sai preference)
6. Full pause: when `ai_paused=true`, lead-facing crons also skip
7. Slack alert helpers wired into ALL escalation paths (was missing for
   HUMAN-keyword, negotiation, prompt-injection pre-checks)
8. PWA installable on iOS + Android via manifest + service worker + sidebar
   "Install app" button

---

## Repo layout

```
whatsappOS/
├── apps/
│   ├── api/                      # Hono server on Bun.serve. All HTTP surfaces.
│   │   └── src/
│   │       ├── index.ts          # Boot, Sentry init, route wiring
│   │       ├── lib/
│   │       │   ├── signature.ts  # Twilio HMAC-SHA1 verify
│   │       │   └── slack.ts      # Slack signing-secret HMAC-SHA256 verify
│   │       └── routes/
│   │           ├── health.ts            # GET /health (DB ping)
│   │           ├── twilio-inbound.ts    # POST /twilio/inbound (signed webhook → BullMQ)
│   │           ├── slack-action.ts      # POST /slack/action (button clicks)
│   │           ├── slack-commands.ts    # POST /slack/commands
│   │           ├── chat.ts              # GET /chat (browser test UI; bypasses Twilio)
│   │           ├── demo-trigger.ts      # GET /demo (12 prebuilt scenarios)
│   │           ├── dashboard.ts         # ⭐ operator dashboard (sidebar, leads, escalations,
│   │           │                        #   agents/listings CRUD, settings, dev mode,
│   │           │                        #   AI pause toggle, lead analyser, search, filters)
│   │           ├── oauth-google.ts      # ⭐ /oauth/google/start + /callback (Calendar OAuth)
│   │           └── pwa.ts               # ⭐ /manifest.webmanifest, /icon.svg, /sw.js
│   │
│   └── worker/                   # BullMQ workers + setInterval crons
│       └── src/
│           ├── index.ts          # Boot, registers 8 background tasks
│           ├── agent/
│           │   ├── run.ts                # Agent loop (H1+H2+H4; parallel tool dispatch;
│           │   │                         #   prompt cache_control; max_tokens 512)
│           │   ├── prompts.ts            # buildSystemPrompt + buildMessages
│           │   │                         #   (strips trailing assistant turn — Bug I guard)
│           │   ├── tools.ts              # 10 tool schemas Anthropic sees
│           │   ├── tool-handlers.ts      # 10 tool implementations
│           │   ├── pre-checks.ts         # 10-step chain; HUMAN regex BEFORE consent gate;
│           │   │                         #   every escalation path posts Slack alert
│           │   ├── post-checks.ts        # Anti-hallucination regex (snapshot listings + lead
│           │   │                         #   budget allowed; after-hours stamp DISABLED)
│           │   ├── consent.ts            # Consent gate (classifies first message too —
│           │   │                         #   substantive intent → implicit consent)
│           │   ├── classifiers.ts        # Haiku classifiers (spam, negotiation, injection,
│           │   │                         #   deletion, language, consent)
│           │   └── input-normalize.ts    # Whisper + Sonnet vision + lang detect
│           ├── lib/
│           │   ├── anthropic.ts          # callAnthropicWithRetry (3x exponential)
│           │   ├── twilio.ts             # sendWhatsAppTwoPhase (H4) + recovery cron
│           │   ├── slack.ts              # WebClient wrappers
│           │   ├── google-calendar.ts    # ⭐ OAuth + freebusy → free slot proposals
│           │   │                         #   (Friday-aware via businessDays)
│           │   ├── analyse-lead.ts       # ⭐ Haiku-backed lead summary (cached on
│           │   │                         #   leads.last_analysis_text + msg_count)
│           │   ├── whisper.ts, vision.ts, db.ts, cost.ts, audit.ts, posthog.ts,
│           │   └── business-hours.ts
│           └── workers/
│               ├── inbound.ts            # ⭐ BullMQ consumer; stale-inbound check skips
│               │                         #   jobs when newer inbound OR newer outbound exists
│               ├── pending-recovery.ts   # 60s cron — H4 retry stuck pending sends
│               ├── viewing-timeout.ts    # 60s cron — escalation cascade (skips paused)
│               ├── listing-status.ts     # 60s cron — sold/reserved cascade (skips paused)
│               ├── followup.ts           # 60s cron — follow-up queue drain (skips paused)
│               ├── ai-health.ts          # 60s cron — outage auto-recover
│               ├── daily-report.ts       # BullMQ cron 17:00 Asia/Dubai
│               └── cost-alert.ts         # BullMQ cron 02:00 daily
│
├── packages/
│   ├── db/
│   │   ├── src/schema.ts                 # 21 tables (Drizzle) — incl. brokerage_members, off_plan_projects, portal_lead_intakes, expressions_of_interest
│   │   │                                 # + leads.last_analysis_*
│   │   ├── migrations/
│   │   │   ├── 0000_initial_schema.sql
│   │   │   ├── 0001_listings_embedding_ivfflat.sql
│   │   │   ├── 0002_rpcs.sql             # 7 RPC functions
│   │   │   └── (Supabase-only migrations applied via MCP — see below)
│   │   └── drizzle.config.ts
│   ├── shared/                  # zod env (incl. GOOGLE_OAUTH_*), types, logger
│   └── prompts/                 # system-en.md only (ar/hi deferred until pilot client confirmed)
│
├── tools/
│   ├── seed-demo.ts             # Idempotent seed: brokerage + 3 base agents + 5 listings
│   │                            # (production uses 10 agents + 23 listings — extra rows
│   │                            #  inserted via Supabase MCP, not in seed file)
│   ├── compute-embeddings.ts    # OpenAI embedding fill for pgvector
│   ├── run-daily-report.ts      # Fires the daily-report cron manually
│   ├── run-acceptance-tests.ts  # 20-test runner (was 18, now 20 with t19+t20)
│   ├── test-google-calendar.ts  # ⭐ Smoke test: freebusy lookup + slot computation
│   ├── demo-script.md           # superseded by docs/demo-runbook.md
│   ├── setup.sh                 # Per-engineer credential validator
│   └── slack-app-manifest.yaml
│
├── docs/
│   └── demo-runbook.md          # ⭐ demo-day: pre-flight + 5 scenes + kill switches
│
├── product-design.md       # ORIGINAL spec — refer to with caution; some sections stale (see "Spec divergences" below)
├── system-explainer.md     # Plain English overview (still accurate)
├── system-mindmap.md       # Diagrams + gap analysis
├── eng-review-report.md    # Pre-build review (the H1-H5 fixes came from here)
├── ONBOARDING.md           # pointer to handbook onboarding prompt
├── pitch-diagrams.md       # Broker-pitch visuals
├── tools-description.md    # Tool catalog (mostly matches implementation)
├── CLAUDE.md               # Working-style ground rules (auto-loaded each session)
├── ARCHITECTURE.md         # ← you are here
├── README.md
├── SETUP.md
├── .env.example            # All required + seed env vars
├── package.json            # Bun workspaces: apps/*, packages/*, tools
└── biome.json
```

---

## The 21 tables

(Doc previously said "14" then "17" then "20" — stale counts. Actual is 21
after the 2026-05-15 wave added `expressions_of_interest` for off-plan EOI.)

| # | Table | Purpose | H-fix |
|---|---|---|---|
| 1 | `brokerages` | Tenant config, business hours, AI-pause flags, cost caps, portal email-bridge slug | H1 (`daily_anthropic_spend_cap_usd`), H2 (`per_conversation_hourly_cost_cap_usd`) |
| 2 | `agents` | Brokerage's human agents | H3 (`active` boolean — round-robin filter) |
| 3 | `agent_availability` | Agent's free/busy windows (pilot 2 use) | — |
| 4 | `message_templates` | Per-language template bodies (welcome, opt-out, etc.) | — |
| 5 | `listings` | Property inventory + `embedding vector(1536)` | — |
| 6 | `listing_status_changes` | Audit of active→sold/reserved/off_market transitions | — |
| 7 | `leads` | Lead's structured profile + qualification status | H5 (`pii_deleted_at`) |
| 8 | `conversations` | State machine (active/spam/escalated, current_step, current_handler) | — |
| 9 | `conversation_listings` | Listings the lead expressed interest in (tier 2) | — |
| 10 | `messages` | Every inbound + outbound | H4 (`status` enum + partial index), H5 (`body_anonymized`) |
| 11 | `viewings` | Proposed/confirmed/cancelled viewings | — |
| 12 | `viewing_confirmations` | Slack DM tracking, timeout escalation | — |
| 13 | `follow_up_queue` | 24h/48h re-engagement queue | — |
| 14 | `leak_events` | Every leak per L1-L4 categories | — |
| 15 | `daily_reports` | One row per (brokerage, date) — fed by daily-report cron | — |
| 16 | `cost_tracking` | Per-hour Anthropic + Whisper + Twilio cost rows | H2 (`conversation_id` + `hour` for per-conv hourly aggregation) |
| 17 | `audit_log` | Sensitive ops trail (PII deletion, ai_paused flips, cap hits) | H5 |
| 18 | `brokerage_members` | Phase 1 auth — maps Supabase `auth.users` → brokerage + role | — |
| 19 | `off_plan_projects` | Off-plan inventory (project name, developer, brochure URL, payment plan, status) | — |
| 20 | `portal_lead_intakes` | Audit log + idempotency root for inbound portal emails (Bayut/PF/Dubizzle/other) | — |
| 21 | `expressions_of_interest` | EOI capture for off-plan — locks broker's RERA code to the eventual sale via the developer's EOI form | — |

**RLS is OFF on all 21 tables.** This is intentional for pilot 1 (single
tenant per Supabase project; service-role connect from a single trusted
backend; no public anon path). Supabase will warn — ignore. Pilot 2 enables
RLS when multi-tenancy lands.

---

## The 7 RPC functions

Live in `packages/db/migrations/0002_rpcs.sql`. Source-of-truth file is
in-tree; the deployed version on Supabase has been hand-patched with one
extra fix (see "Spec divergences" below).

| RPC | Returns | What it does |
|---|---|---|
| `get_matching_listings(brokerage, area, budget_min, budget_max, bedrooms, transaction)` | up to 5 listing rows with match_score | **Hard filter** on area, transaction, bedrooms; ±10% soft tolerance on budget |
| `compute_leak_rate(brokerage, start, end, normalize_dow)` | `{leak_rate, leak_events_count, leads_total, baseline_count}` | Optionally DoW-normalized leak rate over a window |
| `get_conversation_context(conversation_id)` | jsonb with conversation, lead, brokerage, last 20 messages, listings_snapshot | **H5: returns placeholder body for `body_anonymized=true` rows; never raw deleted PII** |
| `find_round_robin_agent(brokerage)` | uuid (or null) | **H3: only `active=true` agents**, ordered by least recently assigned |
| `delete_lead_pii(lead_id, actor)` | jsonb summary | **H5: redacts phone+name on lead, body on every message in their conversations, writes audit_log entry** |
| `check_daily_anthropic_spend_cap(brokerage)` | `{exceeded, today_usd, cap_usd}` | **H1**: today's anthropic spend vs `brokerages.daily_anthropic_spend_cap_usd` |
| `check_per_conversation_hourly_cost(conversation_id, cap_usd_override?)` | `{exceeded, last_hour_usd, cap_usd}` | **H2**: last hour by conversation, falls back to brokerages cap |

---

## The 11 agent tools

Schemas in `apps/worker/src/agent/tools.ts`, handlers in `tool-handlers.ts`.

| Tool | Purpose | Notes |
|---|---|---|
| `get_matching_listings` | RPC wrapper | Hard area/bedrooms filter, soft budget tolerance |
| `get_listing_details` | Full listing row | Strips embedding before returning to model |
| `search_listings_semantic` | Fuzzy search | Pilot 1 uses ILIKE fallback; pgvector cosine wired but unused |
| `get_brokerage_info` | Brokerage hours, RERA, languages | — |
| `get_agent_info` | Agent profile by id | — |
| `mark_qualified` | Updates lead row + status='qualified' | G22 quality gate: budget_max ≥ 200,000 AND timeline ≠ 'just looking' |
| `escalate_to_human` | Conversation → escalated; Slack alert | Slack card includes profile + last 6 turns + "Open full thread" button |
| `schedule_followup` | Inserts follow_up_queue row | 24h or 48h delay |
| **`propose_viewing_slots`** ⭐ | **Real free slots from connected Google Calendar** | Returns 3 free 60-min slots within business hours that don't overlap busy intervals. Honors `businessDays` (skips Friday). Returns `{connected: false, reason}` if calendar not yet authorized — bot falls back to asking lead directly |
| `request_viewing` | Proposes viewing to assigned agent | H3 fallback chain (active → round-robin active → broker alert); rejects outside-hours times |
| `cancel_viewing` | Cancels a proposed/confirmed viewing | Notifies agent via Slack DM |

The system prompt mandates `propose_viewing_slots` BEFORE `request_viewing`
when there's no specific time from the lead — never invent times.

---

## The agent loop — order of operations

`apps/worker/src/agent/run.ts`. Per inbound:

1. **Load context** via `get_conversation_context` RPC (last 20 msgs + lead + brokerage + listings snapshot)
2. **Normalize input** — Whisper transcription if voice, Sonnet vision if image, language detection
3. **Pre-checks (9 steps)** — first match wins:
    1. STOP regex (EN/AR/HI keywords)
    2. `leads.opted_out=true` → silent
    3. `brokerages.ai_paused=true` → silent
    4. Spam classifier (Haiku) → mark `state='spam'`
    5. Consent gate (when `current_step='awaiting_consent'`)
    6. HUMAN keyword regex → escalate
    7. `current_handler != 'ai'` → silent
    8. Negotiation/out-of-scope classifier (Haiku) → escalate
    9. Prompt injection classifier (Haiku) → polite redirect
    10. Right-to-erasure detector (Haiku) → admin Slack approval queue *(Stage 5 addition; not in original 9)*
4. **H1 cap check** — `check_daily_anthropic_spend_cap`. Exceeded → `ai_paused=true`, audit, fallback template
5. **H2 cap check** — `check_per_conversation_hourly_cost`. Exceeded → escalate, audit
6. **Build prompt + messages** — system prompt with placeholder substitution, history from ctx.recentMessages
7. **Tool-use loop** (max 6 iterations):
   - `callAnthropicWithRetry` (3x exponential backoff)
   - On `tool_use`: dispatch → append `tool_result` → re-call
   - Record cost after each call
   - On exhausted retries → `handleAnthropicOutage` (static template, mark `ai_pending_recovery`, after 5min set `ai_paused`)
8. **Post-checks (4 layers)**:
    1. Anti-hallucination regex (prices, sqft, building names not in `grounded_listing_ids`) — block
    2. Anti-hallucination Haiku (deferred, not yet implemented)
    3. Anti-generic Haiku (deferred, not yet implemented)
    4. Audit fields populated (`grounded_listing_ids`, `agent_action_json`); after-hours stamp appended; rate limit check
9. **Send via `sendWhatsAppTwoPhase`** (H4: insert pending → Twilio call OUTSIDE txn → update sent)
10. **PostHog event** + cost record

---

## Background tasks (8 total)

All wired in `apps/worker/src/index.ts`.

| Task | Type | Cadence | What it does |
|---|---|---|---|
| `inbound` | BullMQ consumer | Per message (8s debounce via `jobId=conv-<id>`) | Runs the agent loop |
| `pending-recovery` | setInterval | 60s | H4 retry of stuck `messages.status='pending'` outbounds |
| `viewing-timeout` | setInterval | 60s | +0 re-ping agent, +30 broker alert, +90 lead apology + leak event |
| `listing-status` | setInterval | 60s | Active→sold/reserved/off_market detection; notifies affected leads, cancels pending viewings |
| `followup` | setInterval | 60s | Drains `follow_up_queue` for 24h/48h re-engagements |
| `ai-health` | setInterval | 60s | When `ai_paused='anthropic_outage'`, probes Haiku, auto-recovers |
| `daily-report` | BullMQ repeatable | `0 17 * * *` tz=Asia/Dubai | Aggregates today's metrics, posts to `slack_leads_channel_id`, attempts WhatsApp summary |
| `cost-alert` | BullMQ repeatable | `0 2 * * *` | Yesterday vs 7-day rolling avg, fires Slack alert if ≥3× |

BullMQ repeatable jobs use `jobId` for idempotency on restart. setInterval
runners use an in-flight guard to prevent dogpile.

---

## H1-H5 implementation map

The 5 HIGH eng-review fixes are load-bearing. Where each lives:

| Fix | What | Where |
|---|---|---|
| **H1** | Daily Anthropic spend cap | `brokerages.daily_anthropic_spend_cap_usd` field; `check_daily_anthropic_spend_cap` RPC; checked in `run.ts` before every Sonnet call; on hit → audit_log + posthog + fallback template |
| **H2** | Per-conversation hourly cost cap | `brokerages.per_conversation_hourly_cost_cap_usd`; `cost_tracking.conversation_id + hour`; `check_per_conversation_hourly_cost` RPC; checked in `run.ts`; on hit → escalate + audit + posthog |
| **H3** | Round-robin skips inactive agents | `agents.active boolean`; `find_round_robin_agent` RPC filters `WHERE active=true`; `request_viewing` handler checks `agents.active` before using `listings.agent_id`, else falls back to RPC, else broker alert |
| **H4** | Two-phase outbound send | `messages.status` enum {`pending`, `sent`, `failed`, `anonymized`} + partial index on pending rows; `sendWhatsAppTwoPhase` inserts pending → calls Twilio OUTSIDE txn → updates sent; `pending-recovery` cron retries stale pending rows every 60s |
| **H5** | PII anonymization | `messages.body_anonymized boolean`; `delete_lead_pii` RPC redacts + writes audit_log; `get_conversation_context` RPC returns placeholder body for anonymized rows so the agent never sees deleted content |

**These are not optional.** Any future change to the agent loop or DB schema
must preserve them. CLAUDE.md ground rule 5 makes this explicit.

---

## Local dev — how to run

```sh
# 1. Make sure .env exists at the repo root (cp .env.example .env, then fill in)
bash tools/setup.sh        # validates each credential without printing values

# 2. Boot api + worker on PORT=8080
set -a && source .env && set +a
bun install
PORT=8080 bun run apps/api/src/index.ts &
bun run apps/worker/src/index.ts &

# 3. Open one of these in your browser
#    http://localhost:8080/health             — DB ping
#    http://localhost:8080/chat               — browser chat UI (CHAT_DEV_MODE bypasses Twilio)
#    http://localhost:8080/dashboard/dubai-sky-realty  — mobile metrics + recent leads
#    http://localhost:8080/demo               — 12 pre-built scenarios
```

**For real WhatsApp on a phone:**
```sh
ngrok http 8080
# Twilio Console → Sandbox → WHEN A MESSAGE COMES IN: <ngrok>/twilio/inbound (POST)
# Slack app → Interactivity URL: <ngrok>/slack/action
# Slack app → Slash commands URL: <ngrok>/slack/commands
```

**For the booking flow (Slack DM with Confirm/Reject buttons), set Layla's
slack_user_id to your real Slack member ID:**
```sql
UPDATE agents SET slack_user_id = 'U07YOUR_REAL_ID'
 WHERE id = '00000000-0000-0000-0000-00000000a002';
```

---

## Browser chat UI (`/chat`)

Not in original spec. Added because Sai needed to test the agent without
real WhatsApp. Path: `apps/api/src/routes/chat.ts`.

- `GET /chat` — list of recent threads
- `GET /chat/:phone` — full conversation as WhatsApp-style bubbles
- `POST /chat/:phone/send` — inserts inbound + runs agent INLINE (bypasses
  BullMQ debounce so reply is visible in <10s)
- `POST /chat/:phone/reset` — wipes the lead so the next message starts a
  fresh consent gate

How it works: the route sets `process.env.CHAT_DEV_MODE = "1"` before
running the agent. `sendWhatsAppTwoPhase` checks this and skips the actual
Twilio API call (still writes the DB row with a synthetic `chat-dev-out-…`
sid and `status='sent'`). Production never sets this env var.

**Trade-off:** the chat UI bypasses the 8s debounce, so duplicate clicks
within seconds produce duplicate agent runs. Real WhatsApp through Twilio
is debounced correctly. Deliberate.

---

## Spec divergences (where this build differs from product-design.md)

These are the conscious deviations. If you're tempted to "fix" the code to
match the spec, read the rationale first.

### 1. `get_matching_listings` is a hard filter, not a ranker

**Spec:** rank listings by area + bedrooms + budget match score; return top 5
regardless of whether they actually match.

**Build:** area, transaction, bedrooms are HARD filters. Budget is soft
(±10% tolerance). Only listings that match ALL hard filters are returned.

**Why:** during testing, the bot asked for "Dubai Marina rentals" (none
exist), got back a Business Bay rental (only rental in DB), and tried to
frame it as "close to Dubai Marina." That's a false claim — Business Bay
is ~10 km from Marina on the opposite side of the city. The fix happened
in `0002_rpcs.sql` after Stage 5 was pushed.

### 2. The dashboard is a Hono route, not a Next.js app

**Spec:** "Next.js minimal" Vercel app for the dashboard.

**Build:** `apps/api/src/routes/dashboard.ts` renders server-side HTML with
inline CSS. Mobile-first, dark-mode aware, zero client-side JS, zero build
step.

**Why:** scaffolding Next.js for a single read-only page was unnecessary
plumbing. Same outcome with one route file. If pilot 2 needs interactive
dashboard features, extract this into a Next.js app reading from the same
Supabase.

### 3. After-hours stamp is owned by post-checks, not the system prompt

**Spec:** prompt instructs Sonnet to "append a short note that the agent
will confirm in the morning."

**Build:** prompt explicitly tells Sonnet **NOT** to mention working hours.
Post-checks owns the canonical stamp.

**Why:** the original wording caused the model to write its own version,
then post-checks appended the canonical version on top → doubled stamp.
Sonnet 4.6 follows positive instructions weakly but follows explicit
prohibitions strongly.

### 4. Vision-output cannot ground prices

**Spec:** image vision describes the lead's property screenshot.

**Build:** vision output is injected as context but post-checks layer 1
still blocks any price/sqft/building name not in `grounded_listing_ids`.
So the bot can describe what it sees in an image but can't quote a price
based on it.

### 5. `request_viewing` reschedule = simplified

**Spec:** Slack "Suggest a new time" button uses Haiku to parse natural-
language time and propose to lead.

**Build:** "Suggest a new time" flips conversation to `current_handler='human'`
and the agent messages the lead directly via WhatsApp Web. Natural-language
reschedule via Haiku is deferred to post-launch.

### 6. `slack-action` does NOT do `payload.user.id == agents.slack_user_id`
**check on PII deletion buttons**

**Spec:** every Slack action verifies the clicker is the assigned agent.

**Build:** for `viewing_*` buttons this check fires. For `pii_approve` /
`pii_reject`, the check is skipped — the security boundary is the Slack
admin channel membership (anyone in `#admin` can approve). Documented
inline in `slack-action.ts`.

### 7. Escalation Slack card includes context

**Spec:** alert with reason + summary.

**Build:** alert with reason + summary + lead profile (5 captured fields) +
last 6 turns rendered inline + "Open full thread" button linking to
`/chat/<phone>`. Added post-Stage-5 because the original card left the
human agent context-blind.

---

## Security posture for pilot 1

- Service-role Supabase key in worker; anon key never used; no client-side
  Supabase calls
- Twilio HMAC-SHA1 verified on every `/twilio/inbound`; reject 403 on bad sig
- Slack signing-secret HMAC-SHA256 verified on every `/slack/action` and
  `/slack/commands`; 5-minute replay window
- For viewing buttons: `payload.user.id == agents.slack_user_id` for the
  assigned agent (else ephemeral reject)
- RLS off (single tenant); pilot 2 enables it
- No customer PII in PostHog events; only structured outcome categories
- All sensitive operations write `audit_log` (PII deletion, ai_paused flips,
  cap hits, manual setting changes)
- The `/chat` dev UI is meant for local-only testing; in production it
  would either be removed or gated behind auth (currently slug-only "auth"
  same as the dashboard)

---

## Operator dashboard

Sidebar layout, mobile-responsive, brand palette (forest green `#0B4A3A` +
terracotta `#D4623E`). All routes live in `apps/api/src/routes/dashboard.ts`.

| Route | Purpose |
|---|---|
| `GET /dashboard/:slug?q=&filter=` | Overview: attention banner + 5 stat cards + 14-day leak-rate trend + recent leads list with View details / Analyse / Open chat per row. Filters: all / need_human / qualified / today / week. Search by phone, name, area. |
| `GET /dashboard/:slug/escalations` | Escalation queue: profile + last lead message + click-through to detail |
| `GET /dashboard/:slug/leads/:phone[?analyse=1]` | Lead detail: profile, captured requirements, conversation state, viewings, full chat. With `?analyse=1`, runs Haiku-backed lead summary at top. Dev mode renders agent_action_json trace under each bot bubble. |
| `GET /dashboard/:slug/agents[?q=]` | Agents list with avatars, edit links |
| `GET /dashboard/:slug/agents/new` + `POST /dashboard/:slug/agents` | Create agent form |
| `GET /dashboard/:slug/agents/:id/edit` + `POST /dashboard/:slug/agents/:id` | Edit agent (name/phone/email/Slack ID/languages/active) |
| `GET /dashboard/:slug/listings[?q=&tx=&area=]` | Listings list: tabs for Sale/Rent + area chips + search |
| `GET /dashboard/:slug/listings/new` + `POST /dashboard/:slug/listings` | Create listing |
| `GET /dashboard/:slug/listings/:id/edit` + `POST /dashboard/:slug/listings/:id` | Edit listing (all fields + status: active/reserved/sold/off_market — sold/off_market triggers cron cascade) |
| `GET /dashboard/:slug/settings` + `POST /dashboard/:slug/settings` | Brokerage settings: hours, days, timezone, language, consent mode, RERA, broker contact, Slack channels, AI cost caps, agent-confirmation timeouts |
| `POST /dashboard/:slug/ai-pause` | Toggle AI pause flag (modal-confirmed) |
| `POST /dashboard/:slug/dev-mode` | Toggle dev mode cookie (sidebar bottom) |

Dev mode shows agent_action_json expanded as numbered tool-call cards under
each outbound bubble. Useful for debugging "what did the agent do this turn?"
without trawling logs.

"Analyse conversation" button uses Haiku 4.5 (~$0.002 / call), cached on
`leads.last_analysis_text` keyed by message count. Same chat → instant
return; new message → fresh analysis on next click.

---

## Google Calendar OAuth

The brokerage admin authorizes once; we store a refresh token in
`brokerages.google_oauth_refresh_token`. The `propose_viewing_slots` tool
hits the freebusy API on every viewing booking to compute real available
slots. Friday is excluded (Dubai weekend) via the `business_days` array.

**Tradeoff vs service account:** the project's GCP org policy
(`iam.disableServiceAccountKeyCreation`) blocked service account keys, so
we went OAuth instead. Production-grade — same path Google itself
recommends for user-owned calendar resources.

**Setup (one-time per brokerage):**
1. GCP project with Calendar API enabled
2. OAuth consent screen + Web client (redirect URI = `<public-url>/oauth/google/callback`)
3. Brokerage admin opens `<public-url>/oauth/google/start` → authorizes
4. (Operator) sets `brokerages.google_calendar_id` to the calendar's `c_xxxx@group.calendar.google.com` ID

**Env vars:**
- `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`

**Smoke test:** `bun run tools/test-google-calendar.ts` — pulls 5 real free
slots from the connected calendar, prints them.

**Refresh token storage:** plain text in DB for pilot 1. Pre-pilot 2:
column-level encryption (Supabase Vault or app-side libsodium).

---

## PWA installable

Tap "Install app" in the dashboard sidebar → installs as a native-feeling
home-screen app on iOS and Android. Files: `apps/api/src/routes/pwa.ts`.

- `/manifest.webmanifest` — name, icons, brand theme color
- `/icon.svg` — inline brand mark (forest green tile + white "A" + accent dot)
- `/sw.js` — minimal pass-through service worker (required for Chrome's install criteria)
- Apple touch icon meta tags in every dashboard page

The `<button id="pwa-install-btn">` captures Chrome's `beforeinstallprompt`
to call `prompt()` directly. On iOS Safari (no API), tapping shows a
3-step modal with manual Add-to-Home-Screen instructions.

No offline support — agents need live data. Real PNG icons deferred until
brand graphics finalized.

---

## EOI capture (off-plan flow extension)

In Dubai off-plan real estate, an **Expression of Interest (EOI)** is the form
a buyer fills (often with a refundable AED 20K-50K deposit) to register their
intent to buy a unit when the project launches. Critically, the form carries
the broker's RERA permit code — that code locks the eventual sale (and the
broker's 2-4% commission) to the brokerage. Without EOI, the lead walks into
the developer's sales center on launch day and the developer's in-house team
takes the sale.

### Flow extension (off-plan Steps 7+)

After `send_brochures` (Step 6) returns, the bot now goes:

```
Step 7   ask_eoi_interest({ project_name })  →  3-button picker
                                            │
       ┌────────────────────────┬───────────┴────────────────┐
       │                        │                            │
   eoi_yes                    eoi_more                      eoi_no
       │                        │                            │
       ▼                        ▼                            ▼
Step 7a  Ask 4 fields       Step 7b  2-line             Step 7c
  one at a time:              explanation,                escalate_to_human(
   - email                    re-prompt picker             reason='off_plan_inquiry')
   - nationality              (back to Step 7)
   - preferred_unit_type
   - preferred_floor_pref
       │
       ▼
Step 7a  capture_eoi(...)  →  INSERT into expressions_of_interest (status='collected')
       │                       returns { eoi_id, project_name, ... }
       ▼
Step 7a  escalate_to_human(reason='off_plan_eoi', summary='EOI #<id> ready: ...')
```

### Schema

`expressions_of_interest` (migration `0007_expressions_of_interest.sql`):

| Field | Notes |
|---|---|
| `id`, `brokerage_id`, `lead_id`, `conversation_id`, `off_plan_project_id` | FKs |
| `agent_id` | nullable; populated when human agent picks up the EOI |
| `status` | enum: collected → submitted → confirmed / rejected / withdrawn |
| `full_name`, `phone`, `budget_max` | pre-filled from `leads` row by the bot |
| `email`, `nationality`, `preferred_unit_type`, `preferred_floor_pref` | captured by the bot in Step 7a |
| `emirates_id_collected`, `passport_collected` | ticked by human agent at viewing |
| `notes` | free-text, agent-edited |
| `created_at`, `submitted_at`, `developer_response_at` | lifecycle timestamps |

3 indexes: `(brokerage_id, status, created_at DESC)` for the admin list page,
`(lead_id)` for the lead detail join, `(off_plan_project_id, status)` for
project-side reporting.

### Hard punts (recommended defaults — current behavior)

1. **Emirates ID + passport collection:** human agent collects in-person at
   viewing. File-upload UX over WA is dicey and the agent verifies ID anyway.
2. **Refundable deposit collection:** human agent / developer payment link.
   Payment over WA is complex and compliance-heavy.
3. **EOI requires explicit lead opt-in.** Bot never auto-registers — would
   risk UAE consumer-protection norms.
4. **Broker's RERA code:** auto-pulled from `brokerages.rera_permit` on the
   CSV export. No per-EOI override.

### Tools

- `ask_eoi_interest({ project_name })` — picker handler (3 quick-reply
  buttons via the new `eoi_interest_picker` Twilio Content template, env var
  `TWILIO_CONTENT_SID_EOI_INTEREST`). Selection_ids: `eoi_yes`, `eoi_more`,
  `eoi_no`.
- `capture_eoi({ project_id, email, nationality, preferred_unit_type,
  preferred_floor_pref })` — DB-write handler. Pre-fills full_name + phone +
  budget_max from `leads`. Returns `{ eoi_id, project_name, ... }`. Verifies
  `project_id` belongs to this brokerage (defense-in-depth — hallucinated
  ids can't poison the DB).
- `escalate_to_human` — adds `off_plan_eoi` to the existing reason enum.

### Dashboard

`/dashboard/<slug>/eois` (admin-only):
- Filter tabs by status (All · Collected · Submitted · Confirmed · Rejected ·
  Withdrawn) with badge counts
- One row per EOI: lead name + phone + project + unit type + floor + email +
  nationality + status badge + EID-collected indicator + created date
- Inline edit popover: change status + tick `emirates_id_collected` /
  `passport_collected` + edit notes
- "Export CSV" button: includes brokerage's RERA permit + all fields, ready
  to hand to developer's launch team. Status filter applies to the export.
- `submitted_at` is set on the FIRST flip to status='submitted' and never
  again — broker can see when each EOI actually went out.

### Files

| Path | Role |
|---|---|
| [`packages/db/migrations/0007_expressions_of_interest.sql`](packages/db/migrations/0007_expressions_of_interest.sql) | Schema |
| [`packages/db/src/schema.ts`](packages/db/src/schema.ts) | Drizzle mirror — `expressionsOfInterest` table |
| [`apps/worker/src/agent/tools.ts`](apps/worker/src/agent/tools.ts) | Tool definitions for `ask_eoi_interest` + `capture_eoi`; `off_plan_eoi` added to escalate enum |
| [`apps/worker/src/agent/tool-handlers.ts`](apps/worker/src/agent/tool-handlers.ts) | Handlers for both tools |
| [`apps/api/src/routes/dashboard.ts`](apps/api/src/routes/dashboard.ts) | 3 routes (`/eois`, edit POST, CSV export) + sidebar "EOIs" link |
| [`packages/prompts/src/system-en.md`](packages/prompts/src/system-en.md) | Off-plan flow extended with Steps 7, 7a, 7b, 7c |
| [`packages/prompts/src/system-ar.md`](packages/prompts/src/system-ar.md) + [`.hi`](packages/prompts/src/system-hi.md) | Same extension translated |
| [`tools/setup-twilio-content.ts`](tools/setup-twilio-content.ts) | `eoi_interest_picker` Content template definition |
| [`apps/worker/test/eoi.test.ts`](apps/worker/test/eoi.test.ts) | 9 unit tests for `capture_eoi` (input validation + DB integration with mocked db) |

---

## Multi-language (EN · AR · HI)

The agent runs in three languages today: English, Arabic, and Hindi.
Routing is per-lead, set by `leads.preferred_language` (populated by the
Haiku-based `detectLanguage` classifier on the lead's first inbound).

### How it routes

```
lead inbound → input-normalize.ts → detectLanguage(text) → set leads.preferred_language
                                                                       ↓
                                          run.ts loads SYSTEM_PROMPTS[language]
                                                                       ↓
                                         outbound replies follow the lead's lang
```

The system prompts live at:
- [`packages/prompts/src/system-en.md`](packages/prompts/src/system-en.md) — canonical, ~240 lines
- [`packages/prompts/src/system-ar.md`](packages/prompts/src/system-ar.md) — Arabic, structurally identical
- [`packages/prompts/src/system-hi.md`](packages/prompts/src/system-hi.md) — Hindi, structurally identical

`SYSTEM_PROMPTS` in [packages/prompts/src/index.ts](packages/prompts/src/index.ts) maps `'en' | 'ar' | 'hi'` → the right file.

### Translation status (2026-05-15)

AR + HI prompts were auto-translated by Claude Opus 4.7. Each file's HTML
header comment notes it requires a native Dubai-language validator review
before pilot 1 production rollout — particularly the **"Words and patterns
you NEVER use"** banned-phrases list, which is language-specific (every
language has its own AI-tell vocabulary that needs human curation).

The 13 `message_templates` keys have AR + HI body variants seeded by
`tools/seed-demo.ts`. Run `bun run seed` to populate the new rows;
existing EN rows are left untouched (`onConflictDoNothing`).

### Hard rules across languages

- Tool names (`get_matching_listings`, `ask_transaction_type`, etc.) are
  **always English** — they're API identifiers, not user-facing strings.
- Variable placeholders (`{{brokerage_name}}`, `{{rera_clause}}`,
  `{{preferred_language}}`, `{{agent_name}}`, etc.) are **preserved
  verbatim** in all language files.
- Numbers and currency stay in Latin script even in AR/HI files (UAE
  business standard: `AED 2,350,000` in any language).
- WhatsApp handles RTL automatically based on script — no special markup
  needed in outbound messages.

### What needs human review before going live

1. **Banned-phrases lists** in each AR/HI file's "Words and patterns you
   NEVER use" section — extend with native idioms that mark a chatbot.
2. **Tone register**: AR file uses slightly informal Modern Standard
   Arabic (MSA) suitable for Khaleeji + Egyptian + Levantine speakers.
   Validate this is the right register for the broker's customer base.
3. **Hindi register**: clean Hindi in Devanagari script. Most UAE-Indian
   customers code-mix EN-Hindi on WhatsApp; the pure-Hindi prompt serves
   anyone who explicitly chose `preferred_language='hi'`.
4. **Off-plan flow vocabulary** in AR/HI — terms like "على الخارطة"
   (off-plan) and "ऑफ-प्लान" should be checked against what local Dubai
   brokers actually say to customers in those languages.

---

## Listing CSV import

Real Dubai brokerages have 100-500+ active listings already living in CRMs
like PropSpace or MasterKey. Manually clicking "Add listing" 500 times is
the kind of friction that breaks onboarding before it starts. The CSV
import takes a CRM export and lands every row in our `listings` table.

### Flow

1. Admin opens `/dashboard/<slug>/listings/import`.
2. Optionally clicks "Download template" → gets `listings-import-template.csv`
   with the right headers + 3 example rows.
3. Picks their CSV file + chooses "Dry run only" (default ON) → submits.
4. We parse server-side via [`csv-parse.ts`](apps/api/src/lib/csv-parse.ts)
   (RFC 4180 — handles quoted fields, escaped quotes, BOM, CRLF/LF).
5. [`listing-import.ts`](apps/api/src/lib/listing-import.ts) validates each
   row + resolves `agent_email`/`agent_phone` → `agents.id` (in-memory
   lookup, no N+1) + dedups against existing listings on
   `(title, area, bedrooms, price)`.
6. Result page shows three sections: Errors (skipped), Duplicates (skipped),
   Insertable (would be / was inserted). Each row shows its CSV line number.
7. Admin reviews → un-checks "Dry run" → re-submits → all valid rows
   INSERTed in one transaction.

### CSV format

| Column | Required | Notes |
|---|---|---|
| `title`, `area`, `bedrooms`, `price_aed`, `transaction` | ✓ | bedrooms ∈ (studio, 1, 2, 3, 4, 5, 5+); transaction ∈ (sale, rent) |
| `ref_no`, `building`, `description`, `listing_url` | — | free text |
| `bathrooms`, `sqft`, `parking_spaces` | — | numeric or empty (warning + null on bad) |
| `rent_period` | — | only used when transaction=rent |
| `agent_email` | — | matched first against this brokerage's `agents.email` |
| `agent_phone` | — | fallback if no email; warning + null if neither resolves |
| `furnished` | — | accepts true/false/yes/no/1/0; warning + false on others |
| `status` | — | enum (active, reserved, sold, off_market); defaults to active |

### Constraints + defaults

- **Row cap:** 1000 per upload. Larger imports are rare in pilot 1; rejected
  with a friendly message so the admin can split the file.
- **Dedup:** `(brokerage_id, title, area, bedrooms, price_aed)` as the
  composite key. Idempotent: re-uploading the same CSV produces 0 new rows.
- **Agent assignment:** `agent_id=null` is fine — the round-robin RPC
  (`find_round_robin_agent` per H3) takes over at viewing-request time.
- **Status:** if a row resolves to `status=sold` or `off_market`, the
  listing is imported with that status (won't show in the bot's matching
  flow). Useful for backfilling historical inventory.

### Files

| Path | Role |
|---|---|
| [`apps/api/src/lib/csv-parse.ts`](apps/api/src/lib/csv-parse.ts) | Pure-TS RFC 4180 parser. ~120 LOC. |
| [`apps/api/src/lib/listing-import.ts`](apps/api/src/lib/listing-import.ts) | Validation + agent resolution + dedup + COMMIT. |
| [`apps/api/src/routes/dashboard.ts`](apps/api/src/routes/dashboard.ts) | 3 routes (`GET /listings/import`, `POST /listings/import`, `GET /listings/import-template.csv`) + the result-page render. |
| [`tools/sample-listings.csv`](tools/sample-listings.csv) | Template downloadable via the in-app link (also inlined in dashboard.ts as `LISTINGS_IMPORT_TEMPLATE_CSV` so the download endpoint doesn't need disk I/O). |
| [`apps/api/test/listing-import.test.ts`](apps/api/test/listing-import.test.ts) | 17 unit tests (parser + records). DB-touching `prepareImport` + `commitImport` deferred to integration tests. |

### What's deferred (bulk-edit follow-up)

The MUST gap title is "Listing CSV import + bulk edit." The bulk-edit
piece (multi-select rows in the listings grid → bulk action like "set all
to off_market" or "reassign to agent X") is a meaningfully bigger UI
build and lands as a follow-up. The import side is what unblocks
onboarding; bulk-edit is what makes day-2 ops smoother.

---

## Notification routing (Slack → WhatsApp)

Per locked design decision #8 (2026-05-15), the system is migrating from Slack
to WhatsApp for all 4 operator notification flows. The migration is
**per-brokerage** — `brokerages.notification_channel` enum (`slack` |
`whatsapp` | `both` | `none`) controls routing.

### The 4 categories + which template carries each

| Category | Today (Slack) | New (WhatsApp Content template) | Buttons |
|---|---|---|---|
| A. Agent viewing-confirm DM | `chat.postMessage` block-kit DM to `agents.slack_user_id` | `agent_viewing_confirm` to `agents.phone` | Confirm · Suggest new time · Reject |
| B. Lead escalation alert | `chat.postMessage` to `slack_leads_channel_id` | `lead_escalation_alert` to `brokerages.broker_phone` | URL → Open thread |
| C. PII deletion approval | `chat.postMessage` to `slack_admin_channel_id` | `pii_deletion_approval` to `brokerages.broker_phone` | Approve deletion · Hold |
| D. Broker admin alerts (cost spike, AI paused, viewing timeout, daily report) | `chat.postMessage` to `slack_admin_channel_id` | `broker_admin_alert` to `brokerages.broker_phone` | URL → Open dashboard |

### Files

| Path | Role |
|---|---|
| [`apps/worker/src/lib/notifications.ts`](apps/worker/src/lib/notifications.ts) | The abstraction. 5 functions (`notifyAgentViewingRequest`, `notifyLeadEscalation`, `notifyPiiDeletionRequest`, `notifyOperationalAlert`, `notifyAgentViewingCancelled`) + `resolveBrokerageRouting` helper. |
| [`apps/worker/src/lib/wa-operator-send.ts`](apps/worker/src/lib/wa-operator-send.ts) | Direct Twilio `messages.create` for operator templates. No two-phase H4 pattern (operators aren't leads). |
| [`apps/worker/src/agent/agent-actions.ts`](apps/worker/src/agent/agent-actions.ts) | Handles WA inbound from agents — button taps + REASSIGN free-text fallback. |
| [`apps/api/src/routes/twilio-inbound.ts`](apps/api/src/routes/twilio-inbound.ts) | Detects agent vs lead via `resolveAgentByPhone`; routes accordingly. |
| [`tools/setup-twilio-content.ts`](tools/setup-twilio-content.ts) | Template definitions + Twilio Content API setup. |

### Correlation: how an agent's button-tap maps to a viewing

WhatsApp Content template buttons have FIXED payload IDs at template-create
time (Meta restriction). We can't bake `viewing_id` into the button payload
itself. Instead, we use Twilio's `OriginalRepliedMessageSid`:

1. We send `agent_viewing_confirm` to the agent → Twilio returns
   `MessageSid = OUTBOUND_SID`.
2. We `UPDATE viewing_confirmations.provider_message_id = OUTBOUND_SID`.
3. Agent taps Confirm → Twilio webhook fires with
   `OriginalRepliedMessageSid = OUTBOUND_SID`.
4. `agent-actions.ts` selects from `viewing_confirmations WHERE
   provider_message_id = OUTBOUND_SID` to resolve the viewing.
5. Defense-in-depth: rejects if `viewing_confirmations.agent_id` doesn't
   match the inbound's `From` phone's agent.

### Agents are NOT leads

Agent inbound messages never:
- get persisted to `messages`
- create `conversations` rows
- enter the lead agent loop (consent gate, qualification, escalation paths)
- show in dashboard lead grids or metrics

The `resolveAgentByPhone` check in `twilio-inbound.ts` short-circuits the
lead path entirely. Agents are operators; their messages are routed straight
to `agent-actions.ts` and then 204'd.

### Reassign as free-text

Quick-reply buttons cap at 3 per template (Meta restriction). We picked
Confirm / Suggest new time / Reject as the buttons; "Reassign" becomes a
free-text fallback: agent texts `REASSIGN` → `agent-actions.ts` finds
their only pending viewing and reassigns via the `find_round_robin_agent`
RPC. Refuses if zero or multiple pending viewings (ambiguous — bot asks
the agent which one).

### Migration plan

1. Migration `0005_notification_channel.sql` set existing brokerages to
   `'slack'` so dubai-sky-realty doesn't break.
2. New brokerages onboarded post-migration default to `'whatsapp'`.
3. Per-broker flip: each broker confirms readiness → admin opens
   `/dashboard/<slug>/settings` → flips Notification channel from `slack`
   → `whatsapp` (or `both` for a transition window).
4. Once Meta approves the 4 Twilio Content templates and the
   `TWILIO_CONTENT_SID_*` env vars are set, the WA branch fires; until
   then notifications.ts audit-logs `wa_template_sid_missing` and degrades
   gracefully.

---

## Portal lead ingestion (email-bridge)

Phase 1 of the broker-fit "portal lead ingestion" gap. Brokers in Dubai do
not get the bulk of their qualified leads via WhatsApp — they get them via
Bayut, Property Finder, and Dubizzle, which all push leads to the broker as
an email the moment a consumer fills the "Contact Agent" form on a listing.
This subsystem catches those emails and turns them into leads + WhatsApp
auto-responses within ~30 seconds.

**Phase 2 (post-Dubai trip)** replaces / supplements this with direct portal
API partnerships (Bayut Leads API, PF lead-forwarding API) for "official
integration" sales credibility. The email-bridge keeps working alongside;
brokers who don't qualify for the API tier stay on it.

### Data flow

```
Bayut / PF / Dubizzle  →  broker's Gmail / Outlook
                          (auto-forward rule on
                          subject:"New lead*" etc.)
                                ↓
              leads-<brokerage-slug>@<PORTAL_INBOUND_DOMAIN>
                                ↓
                          Postmark Inbound
                                ↓
   POST /portal-inbound  (HTTP basic-auth from POSTMARK_INBOUND_WEBHOOK_*)
                                ↓
          1. parseInboundSlug — resolve brokerage from local-part
          2. INSERT portal_lead_intakes (status='received')
             — onConflictDoNothing on (provider, MessageID) for replay safety
          3. queue → QUEUE.portalInbound  (BullMQ, jobId = intakeId)
                                ↓
              [Day 3+] worker picks up the intakeId
                                ↓
       parser router  (bayut / property-finder / dubizzle / haiku-universal)
                                ↓
      INSERT lead (idempotent on brokerage+phone) + INSERT conversation
                                ↓
        if brokerages.portal_auto_message: queue WA outbound (template:
        portal_lead_intro_en) via sendWhatsAppTwoPhase (H4 pattern)
                                ↓
              from lead's first WA reply onward, normal agent loop
```

### Tables touched

| Table | Columns added | Why |
|---|---|---|
| `brokerages` | `portal_inbound_slug` (text, unique-where-not-null, format-checked), `portal_auto_message` (bool, default true) | Per-brokerage inbound address + per-brokerage auto-response toggle |
| `portal_lead_intakes` (NEW) | id, brokerage_id, provider, provider_message_id (unique), from_address, to_address, subject, detected_source, status, parsed_data jsonb, lead_id, failure_reason, created_at | Audit log + idempotency root + per-brokerage volume metrics |

Migration: [`packages/db/migrations/0004_portal_email_bridge.sql`](packages/db/migrations/0004_portal_email_bridge.sql).

### Files

| Path | Role |
|---|---|
| [`apps/api/src/routes/portal-inbound.ts`](apps/api/src/routes/portal-inbound.ts) | The Postmark webhook receiver. Verifies basic-auth, resolves brokerage, inserts intake, queues job. ~250 LOC. |
| [`apps/api/test/portal-inbound-slug.test.ts`](apps/api/test/portal-inbound-slug.test.ts) | 9 unit tests for `parseInboundSlug`. |
| `apps/worker/src/lib/portal-parser/` (Day 3+) | Per-portal parsers + Haiku universal fallback. |
| `apps/worker/src/workers/portal-inbound.ts` (Day 3+) | BullMQ consumer that owns parsing + lead creation + WA send. |
| Settings UI | New "Portal lead ingestion" section in `/dashboard/<slug>/settings` showing the inbound address (auto-provisioned to the brokerage slug on first save) and the auto-message toggle. |

### Env vars

```
PORTAL_INBOUND_PROVIDER=postmark            # only postmark for now
POSTMARK_INBOUND_WEBHOOK_USER=<random>      # HTTP basic auth, embedded in
POSTMARK_INBOUND_WEBHOOK_PASS=<random>      # the webhook URL Postmark POSTs to
PORTAL_INBOUND_DOMAIN=in.autometa-ai.com    # MX records point here
```

### Operational invariants

1. **Idempotent.** Postmark retries failed webhook deliveries. The unique index
   on `(provider, provider_message_id)` makes every retry converge to the same
   `portal_lead_intakes` row. We never create a duplicate lead from a Postmark
   replay.
2. **Always 200.** Even on parse failure, signature failure, unknown brokerage,
   or malformed body, we return 200 OK to Postmark (with an audit-log entry on
   our side). The only exception is missing webhook auth, where we return 503
   so Postmark backs off rather than retrying into a black hole.
3. **No PII leak via slug enumeration.** Unknown / mistyped slugs return 200 OK
   with an internal `rejected_unknown_brokerage` row, not a 404 — so an
   attacker scanning the inbound domain can't enumerate which brokerages exist.
4. **DB writes happen before queue add.** The intake row exists before we
   enqueue the worker job, so a queue/Redis hiccup doesn't lose the email — the
   worker can be re-driven from `portal_lead_intakes WHERE status='received'`.
5. **Worker dedup at lead level.** When the worker creates the lead, the
   existing `leads_brokerage_phone_uniq` index ensures the same phone arriving
   from two portals within an hour creates one lead with two intake rows.
   The WA auto-response only fires once per lead, not per intake.

### Postmark setup (one-time, per Autometa AI deployment)

1. Sign up at postmarkapp.com → create a Server named "WhatsApp OS Inbound".
2. Set the inbound webhook URL to:
   `https://<USER>:<PASS>@autometa-whatsappos.up.railway.app/portal-inbound`
   where `<USER>/<PASS>` are random strings (used only here, never exposed).
3. Add an MX record on `<PORTAL_INBOUND_DOMAIN>` → `inbound.postmarkapp.com`,
   priority 10. Goes wherever `autometa-ai.com` DNS lives.
4. Set `POSTMARK_INBOUND_WEBHOOK_USER` and `POSTMARK_INBOUND_WEBHOOK_PASS` in
   the Railway environment to match step 2.

### Per-brokerage onboarding (handled in [`CLIENT_ONBOARDING.md`](CLIENT_ONBOARDING.md))

1. Open `/dashboard/<broker-slug>/settings` → Portal lead ingestion → save
   (auto-provisions the slug to match the brokerage slug).
2. Copy the displayed inbound address.
3. Walk the broker through setting up an auto-forward rule in their email
   client from their Bayut / PF / Dubizzle inboxes to that address.
4. Send a sample portal email through the system end-to-end to confirm the
   intake landed and (if `portal_auto_message=on`) the WA intro fired.

---

## Bugs fixed during real-WhatsApp testing

These are documented for posterity so they don't regress. All have at
least one regression test in the acceptance suite or a clear repro path.

| Bug | What | Fix location |
|---|---|---|
| **1. "ok" auto-reply** | `c.text("ok", 200)` was being delivered to the lead by Twilio sandbox as a literal message | `twilio-inbound.ts` returns `c.body(null, 204)` |
| **2. Triple welcome on rapid msgs** | 3 "Hello"s arriving within 8s each got their own first-message classification + welcome | `inbound.ts` skips jobs when newer inbound exists |
| **3. Premature escalation mid-qualification** | Bot escalated after 3 fields | `system-en.md` requires all 5 + handles "no specific budget" + graceful 0-results fallback |
| **4. Post-check blocked legitimate echoed prices** | Bot quoting "AED 2,000,000" (lead's budget) was rejected | `post-checks.ts` allows snapshot listings + lead budget + this turn's mark_qualified.budget_max |
| **5. Silent post-check escalations** | Lead got the handoff template but no Slack alert fired | `run.ts` calls `postPostCheckEscalationAlert` after `escalateConversation` |
| **G. Sonnet hallucinates listing UUIDs** | Sometimes used "downtown-boulevard-2bed" instead of UUID | Tool description tightened; tool errors recoverably (Sonnet self-corrects) |
| **I. API "must end with user message"** | Race when N inbounds arrive faster than worker drains | Stale-inbound check now skips on newer outbound too; `prompts.ts` strips trailing assistant turns as belt-and-braces |
| **J. Bot re-asked answered fields** | Lead said "buy" → next turn bot asked "buy or rent?" again | `system-en.md` explicit "track answered fields, never re-ask" |
| **L. Pre-check escalations never posted Slack** | HUMAN regex / negotiation / injection escalated DB state but no alert | `pre-checks.ts` `escalateConversation` accepts optional meta and calls `postPreCheckEscalationAlert` |

Plus latency: debounce 8s → 4s, max_tokens 1024 → 512, parallel tool dispatch,
prompt caching with `cache_control: ephemeral`. Combined: ~6–8s faster per turn.

---

## Schema additions

Both applied via Supabase MCP `apply_migration` (no local SQL file in the
repo — schema is mirrored in `packages/db/src/schema.ts`):

**`brokerages`** + 3 columns for Google Calendar OAuth:
- `google_calendar_id text` — set per-brokerage
- `google_oauth_refresh_token text` — set by `/oauth/google/callback`
- `google_oauth_connected_at timestamptz`

**`leads`** + 3 columns for analyse-cache:
- `last_analysis_text text`
- `last_analysis_at timestamptz`
- `last_analysis_message_count int` — cache key (re-runs when conversation grows)

---

## Pilot 2 roadmap (post-pilot-1, before first paying customer)

These are NOT in pilot 1 scope but MUST land before we onboard a second
brokerage or hand the dashboard to a real client.

### 1. Auth + role-based access control — Phase 1 ✅ SHIPPED

**Status:** the original "slug-only auth" has been replaced with real
Supabase Auth + sessions. The following are live in `apps/api`:

- ✅ Supabase Auth (email + password) — `apps/api/src/lib/auth.ts`
- ✅ HttpOnly cookie sessions — `SESSION_COOKIE_NAME` set on sign-in
- ✅ `brokerage_members` table mapping `auth.users.id` → `brokerage_id` + role — `packages/db/src/schema.ts`
- ✅ `agents.user_id` nullable FK to `auth.users(id)` — Phase 2 will populate as existing agents are linked
- ✅ `dashboardAuth` middleware gating `/dashboard/*` — `apps/api/src/lib/auth-middleware.ts`
- ✅ `/login` server-rendered email + password form — `apps/api/src/routes/login.ts`
- ✅ `/dashboard/members` admin (invite + role management) — `apps/api/src/routes/dashboard-members.ts`
- ✅ `/dashboard/me` per-agent home view — `apps/api/src/routes/dashboard-me.ts`

**Role model (target):**

| Role | Can | Cannot |
|---|---|---|
| **Brokerage admin** | Manage agents (add/remove/disable), edit listings, change settings, see ALL leads + conversations, pause AI | (no restrictions within their brokerage) |
| **Agent** | See only their assigned leads + viewings, message/escalate, mark qualified, edit own profile | Edit other agents, edit listings, change brokerage settings, see other agents' leads |
| **Read-only / observer** (optional) | View metrics + leads + listings, no writes | Anything destructive |

**Phase 2 — STILL OPEN:**
- 🟡 **`requireRole()` middleware** — per-route role gates. Marked in-flight in `auth-middleware.ts` and `auth.ts` comments. Without this, the role model above isn't actually enforced — all authenticated users see the same surface.
- 🟡 **Populate `agents.user_id`** — link existing seeded agents to `auth.users` rows so per-agent scoping works against real login accounts.

### 2. Multi-tenancy + Row-Level Security — 🔴 NOT YET SHIPPED

**Status:** RLS is **not enabled** on any table. No `ENABLE ROW LEVEL
SECURITY` in any migration. Today the api enforces tenant isolation only
at the app layer (via the `brokerage_members` membership lookup).

This is the **last hard blocker before Pilot 2.** RLS must be enforced
in Postgres itself so a bug in the app code (or a future direct-SQL
admin tool) cannot accidentally cross-tenant leak. Policies need to
enforce both:
1. "Brokerage X can't see brokerage Y's data" (cross-tenant)
2. "Agent A can't see agent B's leads within the same brokerage" (intra-tenant role scope)

When this lands, the single-tenant code path becomes one policy among
many.

### 3. Per-agent home view — ✅ SHIPPED

Already live at `/dashboard/me` — `apps/api/src/routes/dashboard-me.ts`.

### 4. Audit log surface

Every privilege-elevated action (member added/removed, settings
changed, AI paused) should write `audit_log` and surface in an admin
"Activity" page so the brokerage owner can see who did what. Half of
this exists already (`audit_log` table + writes from cap hits / PII
deletion); just needs a UI.

### 5. Mobile app (Expo wrapper)

Per earlier discussion: shipping a real iOS/Android app via Expo
becomes meaningful once auth + RBAC land. The app loads
`/dashboard/me` in a webview, plus native push notifications for
escalations and viewing requests. ~1–2 weeks once #1 is done.

---

## What's NOT done (production blockers, not code)

These are tracked separately because none are code that can be written —
they're configuration or copy that Sai owns.

1. **Real template copy** — 13 placeholder strings in `message_templates`
   need real wording (welcome already updated; opt-out ack, after-hours,
   follow-ups, listing-sold templates still placeholder)
2. **Arabic + Hindi translations** — `system-en.md` only
3. **`agents.slack_user_id`** — currently placeholders. Without real
   Slack member IDs the booking-flow Slack DM silently fails (DB row
   created but nobody is pinged). **This is the one most likely to bite
   the demo if not set.**
4. **Upstash Redis eviction** — currently `optimistic-volatile`; BullMQ
   warns on every connect and recommends `noeviction`
5. **Slack manifest interactivity URLs** — now that Railway is live, point
   Slack at `https://autometa-whatsappos.up.railway.app/slack/action` and
   `/slack/commands`
6. **Twilio production WhatsApp** — sandbox 50/day cap will block any
   long demo session. Application takes 3–5 days for Twilio review.
7. **Synthetic broker conversation row** — daily-report WhatsApp summary
   to `broker_phone` currently fails because there's no synthetic broker
   conversation. ~5-line fix once it's needed.

✅ **Railway deployment — DONE.** Live at
`https://autometa-whatsappos.up.railway.app`, GitHub auto-deploy wired to
`main`. Status dashboard served at `/status` from
`apps/api/src/routes/status.ts`.

---

## Useful queries

```sql
-- Lead's full profile
SELECT * FROM leads WHERE phone = '+9715004567890';

-- Every tool call the bot has made for a lead
SELECT direction, body, agent_action_json
FROM messages m
JOIN conversations c ON c.id = m.conversation_id
JOIN leads l ON l.id = c.lead_id
WHERE l.phone = '+9715004567890'
ORDER BY sent_at;

-- Today's daily report
SELECT * FROM daily_reports
WHERE brokerage_id = '00000000-0000-0000-0000-000000000001'
ORDER BY report_date DESC LIMIT 7;

-- Pause / resume the AI for a brokerage
UPDATE brokerages SET ai_paused = true, ai_paused_reason = 'manual', ai_paused_at = now()
 WHERE slug = 'dubai-sky-realty';

-- Audit log (PII deletions, cap hits, etc.)
SELECT event_type, actor, target_lead_id, metadata, created_at
FROM audit_log
ORDER BY created_at DESC LIMIT 20;

-- Cost today by brokerage
SELECT date, SUM(anthropic_estimated_usd) AS anthropic_usd, SUM(total_estimated_usd) AS total_usd
FROM cost_tracking
WHERE brokerage_id = '00000000-0000-0000-0000-000000000001'
  AND date >= current_date - 7
GROUP BY date ORDER BY date DESC;

-- Google Calendar connection status
SELECT slug, google_calendar_id IS NOT NULL AS has_cal,
       google_oauth_refresh_token IS NOT NULL AS has_token, google_oauth_connected_at
FROM brokerages WHERE slug = 'dubai-sky-realty';

-- Set Sai's real Slack ID on Pranav (P0 #5 — needed for booking demo)
UPDATE agents SET slack_user_id = '<U07_YOUR_REAL_ID>'
 WHERE name = 'Pranav Sharma'
   AND brokerage_id = '00000000-0000-0000-0000-000000000001';

-- All leads' last analysis preview
SELECT phone, LEFT(last_analysis_text, 60) AS preview, last_analysis_at
FROM leads WHERE last_analysis_text IS NOT NULL ORDER BY last_analysis_at DESC LIMIT 10;
```

---

## Most recent additions

- **Phase 1 auth shipped** — Supabase Auth + HttpOnly cookies + `brokerage_members` table + `agents.user_id` FK + `dashboardAuth` middleware + `/login` + `/dashboard/members` + `/dashboard/me`. Phase 2 (`requireRole()`, RLS) still pending.
- **Railway deployment live** at `https://autometa-whatsappos.up.railway.app` with GitHub auto-deploy on push to `main`. CA region, Railpack builder, healthcheck on `/health`, start command `bun run apps/api/src/index.ts`.
- **`/status` route** — visual project-status dashboard served from `apps/api/src/routes/status.ts`. Single canonical HTML at `apps/api/src/routes/status.html`.
- Major dashboard rebuild (sidebar, brand palette, edit forms, settings, dev
  mode, lead analyser, search/filters, modals, toasts)
- Google Calendar OAuth + `propose_viewing_slots` tool
- PWA installable
- After-hours stamp removed
- Full pause across crons
- Slack alerts on every escalation path
- Latency wins (4s debounce, parallel tools, prompt caching)
- 7 more agents + 18 more listings seeded
- 8 bug fixes from real-WhatsApp testing (documented above)
- Chat dev UI, dashboard recent-leads section, RPC area filter fix,
  after-hours stamp dedup, escalation Slack card with context
