# Autometa AI — WhatsApp Lead OS

A WhatsApp-based AI lead concierge for Dubai real-estate brokerages. Qualifies inbound leads, answers property questions from a verified database, and proposes viewings (humans always confirm).

**Status:** APPROVED for build. Eng-reviewed (score 79/100), all 5 HIGH fixes applied. Pilot 1 is feature-complete.

---

## What's in this repo

This is the documentation bundle for the engineering team. Read in this order.

| # | File | Purpose | Read time |
|---|---|---|---|
| 1 | [ONBOARDING.md](ONBOARDING.md) | How to onboard yourself onto this project (single source of truth) | 2 min |
| 2 | [STATUS.md](STATUS.md) | Visual TODO board — what's done, what's left, what's blocked | 5 min |
| 3 | [system-explainer.md](system-explainer.md) | Plain-English overview of the whole system | 30 min |
| 4 | [product-design.md](product-design.md) | Technical spec (pre-build; treat as reference, not authoritative) | 90 min |
| 5 | [ARCHITECTURE.md](ARCHITECTURE.md) | As-built reference — what actually exists today | 60 min |
| 6 | [system-mindmap.md](system-mindmap.md) | Mermaid diagrams + 31-item gap analysis | 30 min reference |
| 7 | [eng-review-report.md](eng-review-report.md) | Engineering review (79/100, all HIGH fixes applied) | 20 min |

Files 1–5 are the mandatory ones. Files 6–7 are reference.

---

## How to onboard yourself

See [ONBOARDING.md](ONBOARDING.md). It points to a single, always-current Claude prompt in our handbook that walks you through the project section by section, pauses for your questions, and ends with a comprehension check.

## How we work — at a glance

- **No rigid sprint timelines.** This project moves dynamically based on direct feedback from Dubai real estate agents testing the product. New ideas surface mid-flight; we update the .md files instead of pinning to a calendar.
- **Source of truth.** ARCHITECTURE.md describes what exists today. product-design.md is the original spec — useful for intent, but ARCHITECTURE.md wins when they disagree.
- **Claude is a teammate.** Use it in every stage — read the project context first via the onboarding prompt; from then on it has full context.

---

## The locked stack (do not propose alternatives)

- **Backend:** Bun + Hono (TypeScript)
- **Workers:** BullMQ on Upstash Redis
- **Database:** Postgres on Supabase + pgvector + Drizzle ORM
- **AI brain:** Anthropic API, Claude Sonnet 4.6
- **AI classifier/post-checks:** Claude Haiku 4.5
- **Voice transcription:** OpenAI Whisper API
- **WhatsApp:** Twilio WhatsApp Business API
- **Hosting:** Railway (api + workers), Vercel (dashboard + demo trigger)
- **Observability:** Sentry + Logfire + PostHog
- **Linter/formatter:** Biome
- **Tests:** Vitest

Why each choice, and what we rejected, is in `system-explainer.md` and `product-design.md` §1.

---

## The locked design decisions (do not debate)

1. No fine-tuning. Prompted Claude only.
2. Bot NEVER auto-confirms viewings. Human agents confirm via Slack within 30 min.
3. STOP keyword scan is the FIRST pre-check, before everything else.
4. consent_mode = 'always' is the pilot 1 default.
5. n8n is NOT used. We have a real backend.
6. Single-tenant per Supabase project in pilot 1. Multi-tenancy + RLS in pilot 2+.
7. Voice notes and images are first-class inputs.
8. Multi-message debouncing (8-second window) batches rapid-fire messages.
9. AI outage triggers static template fallback + broker alert.
10. Bayut, PF, dubizzle, CRM connectors, Cal.com, voice channel are deferred to pilot 2+.

---

## The 5 HIGH fixes from eng-review (already applied to product-design.md)

- **H1** — Daily Anthropic spend cap field + check before every Anthropic call
- **H2** — Per-conversation hourly cost cap + check before agent loop
- **H3** — `request_viewing` skips inactive agents in fallback chain
- **H4** — Two-phase outbound send pattern (`sendWhatsAppTwoPhase`) + recovery cron
- **H5** — Anonymized message handling in `get_conversation_context` RPC

Don't bypass these. They're the difference between "ships with risk" and "ships with confidence." Details in `eng-review-report.md`.

---

## Team roles (everyone is a generalist)

We do not pre-assign engineer A / B / C lanes. The team divides work daily during standup.

Every engineer should be capable of working across:
- API server (Hono + Bun)
- Worker pool (BullMQ + agent loop)
- Database schema (Drizzle + Postgres + pgvector)
- Dashboard (Next.js)

Specialty is fine. Tunnel-vision is not.

---

## Standup

- **Format:** 10 minutes max. Each engineer reports:
  1. Done since last sync (one sentence per task)
  2. Blockers (specific, actionable)
  3. Next (one sentence per task)
- **Facilitator:** Sai
- **Async coordination** happens in the project Slack workspace.

---

## Confidentiality

This repo contains business-sensitive information including pricing, broker outreach strategy, and pilot terms. **Do not share publicly.** Do not commit any real broker names, real lead phone numbers, or real listing data into the codebase that lives alongside this. PII handling is specified in `product-design.md` §5 (Guardrails).

---

## Questions?

Bring them to the next standup. If urgent, post in `#dev-urgent` (use sparingly) in the Slack workspace.

For business or product decisions, ask Sai directly.

For technical decisions inside the locked stack, the lane owner decides and posts in `#dev-decisions`.

For decisions that touch the locked stack or locked design decisions, requires Sai.

---

**Let's ship.**

— Sai Abhinav Dunna, Founder, Autometa AI
