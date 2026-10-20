# Project Status — WhatsApp OS

> **What this is.** A single visual board showing what's done, what's left, and what's blocking the next milestone. Updated by hand as things change.
>
> **What this is not.** A schedule. There are no dates here — work moves dynamically based on Dubai agent feedback.
>
> **Sources of truth this distills:** [`CLAUDE.md`](CLAUDE.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), [`system-mindmap.md`](system-mindmap.md), [`product-design.md`](product-design.md).

---

## At a glance

```
✅ Build (Pilot 1 features)          ████████████████████  100%
✅ Demo-ready                         ████████████████████  100%
🔴 Broker-fit (first paying broker)   ░░░░░░░░░░░░░░░░░░░░    0%  ← top priority
🟡 Founder action queue (Sai owns)    ██░░░░░░░░░░░░░░░░░░   ~10%
⚪ Multi-tenant (post-5-clients)       ░░░░░░░░░░░░░░░░░░░░    0%  ← deferred per #7
⚪ Pilot 3+ (future verticals)         ░░░░░░░░░░░░░░░░░░░░    0%
```

**Live URL:** [`https://autometa-whatsappos.up.railway.app`](https://autometa-whatsappos.up.railway.app)
**Status dashboard:** [`/status`](https://autometa-whatsappos.up.railway.app/status)

```mermaid
flowchart LR
    P1[✅ Pilot 1 Build] --> DEP[✅ Railway<br/>deployed]
    DEP --> FIT[🔴 Broker-fit gaps<br/>portal email-bridge Day 3+ blocked on Sai]
    FIT --> P1CUST[🟡 First paying broker]
    P1CUST --> P2[Clients #2–#5<br/>deploy-per-client]
    P2 --> MT[⚪ Multi-tenant + RLS<br/>deferred until profitable]
    MT --> P3[⚪ Pilot 3+<br/>new verticals]

    classDef done fill:#dcfce7,stroke:#15803d,color:#14532d,font-weight:bold;
    classDef blocker fill:#fde2e2,stroke:#b91c1c,color:#7f1d1d,font-weight:bold;
    classDef wip fill:#fef3c7,stroke:#b45309,color:#78350f;
    classDef future fill:#e0f2fe,stroke:#0369a1,color:#0c4a6e;

    class P1,DEP done;
    class FIT blocker;
    class P1CUST,P2 wip;
    class MT,P3 future;
```

---

## ✅ Completed

20/20 acceptance tests pass. Pilot 1 is feature-complete.

### Auth & deployment
- [x] **Supabase Auth** — email + password, HttpOnly cookie sessions
- [x] **`brokerage_members` table** — maps `auth.users.id` → `brokerage_id` + role (admin / agent / observer)
- [x] **`agents.user_id` FK** — nullable; links existing agents to login accounts
- [x] **Cookie-based sessions** — `dashboardAuth` middleware gates `/dashboard/*`
- [x] **Login page** at `/login` — server-rendered email + password form
- [x] **Members admin** at `/dashboard/members` — admin-only invite + role management
- [x] **Per-agent home view** at `/dashboard/me` — scoped view for the logged-in agent
- [x] **`requireRole()` middleware** — per-route role gates; used in 23+ call sites across the api
- [x] **Railway deployment** — live at [autometa-whatsappos.up.railway.app](https://autometa-whatsappos.up.railway.app), GitHub auto-deploy on push to `main`

### Client onboarding playbook
- [x] **`CLIENT_ONBOARDING.md`** — Step-by-step deploy-a-new-client playbook. 4 phases: Phase 0 (broker-side intake checklist), Phase 1 (Autometa-side provisioning — Railway clone, Supabase project, Twilio number/templates, Postmark, calendar OAuth, brokerage row + agents + listings CSV import, portal email-bridge wiring, end-to-end test on real phone, hand-off), Phase 2 (pilot 1 watch), troubleshooting matrix for 8 common symptoms. Per locked decision #7, each client = one fresh deploy through ~5 clients then re-evaluate.

### SHOULD-tier polish (broker churn risk reducers)
- [x] **Per-listing RERA Trakheesi permit** — `listings.trakheesi_permit` column + edit form field + CSV import column + system prompt rule (3 langs) to include the permit number when describing a specific listing. Graceful degradation when permit is null.
- [x] **Viewing reconfirmation crons** — `viewings.reminder_24h_sent_at` + `_2h_sent_at` + `leads.no_show_count` columns; new `viewing-reconfirmation.ts` cron firing every 5 min; 2 new Twilio Content templates (`viewing_reminder_24h`, `viewing_reminder_2h`); 2 partial indexes for cheap SELECT; idempotent (timestamp set after successful send).
- [x] **Investor vs end-user qualification branch** — `leads.intent` column (invest / live_in / flip / unspecified); new `ask_intent` 3-button picker (buy-ready flow only); `mark_qualified` extended to optionally accept `intent`; system prompts (3 langs) extended with branching guidance per intent (investors: yield %, payback years; end-users: commute, schools, lifestyle; flippers: launch resale, distressed sales).
- [x] **Mortgage advisor handoff** — 3 nullable `brokerages.mortgage_partner_*` columns; new `escalate_to_mortgage_advisor` tool with no_mortgage_partner fallback; `audit_log.event_type` widened with `mortgage_handoff`; settings UI section; system prompts (3 langs) instructed to prefer this tool over generic escalate when financing='mortgage' or 'both'.

### EOI capture (off-plan flow extension)
- [x] **`expressions_of_interest` table** — migration 0007, full schema (status enum, lifecycle timestamps, captured fields, agent-collected booleans), 3 indexes for admin list / lead detail / project reporting
- [x] **2 new tools**: `ask_eoi_interest` (3-button quick-reply picker via `eoi_interest_picker` Twilio Content template) + `capture_eoi` (DB-write; pre-fills full_name + phone + budget_max from leads; verifies project belongs to brokerage)
- [x] **System prompt extension** — off-plan flow Steps 7, 7a, 7b, 7c in EN + AR + HI. Defines the 3-branch outcome (eoi_yes → 4 questions → capture → escalate / eoi_more → re-prompt / eoi_no → escalate without EOI)
- [x] **`off_plan_eoi` escalation reason** added to escalate_to_human enum
- [x] **Admin EOI dashboard** — `/dashboard/<slug>/eois` with status filter tabs (badge counts), inline edit popover (status + emirates_id_collected + passport_collected + notes), `submitted_at` set on first flip to status='submitted'
- [x] **CSV export** — includes brokerage's RERA permit + all fields, ready to hand to developer's launch team. Status filter applies to export.
- [x] **Sidebar "EOIs" link** added to admin nav under Off-plan
- [x] **9 unit tests** for `capture_eoi` (input validation gates + DB integration with mocked db); all green
- [x] **ARCHITECTURE.md `§ EOI capture`** with flow diagram + schema + hard punts + tools + dashboard + files

### Multi-language — EN · AR · HI
- [x] **`system-ar.md`** — Modern Standard Arabic system prompt, structurally identical to EN (240 lines, all sections, all tools, all `{{variables}}` preserved). Auto-translated by Claude; HTML header notes native Dubai validator review required before pilot 1 production.
- [x] **`system-hi.md`** — Clean Hindi (Devanagari) system prompt, same structure. Same translation status caveat in header.
- [x] **`SYSTEM_PROMPTS` registry** in `packages/prompts/src/index.ts` now imports the 3 files properly (no more EN fallback for AR/HI).
- [x] **13 message templates × 3 languages = 39 rows** seeded by `tools/seed-demo.ts` for the demo brokerage. AR + HI variants for: welcome_consent_gate, welcome_consent_gate_short, opt_out_ack, human_handoff_ack, viewing_proposed, viewing_confirmed, viewing_cancelled_by_lead, viewing_cancelled_by_agent, listing_status_changed, ai_outage_fallback, after_hours_stamp, followup_24h, followup_48h.
- [x] **ARCHITECTURE.md `§ Multi-language`** with routing flow + translation status + hard rules + native-validator checklist.

### Listing CSV import (broker onboarding unblocker)
- [x] **Pure-TS RFC 4180 CSV parser** — handles quoted fields, escaped quotes, BOM, CRLF/LF
- [x] **Validation + agent resolution + dedup** — required-field checks, agent_email/phone → agent_id mapping, skip-with-warning on existing matches
- [x] **3 routes in dashboard** — `GET /listings/import` (form), `POST /listings/import` (parse + dry-run + optional commit), `GET /listings/import-template.csv` (sample download)
- [x] **"Import CSV" button** added to listings page header
- [x] **Sample CSV template** with all headers documented + 5 example rows
- [x] **Dry-run preview** showing valid rows (green), warnings (yellow), errors (red) before commit
- [x] **17 unit tests** covering parser + record mapping; all green

### Slack → WhatsApp transition (locked design decision #8)
- [x] **`brokerages.notification_channel` enum** (slack | whatsapp | both | none) + migration sets existing brokerages to 'slack' for back-compat; new brokerages default to 'whatsapp'
- [x] **`notifications.ts` abstraction** — 5 functions (`notifyAgentViewingRequest`, `notifyLeadEscalation`, `notifyPiiDeletionRequest`, `notifyOperationalAlert`, `notifyAgentViewingCancelled`) routing per brokerage's channel
- [x] **All 11 Slack call sites refactored** through the abstraction (tool-handlers.ts, pre-checks.ts, run.ts, viewing-timeout.ts, cost-alert.ts, daily-report.ts)
- [x] **4 Twilio Content templates defined** in `tools/setup-twilio-content.ts` (`agent_viewing_confirm`, `lead_escalation_alert`, `pii_deletion_approval`, `broker_admin_alert`) — *runtime activation pending Sai running setup script + Meta approval (~24-48h per template) + writing returned SIDs into Railway env*
- [x] **Agent-side inbound routing** — `twilio-inbound.ts` detects agent vs lead via phone match → routes to `agent-actions.ts` instead of lead agent loop. Mirrors `slack-action.ts` DB writes.
- [x] **Button-tap correlation** — `viewing_confirmations.provider_message_id` stores Twilio SID at send time; agent's `OriginalRepliedMessageSid` resolves to the right viewing
- [x] **REASSIGN free-text fallback** (3-button Meta cap workaround) — agent texts "REASSIGN" to reassign their only pending viewing
- [x] **`sendOperatorTemplate` helper** — direct Twilio calls for operator notifications (no two-phase H4 pattern; operators aren't leads)
- [x] **Settings UI** — `notification_channel` dropdown at `/dashboard/<slug>/settings`. Slack and Both options removed 2026-05-20 per decision #8; legacy rows on `slack`/`both` show a disabled deprecation banner until the broker flips to WhatsApp.
- [x] **30 unit tests** (notifications routing 14 + agent-actions 16); all green
- [x] **ARCHITECTURE.md `§ Notification routing`** with full migration plan + correlation mechanism docs

### Off-plan flow (broker-requested priority)
- [x] **`off_plan_projects` table** — project name, developer, area, starting price, bedrooms, expected completion, payment plan, brochure URL+filename, status enum
- [x] **Supabase Storage bucket** for brochure PDFs (public read, 16MB cap, PDFs only)
- [x] **Tools** — `ask_transaction_type` (buy / rent / off-plan picker), `ask_budget_range` (6 ranges), `get_matching_off_plan`, `send_brochures` (up to 3 PDFs in one call)
- [x] **System prompt** — 7-step off-plan flow with explicit "don't ask bedrooms / timeline / financing" guardrails
- [x] **Admin dashboard CRUD** at `/dashboard/<slug>/off-plan` — list with filter tabs, search, create, edit, delete, brochure PDF upload (all admin-gated)
- [x] **WhatsApp media send** — wired through `sendWhatsAppTwoPhase`; lead receives brochures as proper PDF attachments
- [x] **`/chat` UI** renders outbound brochure PDFs inline
- [x] **Escalation** — bot calls `escalate_to_human({ reason: 'off_plan_inquiry' })` after sending brochures
- [x] **Seed data** — 7 realistic Dubai off-plan projects in `tools/seed-demo.ts` across budget tiers (MAG 22, Binghatti Hills, Sobha One, Creek Waters, Beach Mansion, Damac Bay 2, Como Residences)

### Admin & ops
- [x] **Activity log admin page** at `/dashboard/<slug>/activity` — admin-only, filter tabs for 12 event types, most-recent 200 audit entries with actor + target + expandable metadata
- [x] **Project Explainer page** at `/status/project-explainer` — visual diagram of the whole system (lead phone → Twilio → API → Redis → worker → Anthropic/Whisper → Supabase → outbound) with hover tooltips on every element, plus an 8-stage walkthrough with a Non-technical/Technical toggle. Linked from a CTA button on `/status`. Pure HTML/SVG/CSS, no JS frameworks. Shipped 2026-05-20.

### Build stages
- [x] Stage 1 — bootstrap (monorepo, Hono, Bun, Drizzle, BullMQ)
- [x] Stage 2 — schema + seed data
- [x] Stage 3 — agent loop happy path
- [x] Stage 4 — Twilio inbound webhook + worker wiring
- [x] Stage 5 — tools, pre-checks, post-checks, escalation
- [x] Stage A — test hardening
- [x] Stage B — real-WhatsApp testing on phone

### Features shipped
- [x] **Operator dashboard** — sidebar layout, brand palette, edit forms, settings page, dev mode trace, "Analyse conversation" magic button, search, filters, AI-pause toggle, modals, toasts
- [x] **Google Calendar OAuth** — web client, real freebusy lookup, Friday-aware slot proposals via `propose_viewing_slots` tool
- [x] **PWA installable** — iOS + Android, manifest + service worker + install button
- [x] **Multi-language ready** — language detector (Haiku), language-routed system prompts *(EN live; AR/HI awaiting translation copy — see below)*
- [x] **Consent gate** — option 1/2 paths, substantive-bypass + disclosure, STOP terminal
- [x] **Lead qualification** — `mark_qualified` tool with budget + timeline gates
- [x] **Viewing booking flow** — `propose_viewing_slots` → `request_viewing` → Slack DM with Confirm/Reject/Reschedule/Reassign → lead notification
- [x] **Escalation paths** — HUMAN keyword, negotiation, prompt-injection, post-check, all with Slack alerts
- [x] **Voice notes** — Whisper transcription path
- [x] **Image inputs** — Sonnet vision path
- [x] **Multi-message debouncing** — 4-second window
- [x] **Anti-hallucination guards** — regex post-check (layer 1) blocking prices/sqft/building names not in grounded listings
- [x] **AI outage handling** — static template fallback + broker alert + auto-recovery cron
- [x] **Full pause** — when AI paused, lead-facing crons (listing-status, viewing-timeout, follow-up) also pause
- [x] **8 background workers** — pending-recovery, viewing-timeout, listing-status, follow-up, ai-health, daily-report, cost-alert, inbound
- [x] **Right-to-erasure flow** — `delete_lead_pii` RPC + admin Slack approval queue
- [x] **Audit log** — sensitive ops trail (PII deletion, ai_paused flips, cap hits)

### Eng-review HIGH fixes (all live in code)
- [x] **H1** — Daily Anthropic spend cap field + check before every Anthropic call
- [x] **H2** — Per-conversation hourly cost cap + check before agent loop
- [x] **H3** — `request_viewing` skips inactive agents in fallback chain
- [x] **H4** — Two-phase outbound send pattern (`sendWhatsAppTwoPhase`) + recovery cron
- [x] **H5** — Anonymized message handling in `get_conversation_context` RPC

### Security audit pass (2026-05-16)
- [x] **OAuth refresh token encrypted at rest** — `packages/shared/src/crypto.ts` (AES-256-GCM, `v1:` versioned ciphertext, fresh IV + GCM auth tag). Wired into `/oauth/google/callback` write path and `lib/google-calendar.ts` read path with `decryptSecretAllowLegacy` graceful fallback. New env var `OAUTH_ENCRYPTION_KEY` (required in prod). `tools/encrypt-oauth-tokens.ts` migrates existing plaintext rows. 9 unit tests.
- [x] **`/chat/*` is production-closed** — 404 middleware reads `CHAT_DEV_MODE === "1"` once at boot. Production deployments leave the flag unset, so `https://.../chat/<phone>` returns 404 (was an unauthenticated impersonation vector that ran the real agent loop on real DB records). Local dev opts in by exporting `CHAT_DEV_MODE=1`.
- [x] **H1+H2 caps now cover Whisper + Sonnet vision** — `normalizeInbound` checks both caps before each paid call (skips with escalation when exceeded) and records `cost_tracking` rows after each successful call. The `whisper_*` columns are finally written to (they existed in the schema but were never populated); vision Sonnet tokens flow through `recordAnthropicCost` like every other Anthropic call. Closes the "20 photos drain real money invisibly" leak. New `recordWhisperCost` helper in `lib/cost.ts`; `describeImage` now returns token usage so the caller can record cost. Lower-severity siblings flagged but NOT fixed this pass: Haiku classifier costs, analyse-lead, compute-embeddings, ai-health pinger — all <$0.01/day per brokerage.
- [x] **Cross-brokerage tenancy guard** — surfaced by `/cso` audit. Pre-fix: 56 of 57 `/dashboard/:slug/*` handlers trusted the URL slug without verifying it matched `c.var.user.brokerageSlug`. Mitigated today by deploy-per-client (locked decision #7) but would have become CRITICAL the moment two brokerages shared a Supabase project. New `tenancyGuard()` middleware in `apps/api/src/lib/auth-middleware.ts` parses the slug from URL path and 303-redirects to the user's own dashboard on mismatch. Wired once after `dashboardAuth` in `apps/api/src/index.ts`. 7 unit tests cover GET, POST, encoded slugs, no-enumeration-leak, fail-closed.
- [x] **GitHub Actions pinned to SHAs + Dependabot wired** — `.github/workflows/ci.yml` now pins both `actions/checkout@<sha> # v4.3.1` and `oven-sh/setup-bun@<sha> # v2.2.0`. Closes the supply-chain risk where a compromised org could retag a floating major version (`@v2`) to point at malicious code that then ran in CI with `GITHUB_TOKEN` (tj-actions/changed-files precedent, March 2025). New `.github/dependabot.yml` opens reviewable bump PRs weekly so SHAs don't freeze.

### Performance wins
- [x] Debounce 8s → 4s
- [x] `max_tokens` 1024 → 512
- [x] Parallel tool dispatch
- [x] Anthropic prompt caching (`cache_control: ephemeral`)
- [x] Combined: ~6–8s faster per turn

### Data
- [x] 10 agents seeded
- [x] 23 listings across 14 Dubai areas
- [x] **19 tables** in schema (Drizzle + Supabase Postgres) — including `brokerage_members`, `audit_log`, `off_plan_projects`
- [x] **7 RPC functions** live
- [x] **21 agent tools** live (11 action tools + 10 picker / interactive tools)

---

## 🎯 Broker-fit gaps — must-ship for first paying customer

> **Where this came from:** Strategic evaluation 2026-05-14, drawing on web research into Dubai broker workflows + pain points + competitor feature sets ([SmartLeads](https://www.smartleads.expert/blog/best-crm-dubai-real-estate-2026), [Ruby CRM](https://www.rubycrm.ai/), [Pixxi](https://pixxicrm.com/), [PropHero](https://prophero.net/), [godubai.estate](https://www.godubai.estate/broker-hub/navigating-the-2026-geopolitical-shift-the-dubai-real-estate-survival-guide-for-brokers/)). Pilot 1 is feature-complete but currently slots in only as a *response engine* — not where Dubai broker leads actually originate. Closing these gaps takes the product from "interesting feature" to "I need this."

### 🔴 MUST — deal-breaker objections in any broker sales conversation

- [ ] **Portal lead ingestion via email-bridge — Bayut + Property Finder + Dubizzle + future portals** — Dubai broker leads originate on Bayut / PF / Dubizzle, not on WhatsApp. Phase 1: every portal email gets auto-forwarded by the broker to `leads-<slug>@in.autometa-ai.com` → our system parses it (per-portal parsers + Haiku universal fallback) → creates lead + conversation → fires WA auto-response within 30s. One pipe for all portals. Phase 2 (post-Dubai trip): pursue direct portal API partnerships with Bayut + PF for "official integration" credibility. Without portal ingestion, pricing power capped at ~AED 200-400/agent/month vs ~AED 800-1500 with portal integration. **Effort: 1–2 weeks. Biggest adoption blocker.**
- [ ] **Listing bulk edit** — Multi-select rows in the listings grid → bulk action ("set all to off_market", "reassign to agent X"). Day-2 ops smoothness. CSV import (the bigger half of this gap) is now ✅ — see Completed.

### 🟡 SHOULD — broker will sign without these but will churn within 1–2 quarters

All four SHOULD gaps shipped 2026-05-15 — see Completed below for the per-feature checklist.

### ⚪ NICE-TO-HAVE — build after first 1–2 paying customers, informed by usage

- [ ] **Lead-source dedup + attribution dashboard** — leads contact 3-5 brokerages in parallel. Detect duplicate phones across sources. Show owner-broker which source converts at what rate. **Effort: 1 day.**
- [ ] **Post-viewing follow-up flow** — distinct from silent-lead follow-up. "How did the viewing go? Want to offer / see similar / close file?" 24h after viewing. **Effort: 0.5 days.**
- [ ] **Per-agent performance dashboard** — sales-director view: per-agent leads → qualified → viewings → closures. Currently only per-agent home view exists. **Effort: 1–2 days.**

---

## 🟡 Founder action queue (Sai owns; not code)

Everything below is what flips today's shipped code from "merged + deployed" to "actually flowing real broker traffic." None of it is engineering work — it's accounts, approvals, env vars, and partner intros. Grouped by what it unlocks.

### Unlocks the Slack → WhatsApp transition + EOI + intent picker + viewing reminders (9 templates)

- [ ] **Run `bun run tools/setup-twilio-content.ts`** — creates 9 new Twilio Content templates (4 operator-side + 1 EOI + 1 intent + 2 viewing reminders + 1 Trakheesi context) and submits them to Meta for approval. ~5 min.
- [ ] **Wait for Meta approval** — 24-48h per template, parallel queue. No action while waiting.
- [ ] **Write 9 returned SIDs into Railway env vars** — `TWILIO_CONTENT_SID_AGENT_VIEWING_CONFIRM`, `TWILIO_CONTENT_SID_LEAD_ESCALATION_ALERT`, `TWILIO_CONTENT_SID_PII_DELETION_APPROVAL`, `TWILIO_CONTENT_SID_BROKER_ADMIN_ALERT`, `TWILIO_CONTENT_SID_EOI_INTEREST`, `TWILIO_CONTENT_SID_INTENT_PICKER`, `TWILIO_CONTENT_SID_VIEWING_REMINDER_24H`, `TWILIO_CONTENT_SID_VIEWING_REMINDER_2H`. ~5 min.
- [ ] **Flip `notification_channel='whatsapp'`** on `dubai-sky-realty` in `/dashboard/<slug>/settings`, then test the viewing-confirm flow on your phone end-to-end. ~10 min.

### Unlocks portal email-bridge (last MUST gap — Day 3+ parsers are blocked on this)

- [ ] **Sign up Postmark account** at postmarkapp.com → create Server "WhatsApp OS Inbound" → generate `POSTMARK_INBOUND_WEBHOOK_USER` + `POSTMARK_INBOUND_WEBHOOK_PASS`, write them into Railway env. ~10 min.
- [ ] **DNS MX record on `in.autometa-ai.com`** → `inbound.postmarkapp.com` priority 10. ~5 min in Cloudflare/whoever hosts the DNS.
- [ ] **3 sample emails per portal** — ask any Dubai broker to forward you 3 real Bayut + 3 PF + 3 Dubizzle lead emails from their inbox; paste raw email source into a doc. Unblocks the per-portal parser build. ~15 min.

### Production-grade multilingual copy

- [ ] **AR + HI native validator review** — system prompts + 39 templates auto-translated by Claude (✅ shipped); requires Dubai-Arabic + Dubai-Hindi-speaking natives to refine the language-specific "banned phrases" lists + tone register. Async — find a validator at any time before first AR/HI broker goes live.

### Mortgage handoff revenue stream

- [ ] **Configure mortgage partner** on each brokerage's `/dashboard/<slug>/settings` — fill `mortgage_partner_name` + `mortgage_partner_phone` + (optional) `mortgage_partner_intro`. Without this, the bot's `escalate_to_mortgage_advisor` tool returns `no_mortgage_partner` and falls back to a regular escalation, losing the referral fee. ~5 min per brokerage.

### Smaller pre-production cleanup

- [ ] **Real template copy** — 13 placeholder strings in `message_templates` still say `[PLACEHOLDER ...]` (welcome already done; opt-out ack, after-hours, follow-ups, listing-sold templates still placeholder). Sai writes real wording → SQL `UPDATE` per row.
- [ ] **Upstash Redis eviction** — switch from `optimistic-volatile` to `noeviction` (BullMQ warns on every connect). Toggle in Upstash console. ~30s.
- [ ] **Twilio production WhatsApp** access application — sandbox 50/day cap is the current bottleneck. Takes 3-5 days for Twilio review. Application form on Twilio Console.
- [ ] **Synthetic broker conversation row** — daily-report WhatsApp summary to `broker_phone` fails because there's no synthetic broker conversation. Auto-create on first send; small follow-up.

---

## ⚪ DEFERRED — Multi-tenant + RLS

Per **locked design decision #7** (revised 2026-05-15): each client gets their own Railway deploy + their own Supabase project + their own Twilio account through ~5 paying clients, then re-evaluate. Multi-tenancy + Postgres RLS are explicitly deferred until the product is profitable AND ≥5 paying clients can amortize the multi-tenant build cost.

- ~~**Postgres RLS turned ON**~~ — Not blocking. Cross-client isolation is at the Supabase-project boundary, not the row boundary. Revisit when client #5 is paying.

---

## ⚪ Pilot 2 roadmap (after first paying customer)

Non-blocking but on deck. From [ARCHITECTURE.md → Pilot 2 roadmap](ARCHITECTURE.md).

- [x] **Audit log admin page** — shipped at `/dashboard/<slug>/activity` (admin-only). Filter tabs for all 12 event types (PII deletion lifecycle, AI pause/resume, cap hits, member changes, setting edits), most-recent 200 events with actor + target + expandable metadata.
- [ ] **Mobile app (Expo wrapper)** — webview of `/dashboard/me` + native push notifications for escalations and viewing requests. ~1–2 weeks after auth lands.
- [ ] **Real template copy refresh** as we learn from pilot 1 leads
- [x] **Column-level encryption** for `google_oauth_refresh_token` — AES-256-GCM via `OAUTH_ENCRYPTION_KEY` env var. Tokens written by `/oauth/google/callback` as `v1:<base64>` ciphertext; read path in `lib/google-calendar.ts` uses `decryptSecretAllowLegacy` (graceful migration for pre-encryption rows). Migrate existing rows with `bun run tools/encrypt-oauth-tokens.ts`. Shipped 2026-05-16.
- [ ] **Anti-hallucination layer 2** (Haiku-based grounding check) — currently deferred
- [ ] **Conversation context summary** — every 10 messages, Haiku summarizes early history into `conversations.context_summary` so the agent keeps memory of 50+ message conversations
- [ ] **Listing embedding refresh trigger** — Postgres trigger on `listings.updated_at` change → recompute embedding

---

## ⚪ Pilot 3+ (deferred verticals + features)

Acknowledged, not implemented.

- [ ] **Bayut URL parsing** — lead pastes a Bayut listing URL, bot pulls details
- [ ] **Tagalog / Russian / Urdu** — additional language support
- [ ] **WhatsApp groups** — currently bot only handles 1:1 chats
- [ ] **Voice calls** — Vapi/Retell integration
- [ ] **Brokerage vacation slash command** — pause AI for a date range via Slack
- [ ] **Cal.com integration** — per-agent calendar booking (currently using Google Calendar OAuth)
- [ ] **Bayut webhook** — direct lead ingestion (instead of manual forwarding)
- [ ] **PF / dubizzle direct integrations**
- [ ] **CRM read** — Bitrix24 / Master Key / MyCRM
- [ ] **Stripe / Paymob** — payment integration
- [ ] **Listing CSV import tooling**
- [ ] **New verticals** — clinics, schools, car dealerships, F&B, logistics (same WhatsApp-OS primitives)

---

## How to update this file

When something ships, flip its `[ ]` to `[x]` and move it under the appropriate completed section. When something new comes up (especially from Dubai agent feedback), add it to the right TODO section.

Don't add dates. If a thing is blocked, mark it `🔴` and explain what's blocking in one line.

Don't make it long. If this file gets above ~250 lines, something is wrong — split into a separate doc.
