# Tools Description: Autometa AI WhatsApp Lead OS v1

Companion document to `product-design.md` and `ARCHITECTURE.md`. Enumerates every third-party tool, library, and service the system currently runs on — what each one does, the role it plays inside the system, and how it is wired to the others. Diagrams use Mermaid.

> **Source of truth for "what's actually running" — `ARCHITECTURE.md`.** This file is kept in sync with the as-built reality, not the original spec. Where `product-design.md` and `ARCHITECTURE.md` disagree, `ARCHITECTURE.md` wins.

---

## 1. The full stack at a glance

```mermaid
flowchart LR
    subgraph EDGE["Edge / Channels"]
        TW[Twilio WhatsApp<br/>Business API]
        SLACK[Slack<br/>Workspace App]
        GCAL[Google Calendar<br/>OAuth + freebusy]
    end

    subgraph COMPUTE["Compute — Railway"]
        API["Hono API + Dashboard<br/>(Bun runtime)<br/>· /twilio/* webhooks<br/>· /slack/* webhooks<br/>· /dashboard/* (SSR HTML)<br/>· /login + auth-middleware<br/>· /oauth/google/*<br/>· /status (project status page)<br/>· /pwa (manifest, sw, icon)"]
        W1[inbound_worker]
        W2[pending-recovery_worker]
        W3[viewing_timeout_worker]
        W4[listing_status_worker]
        W5[followup_worker]
        W6[ai_health_worker]
        W7[daily_report_worker]
        W8[cost_alert_worker]
    end

    subgraph QUEUE["Queue Layer"]
        BMQ[BullMQ<br/>job orchestrator]
        REDIS[(Upstash Redis<br/>queue backend)]
    end

    subgraph STATE["Stateful Storage — Supabase"]
        PG[(Postgres<br/>19 tables, 7 RPCs)]
        PGV[(pgvector<br/>listing embeddings)]
        STOR[(Supabase Storage<br/>off_plan_brochures<br/>bucket — PDFs)]
        AUTH[Supabase Auth<br/>users + sessions]
    end

    subgraph AI["AI Providers"]
        CLAUDE[Anthropic API<br/>Claude Sonnet 4.6<br/>Claude Haiku 5.5]
        WHISP[OpenAI Whisper<br/>voice → text]
    end

    subgraph OBS["Observability"]
        SENTRY[Sentry<br/>errors]
        LOGFIRE[Logfire<br/>OTel traces]
        POSTHOG[PostHog<br/>product analytics]
    end

    TW -->|inbound webhook| API
    SLACK -->|action + slash webhooks| API
    GCAL -->|oauth callback| API

    API -->|enqueue job| BMQ
    BMQ <-->|streams + ZSETs| REDIS
    BMQ --> W1 & W2 & W3 & W4 & W5 & W6 & W7 & W8

    W1 -->|agent loop| CLAUDE
    W1 -->|transcribe voice| WHISP
    W1 -->|read/write state| PG
    W1 -->|semantic search| PGV
    W1 -->|freebusy + slots| GCAL
    W1 -->|send WhatsApp| TW
    W1 -->|notify agent| SLACK

    W2 & W4 -->|outbound msg| TW
    W3 -->|escalation alerts| SLACK
    W3 -->|outbound msg| TW
    W5 -->|outbound msg| TW
    W6 -->|recover or alert| CLAUDE
    W6 -->|alerts| SLACK
    W7 -->|daily summary| SLACK
    W7 -->|broker WhatsApp summary| TW
    W8 -->|cost spike alerts| SLACK

    W2 & W3 & W4 & W5 & W6 & W7 & W8 --> PG

    API -->|reads/writes| PG
    API -->|signs in users| AUTH
    API -->|upload PDFs| STOR
    API -->|brochure URL| STOR

    API & W1 & W2 & W3 & W4 & W5 & W6 & W7 & W8 -.-> SENTRY
    API & W1 & W2 & W3 & W4 & W5 & W6 & W7 & W8 -.-> LOGFIRE
    API & W1 -.-> POSTHOG
```

The same stack, summarised by layer:

| Layer | Tool(s) | Why it lives here |
|---|---|---|
| Channels | Twilio WhatsApp, Slack, Google Calendar | The three surfaces humans and agent calendars touch |
| Edge / API + Dashboard | Bun + Hono + TypeScript | One service hosts webhooks, dashboard SSR, login, status page, PWA shell |
| Queue | BullMQ + Upstash Redis | Reliable retries, delayed jobs, cron, idempotency |
| State | Postgres + pgvector + Drizzle + Supabase Storage + Supabase Auth | Single source of truth, ANN search co-located with structured data, PDFs in object storage, auth out-of-the-box |
| AI | Anthropic (Sonnet/Haiku) + OpenAI Whisper | Brain + classifiers + voice-to-text |
| Hosting | Railway (single service, auto-deploys on push to main) | One platform, one bill, one log surface |
| Observability | Sentry + Logfire + PostHog | Errors / traces / product metrics — separate concerns |

> **Note on the dashboard.** The original spec called for a separate Next.js app on Vercel. The build diverged — the dashboard is a server-rendered HTML route inside the Hono API (`apps/api/src/routes/dashboard.ts`), with full admin CRUD across listings, off-plan projects, agents, settings, members, activity log, and a per-agent home view. See `ARCHITECTURE.md` → "Spec divergences" §2 for the rationale (cleaner ops, zero build step, mobile-first SSR). Vercel and Next.js are **not** part of the current stack.

---

## 2. Tool-by-tool: role and functionality

### 2.1 Bun (runtime)
- **Role:** JavaScript/TypeScript runtime for both the api service and every BullMQ worker.
- **Functionality:** Drop-in replacement for Node with faster cold starts and native TypeScript execution. The whole monorepo runs `bun run`/`bun test` — no Node installed in the Railway image.
- **Why it's here:** Railway charges by instance-hour; faster boot = lower bill. Bun's native TypeScript execution removes the `tsc` build step from images.
- **Connected to:** Hono (api), BullMQ (workers), Drizzle (queries), Anthropic SDK, Twilio SDK, Slack SDK, googleapis SDK.

### 2.2 Hono (web framework)
- **Role:** HTTP server framework powering the single api service. Hosts webhooks, the dashboard SSR routes, OAuth callbacks, login, the status page, and the PWA shell.
- **Functionality:** Tiny (~12kB) router, first-class middleware, native types. The routes wired in `apps/api/src/index.ts`:
  - `POST /twilio/inbound` — inbound WhatsApp messages (signature-verified)
  - `POST /slack/action` — viewing confirm/reject + admin button webhooks
  - `POST /slack/commands` — slash commands
  - `GET /chat` + `POST /chat/:phone/send` — dev/test browser UI for the agent
  - `GET /demo` — 12 pre-built scenario triggers
  - `GET /dashboard/:slug/*` — full admin dashboard (auth-gated, role-aware)
  - `GET/POST /login`, `POST /logout` — Supabase Auth password grant
  - `GET /oauth/google/start`, `GET /oauth/google/callback` — Google Calendar consent flow
  - `GET /pwa/manifest.webmanifest`, `GET /pwa/icon.svg`, `GET /pwa/sw.js` — installable PWA assets
  - `GET /status` — public project-status dashboard (rendered from `routes/status.html`)
  - `GET /health` — DB ping for Railway healthchecks
- **Why it's here:** Lightweight, end-to-end typed, zero build step. Express/Nest would be overkill.
- **Connected to:** Twilio (incoming), Slack (incoming + outgoing), Google (oauth), BullMQ (enqueue), Postgres (read + write), Supabase Auth (signin/signout), Supabase Storage (PDF uploads).

### 2.3 TypeScript
- **Role:** Source language for every backend service and every route file.
- **Functionality:** Provides shared types for DB rows (via Drizzle), Anthropic tool schemas, BullMQ job payloads, webhook bodies, and Supabase Auth user shapes — caught at compile time.
- **Why it's here:** Tool calls into the agent loop are typed end-to-end, so a renamed listing column breaks the build, not production.

### 2.4 BullMQ (job queue)
- **Role:** Orchestrates every async unit of work: inbound message processing, follow-ups, viewing-timeout escalations, daily reports, listing-status reactions, cost-alert sweeps, the H4 outbound recovery cron, and AI outage auto-recovery.
- **Functionality:**
  - Delayed jobs (4s debounce window, follow-up schedules)
  - Repeatable jobs (cron-style for follow-ups, reports, listing watcher, ai-health, cost-alert)
  - Retries with exponential backoff (Anthropic transient failures)
  - Idempotency via `jobId` keyed on `conv-<id>` (per-conversation serialization)
  - Two-phase outbound (H4) — pending recovery via dedicated cron worker
- **Why it's here:** Battle-tested, fits the "stateless workers + Postgres truth" model — Redis only stores in-flight job state, not business state.
- **Connected to:** Hono api (producer), all 8 workers (consumers), Redis (storage).

### 2.5 Redis (Upstash)
- **Role:** BullMQ's storage backend. **Not** used as application state, cache, or session store.
- **Functionality:** Stores job records, ZSETs for delayed jobs, streams for active queues, idempotency keys.
- **Why Upstash:** Serverless Redis, pay-per-request — matches the spiky webhook load. No need to run a Redis cluster.
- **Why no caching here:** Postgres is fast enough at pilot scale, and a cache layer would create stale-data bugs in the agent loop. Redis is *only* for jobs.
- **Connected to:** BullMQ exclusively.

### 2.6 Postgres (Supabase)
- **Role:** The single source of truth. Every fact about a brokerage, agent, lead, conversation, message, listing, off-plan project, viewing, cost, audit event, and member role lives here.
- **Functionality:**
  - **19 tables** (see `ARCHITECTURE.md` → "The 19 tables")
  - Strong relational integrity (FKs to brokerages cascade)
  - **7 RPC functions** (see `0002_rpcs.sql`) — `get_matching_listings`, `compute_leak_rate`, `get_conversation_context` (H5), `find_round_robin_agent` (H3), `delete_lead_pii` (H5), `check_daily_anthropic_spend_cap` (H1), `check_per_conversation_hourly_cost` (H2)
  - `messages.twilio_sid` UNIQUE for idempotency
  - `messages.status` enum + partial index for the H4 pending-recovery pattern
  - JSONB columns for tool-call traces (`agent_action_json`), listing snapshots (`grounded_listing_ids`), audit metadata, conversation context summaries
- **Why Supabase:** Hosted Postgres + pgvector + Auth + Storage + Studio, all included. No infra to babysit.
- **Connected to:** Hono api (writes inbound, reads dashboard), every worker (reads/writes), pgvector extension (same DB), Supabase Auth (via FK `agents.user_id → auth.users.id`).

### 2.7 pgvector
- **Role:** Postgres extension for vector similarity search over listing embeddings.
- **Functionality:** `vector(1536)` column on `listings`, IVFFlat index with cosine ops. Powers the `search_listings_semantic` tool's fuzzy-search branch ("3-bed sea view in JBR under 5M"). At pilot 1 the agent's default is `get_matching_listings` (hard filter); pgvector is wired but used as the fuzzy fallback.
- **Why co-located with relational data:** The agent's matching tools return BOTH structured fields (price, bedrooms, status) AND the matched listing — one query, one transaction, no separate vector DB.
- **Connected to:** Postgres (same instance), OpenAI embeddings (writes), `search_listings_semantic` tool (reads).

### 2.8 Drizzle (ORM + migrations)
- **Role:** Schema definition, type generation, and migration runner.
- **Functionality:** TypeScript-first schema in `packages/db/`. Compiled SQL migrations checked into git. Query builder used by API + workers.
- **Why it's here:** Generates the row types consumed everywhere. Keeps "what the DB looks like" and "what TypeScript thinks the DB looks like" in lockstep.
- **Connected to:** Postgres (target), every backend service (consumer).

### 2.9 Supabase Auth
- **Role:** Phase 1 user authentication + session management. Powers the `/login` flow and the `dashboardAuth` middleware.
- **Functionality:**
  - Email + password sign-in (`signInWithPassword` from the Auth SDK)
  - HttpOnly cookie sessions, verified on every `/dashboard/*` request
  - Per-user mapping to brokerage + role via `brokerage_members` (admin / agent / observer)
  - `requireRole()` middleware uses the session-resolved role for per-route gates (23+ call sites in the dashboard route)
- **Why Supabase Auth:** Password hashing, email verification, password reset, magic links, MFA — all built-in and audited. Same vendor as the DB. No new infra.
- **Connected to:** Hono api (sign-in / sign-out endpoints, middleware), Postgres (`brokerage_members` table, `agents.user_id` FK).

### 2.10 Supabase Storage
- **Role:** Object storage for off-plan brochure PDFs.
- **Functionality:** Single bucket `off_plan_brochures` — public read, 16MB cap, `application/pdf` only. Provisioned via the Storage admin API. Brokers upload PDFs via the admin dashboard (`/dashboard/:slug/off-plan/new` with multipart form); the URL gets persisted to `off_plan_projects.brochure_url`. The bot's `send_brochures` tool fetches the public URL and forwards it as a Twilio media message.
- **Why Supabase Storage:** Co-located with the DB, public-read URLs out of the box, no extra credentials.
- **Connected to:** Hono api (uploads via admin dashboard), Twilio (consumer of public URLs).

### 2.11 Anthropic API (Claude Sonnet 4.6 + Haiku 5.5)
- **Role:** The brain (Sonnet) and the cheap classifier/post-check pool (Haiku).
- **Functionality:**
  - **Sonnet 4.6** — main agent loop, **21 tools** (11 action + 10 picker/interactive), vision (listing photos sent by leads), multi-language replies (en live; ar+hi placeholders awaiting translation).
  - **Haiku 5.5** (since the 2026-10-21 model experiment; was 4.5) — the inbound gate (`agent/gate.ts`: spam, scope, prompt injection and right-to-erasure in one forced-tool call), consent classifier, romanised-language detection (only when the lexicon flags Latin text), lead-summary analyser (`analyse-lead.ts` for the dashboard "Analyse conversation" button).
- **Performance wins applied:** `max_tokens` 512, parallel tool dispatch, `cache_control: ephemeral` prompt caching, 4s debounce window.
- **Cost guardrails:** Every Sonnet call is gated by H1 (daily brokerage cap) and H2 (per-conversation hourly cap), checked via Postgres RPCs *before* the request and recorded in `cost_tracking` *after*.
- **Connected to:** `inbound_worker` (primary caller), `analyse-lead.ts` (dashboard caller), `ai_health_worker` (recovery prober), Postgres (cost recording), pgvector (embeddings sink).

### 2.12 OpenAI Whisper API + embeddings
- **Role:** Voice-note transcription + listing embedding computation.
- **Functionality:**
  - **Whisper:** worker downloads the Twilio media URL (auth required), streams to Whisper, gets text, hands it to the agent loop as if the lead had typed it.
  - **`text-embedding-3-small`:** computes 1536-d vectors for listing descriptions, written to `listings.embedding`.
- **Why a separate provider for voice:** ~$0.006/min — cheaper than asking Sonnet to transcribe, and Sonnet's audio modality wasn't part of the locked stack.
- **Connected to:** `inbound_worker` (Whisper), `tools/compute-embeddings.ts` (embeddings fill).

### 2.13 Twilio (WhatsApp Business API)
- **Role:** The actual WhatsApp transport. Inbound webhooks, outbound sends, delivery status callbacks, media downloads, **media sends** (off-plan brochure PDFs).
- **Functionality:**
  - Inbound: signs every webhook (verified in Hono middleware).
  - Outbound text: `sendWhatsAppTwoPhase` — INSERT pending → call Twilio outside txn → UPDATE with `sid` + `status='sent'`. Recovery cron retries pending-older-than-60s rows. (H4 pattern.)
  - Outbound media: same two-phase pattern with `kind: "media"` — used for off-plan brochure PDFs.
  - Status callbacks: update `messages.status` (queued/sent/delivered/read/failed).
  - Media downloads: voice notes + lead-uploaded photos pulled by URL with auth.
- **Connected to:** Hono api (inbound + status), `inbound_worker` / `followup_worker` / `viewing_timeout_worker` / `listing_status_worker` / `daily_report_worker` / `pending-recovery_worker` (outbound).

### 2.14 Slack
- **Role:** The internal coordination channel. Four flows ride on Slack:
  1. **Agent viewing confirmation** — DM with confirm/reject/reschedule/reassign buttons (signed action webhook). Verified: signing secret + `payload.user.id == agents.slack_user_id`.
  2. **Broker alerts** — AI paused, cost cap hit, leak events, prompt-injection attempts, every pre-check and post-check escalation path.
  3. **PII deletion approval queue** — admins approve/reject right-to-erasure requests via DM in `#admin`.
  4. **Admin commands** — broker can flip `ai_paused` from a Slack slash command, post daily reports manually.
- **Functionality:** Per-brokerage workspace mapping (`brokerages.slack_workspace_id` + `slack_leads_channel_id` + `slack_admin_channel_id`). Signing-secret verification on every action + command webhook.
- **Connected to:** Hono api (action + command webhooks in), all 8 workers (DMs / channel posts out).

### 2.15 Google Calendar API (OAuth + freebusy)
- **Role:** Real free-slot computation for the `propose_viewing_slots` agent tool.
- **Functionality:**
  - One-time per-brokerage OAuth consent (`/oauth/google/start` → user authorizes → `/oauth/google/callback` exchanges code for refresh token → token stored on `brokerages.google_oauth_refresh_token`).
  - Per-viewing: the `propose_viewing_slots` tool hits the freebusy API for the brokerage's configured calendar ID, computes 3 free 60-min slots within business hours that don't overlap busy intervals, respects `brokerages.business_days` (skips Friday in Dubai).
  - Returns `{connected: false, reason}` if calendar isn't yet authorized — bot falls back to asking the lead directly.
- **Why OAuth over service account:** The GCP project's `iam.disableServiceAccountKeyCreation` policy blocked service account keys, so OAuth web flow was used instead — same path Google itself recommends for user-owned calendar resources.
- **Why plain-text refresh token storage (acknowledged debt):** OK for pilot 1; column-level encryption (Supabase Vault or libsodium) lands before multi-customer Pilot 2.
- **Connected to:** Hono api (`/oauth/google/*` routes), `inbound_worker` (via `propose_viewing_slots` tool handler in `google-calendar.ts`).

### 2.16 PWA service worker + manifest
- **Role:** Makes the dashboard installable as a native-feeling home-screen app on iOS + Android.
- **Functionality:**
  - `/pwa/manifest.webmanifest` — name, icons, brand theme color
  - `/pwa/icon.svg` — inline brand mark (forest green tile + white "A" + accent dot)
  - `/pwa/sw.js` — minimal pass-through service worker (required for Chrome's install criteria)
  - Apple touch icon meta tags injected into every dashboard page
  - Install button in the sidebar captures `beforeinstallprompt` for one-tap install on Chrome; on iOS Safari (no API), shows a 3-step "Add to Home Screen" modal
- **Why no offline support:** Agents need live data. Real PNG icons + offline cache deferred until brand graphics finalize.
- **Connected to:** Hono api (`/pwa/*` routes).

### 2.17 Railway (hosting)
- **Role:** Hosts the Hono api (with embedded dashboard, status page, OAuth, login, PWA, all dashboard CRUD) and 8 BullMQ workers. Auto-deploys on push to `main`.
- **Functionality:** One Railway project, separate services for api and workers (or co-located in pilot 1), shared env vars, Railpack builder with `bun run apps/api/src/index.ts` as the start command, `/health` healthcheck, deploy-on-push from GitHub `main`.
- **Public URL:** `https://autometa-whatsappos.up.railway.app` — serves the api, dashboard, status page, OAuth callbacks, and Twilio/Slack webhooks.
- **Why one platform:** Single bill, single dashboard, single log surface. The previously planned Vercel-hosted frontend (Next.js dashboard) has been replaced by the in-api Hono SSR dashboard — see the note at the end of §1.
- **Connected to:** Hosts everything inside the COMPUTE box in the diagram above.

### 2.18 Sentry
- **Role:** Error tracking.
- **Functionality:** Catches unhandled exceptions in the api and workers. Source-mapped stack traces. Release tags tied to git SHA.
- **Why separate from Logfire:** Sentry is best-of-breed for error grouping and alerting; OTel traces aren't.
- **Connected to:** Every backend service (init at boot).

### 2.19 Logfire (OpenTelemetry traces)
- **Role:** Distributed tracing.
- **Functionality:** Spans the path inbound webhook → enqueue → worker pickup → Anthropic call → tool invocations → Twilio send. Critical for debugging "why did the agent answer in 12 seconds instead of 2".
- **Why OTel:** Vendor-neutral. If we outgrow Logfire, the same instrumentation points another OTel collector.
- **Connected to:** Every backend service.

### 2.20 PostHog
- **Role:** Product analytics — "did the lead reply", "did the viewing get booked", "what's the consent acceptance rate by language".
- **Functionality:** Server-side events from workers (lifecycle), client-side events from the dashboard (broker behavior).
- **Connected to:** Hono api (server events from dashboard interactions), `inbound_worker` (lifecycle events).

---

## 3. Data flow: a single inbound message, end-to-end

This shows how the tools cooperate when one WhatsApp message arrives. It is the hot path the system spends 99% of its time in. The dashboard isn't on this path (it's a separate read surface for the broker), but every state change made here surfaces in the dashboard within ~seconds.

```mermaid
sequenceDiagram
    autonumber
    participant Lead as Lead (WhatsApp)
    participant TW as Twilio
    participant API as Hono API (Bun)
    participant PG as Postgres (Supabase)
    participant BMQ as BullMQ
    participant R as Redis (Upstash)
    participant W as inbound_worker
    participant WS as Whisper
    participant CL as Claude (Anthropic)
    participant PV as pgvector
    participant GC as Google Calendar
    participant ST as Supabase Storage
    participant SL as Slack
    participant OBS as Sentry / Logfire / PostHog

    Lead->>TW: Sends message / voice note / image
    TW->>API: POST /twilio/inbound (signed)
    API->>API: Verify signature
    API->>PG: INSERT message (status='received')
    API->>BMQ: enqueue('inbound', {messageId})
    BMQ->>R: persist job
    API-->>TW: 200 OK (fast ack)

    R-->>BMQ: deliver job (4s debounce)
    BMQ->>W: invoke handler
    W->>PG: load brokerage + lead + conv ctx via get_conversation_context RPC
    W->>PG: RPC check_daily_anthropic_spend_cap (H1)
    W->>PG: RPC check_per_conversation_hourly_cost (H2)
    alt Voice note
        W->>WS: transcribe(media_url)
        WS-->>W: text
    end
    W->>CL: messages.create (system + 21 tools)
    CL-->>W: tool_use: get_matching_listings | get_matching_off_plan | propose_viewing_slots | …

    alt Listing search
        W->>PG: get_matching_listings RPC
        PG-->>W: top-5 matches
    else Semantic listing search
        W->>PV: vector cosine search
        PV-->>W: matched listings
    else Off-plan match + brochures
        W->>PG: off_plan_projects query
        W->>ST: fetch brochure URLs
    else Free-slot proposal
        W->>GC: freebusy.query
        GC-->>W: free slots
    end

    W->>CL: tool_result → continue
    CL-->>W: final reply
    W->>PG: post-checks (anti-hallucination regex, audit-fields)
    W->>PG: INSERT outbound (status='pending')  %% H4 phase 1
    W->>TW: send (idempotency-key = message.id)  %% H4 phase 2
    TW-->>W: sid
    W->>PG: UPDATE status='sent', twilio_sid

    opt Viewing requested
        W->>SL: DM agent with confirm/reject/reschedule/reassign
    end
    opt Brochure sent
        W->>TW: media message with brochure URL
    end
    opt Escalation
        W->>SL: alert in escalations channel
    end

    W->>PG: cost_tracking insert
    W-->>OBS: spans, events, errors
```

Key things this picture makes concrete:

- **Postgres is hit before, during, and after every AI call** — it gates the call (H1+H2 cost caps), feeds it (context + tool results via RPCs), and records its outcome. There is no "cache layer" in front of it on purpose.
- **Redis only appears around BullMQ.** It never holds a piece of business state. If Redis is wiped, in-flight jobs are lost; nothing else.
- **Twilio is touched at least twice per outbound** — once to send, once via async status callback. The H4 two-phase pattern exists because INSERT pending and Twilio send cannot be in one transaction.
- **Google Calendar and Supabase Storage are *tool-time* integrations** — they only fire when the agent decides to call `propose_viewing_slots` or `send_brochures`. They are not on the critical path of every message.

---

## 4. Workers — all 8 of them

```mermaid
flowchart TB
    REDIS[(Upstash Redis<br/>BullMQ jobs)]

    subgraph WORKERS["Railway — 8 BullMQ workers"]
        IW[inbound_worker<br/>queue subscriber<br/>4s debounce]
        PR[pending-recovery_worker<br/>cron 60s · H4]
        VW[viewing_timeout_worker<br/>cron 60s]
        LW[listing_status_worker<br/>cron 60s]
        FW[followup_worker<br/>cron 60s]
        AH[ai_health_worker<br/>cron 60s]
        DW[daily_report_worker<br/>BullMQ cron 17:00 Asia/Dubai]
        CW[cost_alert_worker<br/>BullMQ cron 02:00 daily]
    end

    PG[(Postgres)]
    TW[Twilio]
    SL[Slack]
    CL[Anthropic]
    WS[Whisper]
    PV[(pgvector)]
    GC[Google Calendar]
    ST[(Supabase Storage)]

    REDIS --> IW & PR & VW & LW & FW & AH & DW & CW

    IW <--> PG
    IW --> CL
    IW --> WS
    IW <--> PV
    IW --> GC
    IW --> ST
    IW --> TW
    IW --> SL

    PR <--> PG
    PR --> TW

    VW <--> PG
    VW --> TW
    VW --> SL

    LW <--> PG
    LW --> TW

    FW <--> PG
    FW --> TW

    AH <--> PG
    AH --> CL
    AH --> SL

    DW <--> PG
    DW --> SL
    DW --> TW

    CW <--> PG
    CW --> SL
```

| Worker | Trigger | Job | External calls |
|---|---|---|---|
| `inbound_worker` | Queue (debounced 4s) | The agent loop — pre-checks, H1+H2, classification, tool-use, post-checks, outbound | Anthropic, Whisper, pgvector, Google Calendar, Supabase Storage, Twilio, Slack |
| `pending-recovery_worker` | Cron 60s | H4 recovery — retries `messages.status='pending'` older than 60s with same idempotency key | Twilio |
| `viewing_timeout_worker` | Cron 60s | Re-pings agents who haven't confirmed; escalates to broker; lead apology after extended silence (skips when AI is paused) | Twilio, Slack |
| `listing_status_worker` | Cron 60s | Detects `listings.status` flips (active → sold/reserved/off_market), notifies active conversations, cancels future viewings (skips paused) | Twilio |
| `followup_worker` | Cron 60s | Drains `follow_up_queue` and sends scheduled outbounds (24h / 48h re-engagements) (skips paused) | Twilio |
| `ai_health_worker` | Cron 60s | When `ai_paused='anthropic_outage'`, probes Haiku; auto-resumes when service is healthy | Anthropic, Slack |
| `daily_report_worker` | BullMQ cron `0 17 * * *` tz=Asia/Dubai | Aggregates today's metrics, posts to `slack_leads_channel_id`, attempts WhatsApp summary to broker phone | Slack, Twilio |
| `cost_alert_worker` | BullMQ cron `0 2 * * *` | Yesterday vs 7-day rolling avg anomaly check; flips `ai_paused` if needed | Slack |

---

## 5. Persistence: what is stored where, and why

```mermaid
flowchart LR
    subgraph BIZ["Business state — Postgres (19 tables)"]
        BR[brokerages]
        AG[agents]
        BM[brokerage_members<br/>Phase 1 auth]
        AA[agent_availability]
        MT[message_templates]
        LE[leads]
        CV[conversations]
        CL[conversation_listings]
        MS[messages]
        LS[listings]
        LSC[listing_status_changes]
        OP[off_plan_projects]
        VW[viewings]
        VC[viewing_confirmations]
        FQ[follow_up_queue]
        LEV[leak_events]
        DR[daily_reports]
        CT[cost_tracking]
        AL[audit_log]
    end

    subgraph SEM["Semantic — pgvector"]
        EMB["listings.embedding<br/>vector(1536)"]
    end

    subgraph FILES["Files — Supabase Storage"]
        BB["off_plan_brochures bucket<br/>PDFs (16MB cap)"]
    end

    subgraph AUTH["Identity — Supabase Auth"]
        USERS[auth.users]
    end

    subgraph TRANS["Transient — Redis"]
        JOBS[BullMQ jobs]
        DELAY[ZSET delayed]
        IDEM[idempotency keys]
    end

    subgraph OBS["Observability sinks"]
        S[Sentry]
        L[Logfire]
        P[PostHog]
    end

    USERS --> BM
    USERS -. agents.user_id .-> AG
    BR --> AG
    BR --> BM
    BR --> LE --> CV --> MS
    BR --> LS
    BR --> OP
    LS --> EMB
    OP -. brochure_url .-> BB
    CV --> VW
    CV --> FQ
    CV --> CT
    CV --> AL

    JOBS -. references .-> MS
    DELAY -. schedules .-> CV
    IDEM -. dedupes .-> MS
```

The shape of this picture is the architectural decision in `product-design.md` + `ARCHITECTURE.md`:

- **All business state lives in Postgres** (19 tables).
- **Semantic state** (listing embeddings) lives in pgvector, inside the same Postgres instance — co-located, transactional, no sync drift.
- **File state** (off-plan brochure PDFs) lives in Supabase Storage, addressed via public URLs persisted on `off_plan_projects.brochure_url`.
- **Identity state** lives in Supabase Auth, joined back to brokerages via the `brokerage_members` table and to agents via the optional `agents.user_id` FK.
- **Transient/in-flight state** lives in Redis. Workers can be killed at any moment; truth survives.

> RLS is **not yet enabled** on any table. Multi-tenancy is enforced at the app layer via `brokerage_members` lookups in `dashboardAuth`. RLS lands as the last Pilot 2 prerequisite — see `STATUS.md` "Pilot 2 BLOCKER".

---

## 6. Observability: three sinks, three concerns

The product-design doc deliberately uses three observability tools instead of one. Each answers a different question:

```mermaid
flowchart LR
    APP[Hono API + Dashboard + 8 workers]

    APP -->|exceptions| SE[Sentry]
    APP -->|OTel spans| LF[Logfire]
    APP -->|product events| PH[PostHog]

    SE --> Q1["Did something break?"]
    LF --> Q2["Where did the latency go?"]
    PH --> Q3["Are leads converting?"]
```

- **Sentry** answers "did something break" — exception, stack trace, user impact, release.
- **Logfire** answers "where did the latency go" — spans across webhook → queue → worker → Claude → Twilio.
- **PostHog** answers "is the product working" — consent acceptance, viewing-confirm rate, follow-up-to-reply ratio, dashboard usage.

These do not overlap. Replacing any one with the other two is a bad trade.

---

## 7. Failure-mode map: when X breaks, what happens

Tying the tools to the documented guardrails:

| Tool down | Detected by | System response |
|---|---|---|
| Anthropic | retry x3, then `handleAnthropicOutage` | Static template fallback to lead, `ai_paused=true`, Slack DM to broker. `ai_health_worker` probes every 60s and auto-resumes when service is healthy. (G8) |
| Twilio outbound | H4 send fails after Postgres `pending` insert | `pending-recovery_worker` retries every 60s with same idempotency key (no double-send) |
| Twilio inbound webhook | n/a — Twilio retries; we dedupe on `twilio_sid` UNIQUE | Idempotent insert, second webhook is a no-op |
| Redis / Upstash | BullMQ enqueue fails in API | API returns 500, Twilio retries the webhook (idempotent path) |
| Postgres / Supabase | Worker query fails | Job fails, BullMQ retries with backoff; persistent failure pages on Sentry |
| Whisper | Worker catches | Skip transcription, pass `[voice note]` placeholder to agent, ask lead to type |
| Google Calendar | `propose_viewing_slots` returns `{connected: false, reason}` | Agent falls back to asking the lead for a time directly |
| Supabase Storage | `send_brochures` returns `{reason: "brochure_url_missing"}` for the affected project | Agent acknowledges politely, continues with remaining brochures or escalates |
| Supabase Auth | `dashboardAuth` middleware can't resolve a session | 303 redirect to `/login?next=<original-path>` |
| Slack | Worker catches | Falls back to WhatsApp DM to agent (per `agents.notification_channel='both'`) |
| Sentry / Logfire / PostHog | n/a | Best-effort; never block the request path |

---

## 8. Why these tools and not the alternatives

A short rationale, lifted and condensed from `product-design.md` §"Why this architecture" and `ARCHITECTURE.md` §"Spec divergences":

- **Bun + Hono over Node + Express:** faster cold starts, smaller image, lower Railway bill. Hono's middleware story is enough.
- **Hono SSR dashboard over Next.js + Vercel:** a single read-only operator surface didn't justify a separate framework, a separate hosting platform, or a build step. Server-rendered HTML inside the api, with mobile-first inline CSS and zero client JS, ships the same outcome with one route file. If pilot 2 needs interactive dashboard features, extract into Next.js then.
- **Supabase Auth over rolling our own:** password hashing, email verification, password reset, magic links, MFA — all built-in. Same vendor as the DB.
- **Supabase Storage over S3:** co-located with DB, public-read URLs out of the box, no separate credential management. Off-plan brochures fit perfectly.
- **BullMQ over Temporal / Inngest:** workflow tools own the loop. We want the engineering team to own the agent loop fully — testable with Vitest, debuggable with breakpoints.
- **Postgres + pgvector over Pinecone / Weaviate:** one query returns structured listing data *and* semantic match in the same transaction. No sync drift.
- **Redis only as BullMQ backend, never as state:** no Redis-as-state means stateless workers and zero "which one is right" bugs between Redis and Postgres.
- **Drizzle over Prisma:** lighter, no separate engine binary, plays better with Bun.
- **Google Calendar OAuth over service account:** GCP project policy `iam.disableServiceAccountKeyCreation` blocked service account keys; OAuth is what Google itself recommends for user-owned calendar resources.
- **Railway over AWS / GCP / Vercel-for-everything:** at pilot scale the platform value (deploy-on-push, single bill, integrated logs, healthchecks) beats raw cloud flexibility. Single domain for the api, dashboard, status page, OAuth callbacks, and webhooks.
- **Three observability tools over one "all in one":** errors, traces, and product analytics are genuinely different jobs.

---

## 9. Cross-reference

- Live architecture: [`ARCHITECTURE.md`](./ARCHITECTURE.md) — authoritative for current state of the build.
- Original architecture spec: [`product-design.md`](./product-design.md) — see "Spec divergences" in `ARCHITECTURE.md` for where the build diverges from the spec (in particular: dashboard SSR-in-api, after-hours stamp owner, `get_matching_listings` hard filter, Slack PII button check).
- Visual mindmap of the broader system: [`system-mindmap.md`](./system-mindmap.md).
- Pitch-level diagrams: [`pitch-diagrams.md`](./pitch-diagrams.md).
- Engineering review and open risks: [`eng-review-report.md`](./eng-review-report.md).
- Current project status board (what's done, what's broker-fit gaps, what's next): [`STATUS.md`](./STATUS.md) and the live web dashboard at [`/status`](https://autometa-whatsappos.up.railway.app/status).
