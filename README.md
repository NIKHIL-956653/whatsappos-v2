# whatsappOS V2 — by Thretrix

WhatsApp AI lead concierge for Dubai real-estate brokerages. Qualifies inbound
leads in English and Arabic, answers property questions strictly from the
brokerage's own inventory, and proposes viewings that a human agent confirms.
The bot never invents a fact and never auto-confirms.

## Origin

Based on the **whatsappOS** pilot by Autometa AI, used with the author's
permission. The pilot as received is tagged `baseline-v1` in this repo and is
the measurement reference for everything that follows.

**V2 by Thretrix** — multilingual safety guards, real retrieval, structured
grounding, conversation memory, cost-correct caching, and a per-language
evaluation harness. See the engineering plan for the audit and the phase
breakdown.

## Stack

Bun + Hono · BullMQ on Redis · Postgres (Supabase) + pgvector + Drizzle ·
Anthropic (Sonnet brain, Haiku classifiers) · OpenAI Whisper · Twilio WhatsApp ·
Vitest · Biome.

## Run locally

```sh
cp .env.example .env        # fill in keys
bun install
PORT=8080 bun run apps/api/src/index.ts &
bun run apps/worker/src/index.ts &
```

`SETUP.md` covers environment setup; `ARCHITECTURE.md` is the as-built reference.

## Licence

Proprietary — all rights reserved. See `LICENSE`. Viewing for evaluation is
permitted; any other use requires written permission from Thretrix.
