# whatsappOS

WhatsApp AI lead concierge for Dubai real-estate brokerages. Qualifies inbound
leads in English and Arabic, answers property questions strictly from the
brokerage's own inventory, and proposes viewings that a human agent confirms.
The bot never invents a fact and never auto-confirms.

**Status:** V2 in progress. Baseline of the original pilot is tagged
`baseline-v1`; every change is measured against it. Plan and phase breakdown
live in the project docs (`whatsappos/v2-engineering-plan.md`).

**Stack:** Bun + Hono · BullMQ on Redis · Postgres (Supabase) + pgvector +
Drizzle · Anthropic (Sonnet brain, Haiku classifiers) · OpenAI Whisper ·
Twilio WhatsApp · Vitest · Biome.

## Run locally

```sh
cp .env.example .env        # fill in keys
bun install
PORT=8080 bun run apps/api/src/index.ts &
bun run apps/worker/src/index.ts &
```

See `SETUP.md` and `ARCHITECTURE.md` for the as-built reference.
