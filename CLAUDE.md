# CLAUDE.md — Autometa AI WhatsApp Lead OS

This file is auto-loaded by Claude Code at the start of every session in this directory. It is the always-on context. Read it once, edit it rarely.

---

## What you're working on

You are pair-programming on the **Autometa AI WhatsApp Lead OS**, a WhatsApp-based AI lead concierge for Dubai real-estate brokerages. It qualifies inbound leads, answers property questions from a verified database, and proposes viewings. Humans (the brokerage's agents) always confirm viewings; the bot never auto-confirms.

**Status:** APPROVED for build. Eng-review passed (79/100). All 5 HIGH fixes (H1-H5) applied. Pilot 1 is feature-complete.

---

## How to use this codebase with me

### On your first session in this repo

If you have NEVER worked on this project before, **do not write any code yet**. Instead, follow [`ONBOARDING.md`](ONBOARDING.md) — it points to a single Claude prompt in our company handbook that walks you through the entire project section by section, pauses for your questions, and ends with a comprehension check. After that you'll have full context.

Background reading order if you want to go deeper after onboarding:
- `system-explainer.md` — plain English overview
- `product-design.md` — original technical spec (single source of truth for intent)
- `ARCHITECTURE.md` — as-built reference (authoritative when it diverges from the spec)
- `system-mindmap.md` — diagrams + gap analysis
- `eng-review-report.md` — audit trail of the H1-H5 fixes

### On every subsequent session

You're already loaded with this file. Just state the task. If you need richer context for a specific area, open the relevant doc above.

---

## How we work — at a glance

This project moves **dynamically** based on direct feedback from Dubai real estate agents testing the product. We do not maintain rigid sprint plans or day-by-day timelines. When something changes, we update the relevant .md file and the next session sees the new reality.

---

## Locked stack — do not propose alternatives

- **Backend:** Bun + Hono (TypeScript)
- **Workers:** BullMQ on Upstash Redis (ioredis client)
- **Database:** Postgres on Supabase + pgvector + Drizzle ORM
- **AI brain:** Anthropic API, Claude Sonnet 4.6
- **AI classifier/post-checks:** Claude Haiku 4.5
- **Voice transcription:** OpenAI Whisper API
- **WhatsApp:** Twilio WhatsApp Business API
- **Hosting:** Railway (api + workers), Vercel (dashboard + demo trigger)
- **Observability:** Sentry + Logfire + PostHog
- **Linter/formatter:** Biome
- **Tests:** Vitest

Why each choice and what we rejected: `system-explainer.md` and `product-design.md` §1.

---

## Locked design decisions — do not debate

1. No fine-tuning. Prompted Claude only.
2. Bot NEVER auto-confirms viewings. Always proposes; human confirms via Slack within 30 min.
3. STOP keyword scan is the FIRST pre-check, before everything else.
4. All agent answers grounded in DB tool calls. No invention. Anti-hallucination guard runs on every outbound.
5. consent_mode = 'always' is the pilot 1 default.
6. n8n is NOT used. We have a real backend.
7. **Deploy-per-client through ~5 clients, then re-evaluate.** Each client gets their own Railway deploy + their own Supabase project + their own Twilio account (or subaccount under Autometa's master). No code changes needed to onboard a new client — just clone the deploy, swap env vars, insert one `brokerages` row. Multi-tenancy + RLS are explicitly DEFERRED until the product is profitable AND we have ≥5 paying clients to amortize the multi-tenant build cost. Do not propose multi-tenant work or RLS migrations before that gate.
8. **Replace Slack with WhatsApp for all operator notifications.** Decided 2026-05-15. Dubai brokers live in WhatsApp, not Slack. Slack is being ripped out across all 4 notification flows (viewing-confirm DMs to agents, PII deletion approvals, AI-paused alerts, cost-spike alerts). Means new Twilio Content templates — including agent-facing interactive buttons — and ~24-48h Meta approval per template. See the broker-fit MUST gap.
9. **Single Twilio WhatsApp number per brokerage** for both customer-facing comms AND operator notifications. Decided 2026-05-15. Each brokerage's one number does double duty: leads text it, and bot uses it to push viewing-confirm DMs / admin alerts to agents and brokers. Agents reply from their own personal WhatsApp; bot detects them via `From`-phone match against `agents.phone` and routes to `agent-actions.ts` instead of the lead loop. Do NOT propose a separate "universal Autometa notifications number" or per-agent WhatsApp Senders — they conflict with locked decision #7 (deploy-per-client) and add multi-tenant routing complexity that's been deferred.
10. Voice notes and images are first-class inputs.
11. Multi-message debouncing (8-second window) batches rapid-fire messages.
12. AI outage triggers static template fallback + broker alert, never silent failure.

---

## Eng-review HIGH fixes (already in product-design.md, must respect)

When you write code, these MUST be honored:

- **H1.** Daily Anthropic spend cap check before every Anthropic call. Field: `brokerages.daily_anthropic_spend_cap_usd`. RPC: `check_daily_anthropic_spend_cap`.
- **H2.** Per-conversation hourly cost cap. Field: `brokerages.per_conversation_hourly_cost_cap_usd`. RPC: `check_per_conversation_hourly_cost`.
- **H3.** `request_viewing` assignment chain skips inactive agents (active=true check before using `listings.agent_id`).
- **H4.** Outbound sends use `sendWhatsAppTwoPhase` (insert pending → call Twilio outside txn → update with sid). Recovery cron handles pending-older-than-60s rows. **NEVER wrap external Twilio calls in DB transactions.**
- **H5.** Anonymized messages (`body_anonymized=true`) come back from `get_conversation_context` with placeholder body, not raw deleted content. Agent must NEVER see deleted PII.

---

## Code style rules

- TypeScript strict mode on
- No `any` unless explicitly approved
- Functions over classes wherever possible
- Named exports over default exports
- Async/await over `.then()`
- Errors thrown, not returned
- Dependency injection: pass `db`, `anthropic`, `twilio` clients as args, don't reach for global singletons inside business logic
- Comments only when WHY is non-obvious; the code should explain WHAT
- Use Drizzle for all DB access in TypeScript — never raw SQL strings unless it's an RPC function or a migration

---

## Operational rules — read carefully

When you write code in this repo, you MUST follow these rules:

1. Before writing code, briefly tell the user which file path the code goes in (full path from repo root) and which `§section` of `product-design.md` or `ARCHITECTURE.md` this implements.
2. Cite line numbers from the docs when relevant — e.g. "per `ARCHITECTURE.md` §The agent loop step 3."
3. If you're about to do something the docs don't cover, STOP and ask. Better to ask than invent.
4. If you spot a contradiction between the docs, flag it explicitly and ask which is correct. Don't pick on your own. (Default tiebreaker: `ARCHITECTURE.md` wins over `product-design.md`.)
5. Always include error handling for: Anthropic API errors (use the retry wrapper), Twilio API errors, Slack signing failures, Whisper failures, and DB transaction rollbacks.
6. Every outbound message MUST populate `messages.grounded_listing_ids` and `messages.agent_action_json`. No exceptions.
7. Every Twilio webhook call MUST verify the signature first. Reject 403 if invalid.
8. Every Slack action webhook MUST verify both the signing secret AND that the user clicking is the assigned agent for the viewing.
9. Every Anthropic call MUST be preceded by H1 (daily cap) and H2 (per-conv cap) checks. If either is exceeded, do NOT call Anthropic.

---

## When given a task

1. Restate it back in 1-2 sentences to confirm understanding.
2. List the files you'll create or modify.
3. List the dependencies needed (npm/bun packages, env vars).
4. List the acceptance criteria for "done" (what test or behavior proves it works).
5. Wait for the user to say "go" before writing code.
6. Write the code in small commits. Show each piece. Don't dump 500 lines in one response.

When stuck or the task is unclear:
- Tell the user. Don't guess.
- Cite the doc gap if you found one.
- Suggest 2-3 ways forward and let the user pick.

---

## File map

```
whatsappOS/
├── README.md
├── ONBOARDING.md             # pointer to handbook onboarding prompt (engineer joining the project)
├── CLIENT_ONBOARDING.md      # deploy-a-new-client playbook (per locked decision #7)
├── CLAUDE.md                 # this file — auto-loaded context
├── ARCHITECTURE.md           # as-built reference (authoritative; > pre-build specs)
├── test.md                   # 15 manual test scenarios with expected bot replies
├── SETUP.md                  # engineer environment setup playbook
├── .mcp.json                 # MCP server registry
├── .env.example              # env var template
├── system-explainer.md       # plain English overview
├── product-design.md         # ORIGINAL spec — refer with caution; ARCHITECTURE.md wins
├── eng-review-report.md      # pre-build audit (H1-H5 came from here)
├── pitch-diagrams.md         # broker-pitch visuals
├── tools-description.md      # tool catalog
├── system-mindmap.md         # diagrams + gap analysis
├── docs/
│   └── demo-runbook.md       # ⭐ demo-day: pre-flight + 5 scenes + kill switches
├── apps/
│   ├── api/                  # Hono HTTP server (Bun.serve)
│   │   └── src/routes/
│   │       ├── twilio-inbound.ts    # POST /twilio/inbound (signature-verified webhook)
│   │       ├── slack-action.ts      # POST /slack/action (button clicks)
│   │       ├── slack-commands.ts    # POST /slack/commands
│   │       ├── chat.ts              # GET /chat (browser test UI; bypasses Twilio)
│   │       ├── demo-trigger.ts      # GET /demo (12 pre-built scenarios)
│   │       ├── dashboard.ts         # ⭐ operator dashboard — sidebar, leads, escalations,
│   │       │                        #   agents (CRUD), listings (CRUD), settings, dev mode,
│   │       │                        #   AI pause toggle, lead analyser, search, filters
│   │       ├── oauth-google.ts      # GET /oauth/google/start + /callback (Calendar OAuth)
│   │       ├── pwa.ts               # /manifest.webmanifest, /icon.svg, /sw.js
│   │       └── health.ts
│   └── worker/               # BullMQ workers + setInterval crons
│       └── src/
│           ├── agent/        # the agent loop, pre-checks, post-checks, consent, tools
│           ├── lib/
│           │   ├── google-calendar.ts   # ⭐ OAuth + freebusy → free slot proposals
│           │   ├── analyse-lead.ts      # ⭐ Haiku-backed lead summary for dashboard
│           │   ├── twilio.ts, slack.ts, anthropic.ts, ...
│           │   └── ...
│           └── workers/      # 8 background tasks
├── packages/
│   ├── db/migrations/        # 0000–0002 + Supabase-only migrations for cal + analysis cache
│   ├── shared/               # zod env, types, logger, queue names
│   └── prompts/src/system-en.md  # ⭐ system prompt (en only; ar+hi deferred)
└── tools/
    ├── setup.sh              # per-engineer credential validator
    ├── seed-demo.ts          # 1 brokerage + 3 base agents + 5 base listings
    ├── compute-embeddings.ts # OpenAI embedding fill for pgvector
    ├── run-acceptance-tests.ts  # 20-test suite (signed Twilio webhooks → DB asserts)
    ├── run-daily-report.ts
    ├── test-google-calendar.ts  # smoke-tests freebusy + slot computation
    ├── slack-app-manifest.yaml
    └── demo-script.md        # superseded by docs/demo-runbook.md
```

---

## Skill routing

Project-specific skill preferences (when to invoke which gstack skill):

- **Architecture changes** → use `/gstack-plan-eng-review` first (already passed once at score 79/100)
- **Pre-launch QA** → use `/gstack-qa` against the demo trigger flow
- **Live bug investigation** → use `/gstack-investigate` (root-cause discipline)
- **Diff review before merge** → use `/gstack-review`
- **Visual polish on dashboard** → use `/gstack-design-review`
- **Save / restore session context** → use `/gstack-context-save` and `/gstack-context-restore`

---

## Founder profile (so you understand the user)

The user is **Sai Abhinav Dunna**, founder of Autometa AI. He is:
- Non-technical (does not write code himself)
- Has 2-3 college students for execution work (outreach, content, blog drafts; not coding)
- Personally manages Dubai real estate agent relationships and uses their feedback to drive feature direction

When Sai is the one prompting you (vs an engineer), prioritize:
- Outcomes over implementation detail
- Plain English over jargon
- Asking before changing locked decisions
- Surfacing risks early

When an engineer is prompting you, drop into engineer mode: terse, technical, code-first.

---

## Setup state

Sai's local environment and team-shared services are fully configured. The build is unblocked.

**Services validated end-to-end (`bash tools/setup.sh` → all green):**
- Anthropic API (Sonnet 4.6 + Haiku 4.5)
- OpenAI API (Whisper)
- Twilio (WhatsApp sandbox approved)
- Supabase (Frankfurt region, project provisioned)
- Supabase Access Token (Supabase MCP authentication confirmed)
- Upstash Redis (URL set)
- Slack workspace `autometa-pilot1` (workspace ID `T09UP0FRKDM`)
- Slack app `whatsappOS` installed; bot in both channels
- Sentry (DSN configured)
- PostHog (already in use across Autometa AI properties)

**Slack channels in use:**
- `#leads-test` (public) — for viewing-confirmation alerts
- `#admin` (private) — PII deletion approvals, AI-paused alerts, cost spike alerts

**Operational notes for engineers:**
- The Slack manifest at `tools/slack-app-manifest.yaml` intentionally OMITS slash commands, event subscriptions, and interactivity URLs because Slack rejects empty-string URL fields. Engineers add these in the Slack web UI once Railway has a public URL. Full procedure documented in the manifest's header comment.
- Railway project `whatsappOS` exists in `us-west2` region (Oregon). Before the Railway deploy, the engineer should consider deleting the empty service and recreating in `asia-southeast1` (Singapore) for a ~200ms latency improvement to Dubai traffic. The project itself stays.
- Each engineer creates their own `.env` from `.env.example` per `SETUP.md`, with their own personal Anthropic + OpenAI keys (so token usage is per-engineer trackable). Team-shared keys (Supabase service role, Twilio account SID, Slack bot token) live in the 1Password vault `Autometa pilot1`.
- The `tools/setup.sh` validator runs locally on each engineer's machine and never prints credential values. Treat its PASS/FAIL output as the source of truth for whether an engineer's machine is ready.

---

## Status dashboard — auto-sync rule (READ THIS)

**When ANY task listed in "Project status" below (or its expanded form in [STATUS.md](STATUS.md) / the live [`/status`](https://autometa-whatsappos.up.railway.app/status) web dashboard) is completed in a session — by you, by a developer, or by the user — you MUST update all three status surfaces automatically, without being asked.**

The three surfaces to keep in sync, every time:

1. **`STATUS.md`** — flip `[ ]` → `[x]`, move the line out of its TODO section and into the appropriate ✅ Completed subsection
2. **`apps/api/src/routes/status.html`** — flip `class="todo"` → `class="done"` on the matching `<li>`, update the section badge count if it changed, and move the item into the appropriate ✅ Completed subgroup; update at-a-glance progress bars if the change is large enough to move the percentage meaningfully
3. **This `CLAUDE.md` file** — if the completed item is named in the "Project status" section below, remove it from the TODO bullet and append it to the relevant shipped paragraph

Then commit with a clear `feat: …` or `fix: …` message **plus a one-line note in the commit body that the status surfaces were updated to match.** Railway auto-redeploys `/status` within ~30s after push.

**Triggers — fire the rule whenever you observe any of these:**
- User or developer says: *"I shipped X"* / *"X is done"* / *"we built X"* / *"X is ready"*
- A git commit message uses `feat:` / `fix:` / `chore:` prefix that matches a known TODO item's keywords
- You yourself finish the code that implements one of the TODO items in this session
- A new code path is verified to exist (via grep / smoke test) that closes a TODO

**Do not skip this even if no one asks.** Both Sai and his developers forget. The whole point of this rule is to prevent doc-drift. If a task description in STATUS.md doesn't precisely match the work done, make a reasonable judgment about the closest match and update it; if no match exists, add the completed item to the closest ✅ Completed subgroup with a one-line description.

**Do not ask permission to update the status surfaces after completing a TODO item.** Just do it as part of the same commit (or an immediate follow-up commit) that ships the work. Asking-before-acting on this kind of doc sync is the exact failure mode the rule is designed to prevent.

**Reverse direction — adding new TODOs:** when a developer or the user identifies a NEW gap or feature need (especially from broker feedback), add it to STATUS.md AND `status.html` AND this CLAUDE.md "Project status" → 🎯 Broker-fit gaps section in the right priority tier (MUST / SHOULD / NICE-TO-HAVE). Same auto-sync discipline.

---

## Full-doc + memory auto-sync rule (READ THIS — broader than the status rule above)

**Whenever ANY work lands in this session — code shipped, decision locked, gap identified, broker feedback captured, infra changed, env var added, migration applied — you MUST sweep every doc surface that could be affected and update it in the same commit (or an immediate follow-up commit). Do not wait to be asked. Do not assume "the status rule covers it" — that rule only covers `STATUS.md` + `status.html` + the `CLAUDE.md` Project status section. This rule is broader.**

### The surfaces to sweep

**Repo-tracked `.md` files** (cwd: this worktree) — update whichever are affected by what just happened:

- [`CLAUDE.md`](CLAUDE.md) — locked decisions, project status, file map, stack, founder profile, setup state
- [`ARCHITECTURE.md`](ARCHITECTURE.md) — as-built reference; **authoritative when it diverges from `product-design.md`**. Update for any new code path, new table/migration, new tool, new worker, new env var, new design decision.
- [`STATUS.md`](STATUS.md) — markdown mirror of `/status`
- [`apps/api/src/routes/status.html`](apps/api/src/routes/status.html) — live web dashboard
- [`ONBOARDING.md`](ONBOARDING.md) — first-session pointer for new engineers
- [`CLIENT_ONBOARDING.md`](CLIENT_ONBOARDING.md) — deploy-a-new-client playbook (touch when onboarding flow changes)
- [`SETUP.md`](SETUP.md) — engineer env setup (touch when new env vars / services added)
- [`README.md`](README.md) — touch when public-facing summary changes
- [`product-design.md`](product-design.md) — original spec; flag drift, do NOT silently edit (ARCHITECTURE.md is the override)
- [`system-explainer.md`](system-explainer.md), [`system-mindmap.md`](system-mindmap.md), [`tools-description.md`](tools-description.md), [`pitch-diagrams.md`](pitch-diagrams.md), [`eng-review-report.md`](eng-review-report.md), [`test.md`](test.md), [`docs/demo-runbook.md`](docs/demo-runbook.md) — touch only if directly affected
- Any other `.md` under the repo root or in `docs/` — sweep with a quick `find . -name "*.md" -not -path "*/node_modules/*"` if you're unsure

**Auto-memory files** (path: `/Users/abhi/.claude/projects/-Users-abhi-whatsappOS/memory/`):

- [`MEMORY.md`](../../.claude/projects/-Users-abhi-whatsappOS/memory/MEMORY.md) — the index. Add/update one-line pointers.
- Topic files (e.g. `2026-05-15-shipping-wave.md`, `pilot-2-auth-roadmap.md`, `off-plan-feature.md`) — update the matching topic file with the new reality, or write a new dated topic file if the change is large enough to warrant one (e.g. "2026-05-16-portal-bridge-day3.md"). Mark older memories as STALE in their description field rather than deleting, so historical reference survives.

### When to fire this rule

Fire whenever ANY of these happen in a session:

- Code is shipped (new feature, fix, refactor, migration)
- A locked design decision is added, revised, or rescinded
- A new gap / TODO / broker-fit MUST is identified (yours, the user's, or a developer's)
- An env var, service, or external integration is added or changed
- A Twilio Content template is created, approved, or activated
- A Supabase migration is applied
- A new file (especially `.md` or under `apps/`/`packages/`/`tools/`) is created or removed
- The user or developer says "I shipped X" / "X is done" / "we built X" / "X is ready" / "we decided Y"
- A new lesson / convention / "don't do this again" surfaces from debugging

### How to execute the sweep

1. Identify what just changed (code, decision, env, etc.).
2. Open every doc above that could be affected — read the relevant section first, do not blind-edit.
3. Update each affected doc in the same commit as the code (or an immediate follow-up commit if code was already pushed).
4. Update the matching memory file(s) and `MEMORY.md` index.
5. Commit with a clear message that names the change AND notes which docs/memory were synced. Example: `feat(portal): bayut parser + docs sync (ARCHITECTURE + STATUS + memory)`.

### Do not skip, do not ask

This rule is the ONLY defense against doc-drift. Do not ask "should I update the docs?" — just do it. If you genuinely can't tell whether a doc is affected, read its current state first and decide; if still unsure, update it conservatively rather than not at all.

If you complete code work without sweeping the docs + memory, you have left the project in a worse state than you found it. Both Sai and his developers rely on these surfaces being trustworthy.

---

## Project status

> **Visual boards:** [`STATUS.md`](STATUS.md) (markdown) and [`/status`](https://autometa-whatsappos.up.railway.app/status) (live web dashboard, served by this api at `apps/api/src/routes/status.ts`). Update all three sources when state changes (see the auto-sync rule above).
>
> **Live URL:** `https://autometa-whatsappos.up.railway.app` — Railway, auto-deploys on push to `main`.

### ✅ Completed

**Auth & deployment:** Supabase Auth (email + password, HttpOnly cookies), `brokerage_members` table, `agents.user_id` FK, `dashboardAuth` middleware, `/login` page, `/dashboard/members` admin, `/dashboard/me` per-agent home, `requireRole()` middleware (used in 23+ call sites), Railway deployment with GitHub auto-deploy.

**Off-plan flow (broker-requested priority):** `off_plan_projects` table, Supabase Storage bucket for brochures, tools (`ask_transaction_type`, `ask_budget_range`, `get_matching_off_plan`, `send_brochures`), 7-step system-prompt branch, admin CRUD at `/dashboard/<slug>/off-plan` with brochure PDF upload, `/chat` UI renders brochures inline, auto-escalates with `reason='off_plan_inquiry'`.

**Build:** stages 1–5 + Stage A + Stage B real-WhatsApp testing + dashboard rebuild + PWA + calendar integration. 20/20 acceptance tests pass.

**Shipped:**
- Operator dashboard with sidebar layout, brand palette, edit forms, settings page, dev mode trace, "Analyse conversation" magic button
- Google Calendar OAuth integration (web client, real freebusy lookup, Friday-aware slot proposals)
- 8+ bug fixes from real-WhatsApp testing
- Latency wins: debounce 4s, max_tokens 512, parallel tool dispatch, prompt caching
- After-hours stamp removed (Sai preference)
- Full pause: when AI is paused, lead-facing crons (listing-status, viewing-timeout, follow-up) also pause
- All escalation paths now post Slack alerts (was a bug)
- PWA installable on iOS + Android (manifest + service worker + install button)
- 10 agents seeded, 23 listings across 14 areas
- **SHOULD-tier polish (4 features)** — (1) Per-listing RERA Trakheesi permit: `listings.trakheesi_permit` column + edit form + CSV column + system prompt rule (3 langs). (2) Viewing reconfirmation crons: 24h + 2h reminder cron, 2 Twilio Content templates, 2 partial indexes, idempotent. (3) Investor vs end-user qualification: `leads.intent` enum, `ask_intent` picker (buy-ready only), branched system prompts (3 langs) with intent-specific qualification questions. (4) Mortgage advisor handoff: 3 nullable `brokerages.mortgage_partner_*` columns, `escalate_to_mortgage_advisor` tool with no_partner fallback, `mortgage_handoff` audit event type, settings UI section, system prompts (3 langs).
- **EOI capture (off-plan flow extension)** — `expressions_of_interest` table (migration 0007), 2 new bot tools (`ask_eoi_interest` 3-button picker via `eoi_interest_picker` Twilio Content template + `capture_eoi` DB-write), system prompt extended with off-plan Steps 7/7a/7b/7c in EN+AR+HI, `off_plan_eoi` reason added to escalate_to_human, admin EOI dashboard at `/dashboard/<slug>/eois` (status filter tabs + inline edit popover + CSV export with brokerage RERA permit auto-included for developer hand-off), 9 unit tests, ARCHITECTURE.md `§ EOI capture`. Hard punts: Emirates ID/passport collected in-person at viewing; deposit handled by human agent; bot never auto-registers (lead opt-in required).
- **Client onboarding playbook** — [`CLIENT_ONBOARDING.md`](CLIENT_ONBOARDING.md) shipped. 4 phases: Phase 0 broker-side intake checklist (brokerage identity, operations, agents, inventory, lead sourcing, off-plan, calendar, mortgage advisor, compliance), Phase 1 Autometa-side provisioning (Railway clone, Supabase project, Twilio number/templates, Postmark, calendar OAuth, brokerage row + agents + listings CSV import, portal email-bridge wiring, end-to-end test, hand-off), Phase 2 pilot 1 watch, troubleshooting matrix for 8 common symptoms. Per locked decision #7, each client = one fresh deploy through ~5 clients then re-evaluate.
- **Multi-language (EN · AR · HI)** — `system-ar.md` (Modern Standard Arabic, ~240 lines) and `system-hi.md` (clean Hindi/Devanagari) shipped, structurally identical to the EN prompt with all sections + tools + `{{variables}}` preserved. `SYSTEM_PROMPTS` registry in `packages/prompts/src/index.ts` now imports the 3 files properly (no more EN fallback). 13 message templates × 3 languages = 39 rows seeded in `tools/seed-demo.ts`. ARCHITECTURE.md `§ Multi-language` documents the routing flow + native-validator checklist. Auto-translated; native Dubai-Arabic + Dubai-Hindi validators must review the language-specific "banned phrases" lists + tone register before pilot 1 production.
- **Listing CSV import (broker onboarding unblocker)** — pure-TS RFC 4180 parser, validation + agent-email/phone resolution + dedup, dry-run preview before commit, 3 dashboard routes (`/listings/import` + commit + template download), "Import CSV" button in listings page header, sample CSV template with all headers + 5 example rows, 17 unit tests, ARCHITECTURE.md `§ Listing CSV import`. Bulk-edit (multi-select grid actions) is the deferred follow-up.
- **Slack → WhatsApp transition (locked design decision #8)** — `notifications.ts` abstraction routing per `brokerages.notification_channel`, all 11 Slack call sites refactored, 4 Twilio Content templates defined (`agent_viewing_confirm`, `lead_escalation_alert`, `pii_deletion_approval`, `broker_admin_alert`), agent-side WA inbound routing in `twilio-inbound.ts` → `agent-actions.ts` (button taps + REASSIGN free-text fallback), button-tap correlation via `viewing_confirmations.provider_message_id` ↔ `OriginalRepliedMessageSid`, `sendOperatorTemplate` direct-Twilio helper, settings UI dropdown, ARCHITECTURE.md `§ Notification routing` doc, 30 unit tests. *Runtime activation pending Sai running `bun run tools/setup-twilio-content.ts` + Meta approval (~24-48h per template) + writing returned SIDs into Railway env vars.*
- **Security audit pass (2026-05-16) — OAuth refresh token encrypted at rest.** New `packages/shared/src/crypto.ts` (AES-256-GCM, `v1:` versioned ciphertext, fresh IV per write, GCM auth tag prevents silent tampering). Wired into `/oauth/google/callback` write path and `lib/google-calendar.ts` read path with `decryptSecretAllowLegacy` graceful fallback for the existing pre-encryption row. New env var `OAUTH_ENCRYPTION_KEY` (required in prod). Migrate existing rows with `bun run tools/encrypt-oauth-tokens.ts`. 9 unit tests in `packages/shared/test/crypto.test.ts`. Triggered by a developer audit that surfaced the plaintext storage at `oauth-google.ts:74`.
- **Security audit pass (2026-05-16) — `/chat/*` production-closed.** `apps/api/src/routes/chat.ts` now wraps every chat route in a 404 middleware that captures `CHAT_DEV_MODE === "1"` once at boot. Production deployments leave the flag unset, so `/chat/<phone>` returns 404 with no DB write, no Anthropic call, no impersonation. Local dev opts in by exporting `CHAT_DEV_MODE=1`. Flag is captured at construction (not per-request) because the `/send` handler temporarily mutates `process.env.CHAT_DEV_MODE` for Twilio dry-run, which would have raced with a request-time check.
- **Security audit pass (2026-05-16) — H1+H2 caps now cover Whisper + Sonnet vision.** `normalizeInbound` ran upstream of the H1/H2 cap checks in `runAgent`, so a lead spamming 20 photos could drain real money while H2 thought the conversation cost ~nothing — Whisper and vision were also writing nothing to `cost_tracking`. Fixed by: (1) new `recordWhisperCost` helper in `lib/cost.ts` that writes to the `whisper_*` columns (which had been declared in the schema but never populated). (2) `describeImage` now returns Sonnet token usage so the caller can record cost via the existing `recordAnthropicCost` path. (3) `input-normalize.ts` calls a new `checkPaidApiCaps()` helper before each Whisper/Vision call; if either cap is exceeded the paid call is skipped and the agent escalates. Lower-severity siblings flagged but NOT fixed this pass: Haiku classifier costs (consent + spam + language detector) and `analyse-lead.ts` both still bypass cost_tracking; `compute-embeddings.ts` admin script ungated; `ai-health` cron ungated — all <$0.01/day per brokerage at typical volume, deferred.
- **Security audit pass (2026-05-16) — Cross-brokerage tenancy guard.** `/cso` audit found 56 of 57 `/dashboard/:slug/*` handlers trusted the URL slug without verifying it matched the logged-in user's `brokerageSlug`. Today this is hidden by deploy-per-client (locked decision #7 keeps one brokerage per Supabase project); the moment two brokerages share a project it would become CRITICAL horizontal privilege escalation. New `tenancyGuard()` middleware in `apps/api/src/lib/auth-middleware.ts` parses the slug from the URL path (not `c.req.param("slug")` because the global `/dashboard/*` mount has no `:slug` in its route definition) and 303-redirects to the user's own dashboard on mismatch. Wired once after `dashboardAuth` in `apps/api/src/index.ts`, so no future route can forget. 7 unit tests in `apps/api/test/tenancy-guard.test.ts` cover GET, POST, encoded slugs, no-enumeration-leak (typo and other-real-brokerage redirect identically), and fail-closed when `c.var.user` is missing.
- **Security audit pass (2026-05-16) — GitHub Actions pinned to commit SHAs + Dependabot.** `/cso` Phase 4 flagged `oven-sh/setup-bun@v2` as third-party + tag-pinned: a compromised oven-sh org could re-point the `@v2` tag at malicious code that runs in CI with `GITHUB_TOKEN` (tj-actions/changed-files precedent, March 2025). `.github/workflows/ci.yml` now pins both `actions/checkout@<sha> # v4.3.1` and `oven-sh/setup-bun@<sha> # v2.2.0`. New `.github/dependabot.yml` opens reviewable weekly bump PRs so SHAs don't freeze. Bun + npm deps via `bun.lock` are NOT yet wired into Dependabot (Dependabot doesn't understand bun lockfile format yet — track manually).

### 🎯 TOP PRIORITY — Broker-fit gaps (must-ship for first paying customer)

Per the strategic evaluation (2026-05-14, broker-persona gap analysis), Pilot 1 is feature-complete but slots in only as a *response engine* — not where Dubai broker leads actually originate. The following are now the project's top priority, ahead of the production-blocker and Pilot 2 lists below:

**🔴 MUST (deal-breaker objections in any broker sales conversation):**
- **Portal lead ingestion via email-bridge (Bayut + PF + Dubizzle + future portals)** — leads originate on portals, not WhatsApp. Phase 1 (pre-Dubai): broker auto-forwards every portal email to `leads-<slug>@in.autometa-ai.com` → we parse it (per-portal parsers + Haiku universal fallback) → create lead + fire WA auto-response in <30s. One pipe for all portals. Phase 2 (post-Dubai trip): pursue direct Bayut + PF API partnership for "official integration" credibility. Without portal ingestion, pricing capped at ~AED 200-400/agent/month vs ~AED 800-1500. ~1-2 weeks.
- **Listing bulk edit** — multi-select rows in the listings grid → bulk action ("set all to off_market", "reassign to agent X"). Day-2 ops smoothness. CSV import (the bigger half) is now ✅ — see Shipped.

**🟡 SHOULD:** All four shipped 2026-05-15 — see Shipped section for the per-feature checklist (Trakheesi permit · viewing reconfirmation crons · investor/end-user intent branch · mortgage advisor handoff).

**⚪ NICE-TO-HAVE (build after first 1-2 paying customers, informed by usage):**
- Lead-source dedup + attribution dashboard
- Post-viewing follow-up flow
- Per-agent performance dashboard

Full detail and reasoning in [STATUS.md](STATUS.md) and the [`/status`](https://autometa-whatsappos.up.railway.app/status) live dashboard.

### 🟡 Founder action queue (Sai owns; not code)

Full breakdown lives on `/status` and in [`STATUS.md`](STATUS.md) § "Founder action queue." Summary by what each unlocks:

**Unlocks Slack→WhatsApp + EOI + intent + viewing reminders (9 Twilio templates):**
1. Run `bun run tools/setup-twilio-content.ts` (~5 min, submits to Meta)
2. Wait 24-48h for Meta approval (parallel queue)
3. Write 9 returned `TWILIO_CONTENT_SID_*` SIDs into Railway env (~5 min)
4. Flip `notification_channel='whatsapp'` on dubai-sky-realty in /dashboard/<slug>/settings + test on phone (~10 min)

**Unlocks portal email-bridge Day 3+ (last MUST code gap is blocked on this):**
5. Sign up Postmark account, set webhook URL with HTTP basic auth (~10 min)
6. DNS MX record on `in.autometa-ai.com` → `inbound.postmarkapp.com` priority 10 (~5 min)
7. Forward 3 sample emails per portal (Bayut, PF, Dubizzle) from any Dubai broker (~15 min)

**Multilingual + revenue stream:**
8. AR + HI native validator review (async, find before first AR/HI broker goes live)
9. Configure mortgage partner per brokerage (`mortgage_partner_name` + `_phone` in settings)

**Smaller pre-production cleanup:**
10. Replace 13 placeholder strings in `message_templates` with real wording
11. Switch Upstash Redis eviction from `optimistic-volatile` to `noeviction`
12. Twilio production WhatsApp access application (sandbox 50/day cap is the current bottleneck; 3-5 day Twilio review)

### ⚪ DEFERRED — Multi-tenant + RLS (per locked decision #7)

Postgres RLS + multi-tenant isolation are **explicitly deferred** until the product is profitable AND ≥5 paying clients are onboarded. Reasoning: deploy-per-client model gives physical DB isolation for free; building multi-tenant before there's revenue to amortize it is premature optimization.

- ~~**Postgres RLS turned ON** for every table~~ — Not blocking. Each client gets their own Supabase project; cross-client isolation is at the deploy boundary, not the row boundary. Revisit when client #5 is paying and Sai has decided multi-tenancy is worth the migration cost.

---

This file does not need to be re-read every session — Claude Code loads it automatically. But if it's been a while since you read the project docs, skim them again. Specs evolve.
