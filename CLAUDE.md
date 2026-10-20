# CLAUDE.md — whatsappOS V2

Auto-loaded at the start of every session in this directory.

## What this is

WhatsApp AI lead concierge for Dubai real-estate brokerages, English + Arabic.
Qualifies inbound leads, answers property questions grounded strictly in the
brokerage's own database, proposes viewings. Humans confirm every viewing; the
bot never auto-confirms and never invents a fact.

This is a V2 rebuild of a pilot codebase. The original is tagged `baseline-v1`.
We keep the architecture and fix what the pilot never finished. The full audit
and the 8-phase plan are in the project doc `whatsappos/v2-engineering-plan.md`
— read it before touching the agent loop, prompts, retrieval or guards.

## Locked stack — do not propose alternatives

Bun + Hono (TypeScript) · BullMQ on Upstash Redis · Postgres on Supabase +
pgvector + Drizzle · Anthropic API (Sonnet brain, Haiku classifiers) · OpenAI
Whisper · Twilio WhatsApp · Sentry + PostHog · Biome · Vitest.

## Locked design decisions

1. No fine-tuning. Prompted models only.
2. Bot NEVER auto-confirms viewings. Proposes; a human confirms.
3. STOP / opt-out scan is the FIRST pre-check — and it must work in every
   supported language, not only English.
4. Every factual claim is grounded in a DB tool result. Anti-hallucination
   validation runs on every outbound, in every language.
5. Deploy-per-client; one brokerage per deployment. Multi-tenancy/RLS deferred.
6. Operator notifications go over WhatsApp, not Slack.
7. Voice notes and images are first-class inputs.
8. Inbound debouncing batches rapid-fire messages.
9. AI outage → static template fallback + broker alert, never silent failure.

## Engineering rules that must survive any change (H1–H5)

- H1 Daily Anthropic spend cap checked before EVERY model call — including
  every iteration of the tool loop, not just the first.
- H2 Per-conversation hourly cost cap, same rule.
- H3 Viewing assignment skips inactive agents.
- H4 Outbound sends are two-phase: insert pending → call Twilio OUTSIDE any
  transaction → update with SID. Recovery cron retries stale pending rows.
  Never wrap an external call in a DB transaction.
- H5 Anonymised messages reach the model as a placeholder, never raw PII.

## Known defects being fixed in V2 — do not reintroduce

- `\b` word boundaries never match Arabic or Devanagari. Every non-Latin
  keyword in a regex must use explicit script-aware boundaries and have a test.
- The price guard must parse numbers in any script and currency position
  (`2,700,000 درهم`, Arabic-Indic digits), not only `AED 2,700,000`.
- `search_listings_semantic` must query pgvector, not ILIKE.
- Area matching uses a canonical vocabulary with aliases, never exact equality.
- The cached system-prompt prefix must contain nothing that changes per call —
  no timestamps, no recent messages, no lead summary. Assert cache reads > 0.
- `stop_reason === "max_tokens"` is an error, never a finished reply.
- Language is detected per message and stored per message; a lead's language
  is never flipped by one short reply.
- Write Arabic natively with its own register and banned-phrase list. Never
  translate the English prompt.

## Code style

TypeScript strict. No `any` without explicit approval. Functions over classes.
Named exports. Async/await. Errors thrown, not returned. Dependency injection —
pass `db`, `anthropic`, `twilio` as args, no global singletons in business
logic. Drizzle for DB access; raw SQL only in RPCs and migrations. Comments
only where WHY is non-obvious.

## Operational rules

1. Every Twilio webhook verifies the signature first; 403 on mismatch.
2. Every outbound populates `messages.grounded_listing_ids` and
   `messages.agent_action_json`.
3. Every model call goes through the retry wrapper and is preceded by H1/H2.
4. Error handling is mandatory for Anthropic, Twilio, Whisper and DB
   transaction paths.
5. Nothing merges without the eval suite passing. Opt-out compliance is a
   hard 100% gate in every language.

## How to work with me

- Discuss the design and wait for my go-ahead before implementing.
- Before writing code, name the file path and which plan phase it belongs to.
- Targeted edits, not rewrites. Small commits. Show each piece.
- Surface options and trade-offs even when not implementing — I decide.
- Terse, plain language, concrete examples.
- I am the only contributor. No Co-Authored-By trailers.
- If the docs don't cover something, stop and ask. Don't invent.
