# Database migrations

These SQL files are applied to Supabase Postgres in numerical order via the
Supabase MCP `apply_migration` tool (per CLAUDE.md and product-design.md).

## Files

| File | Source | Purpose |
| --- | --- | --- |
| `0000_initial_schema.sql` | drizzle-kit (auto-generated, then hand-edited to prepend `CREATE EXTENSION vector`) | All 17 tables with H1-H5 fields and indexes (excluding ivfflat). |
| `0001_listings_embedding_ivfflat.sql` | hand-written | ivfflat cosine index on `listings.embedding` (drizzle-kit does not yet emit the USING clause for vector indexes). |
| `0002_rpcs.sql` | hand-written (added in a follow-up commit) | The 7 RPC functions per product-design.md §3, including H5 placeholder body in `get_conversation_context` and H3 active-only filter in `find_round_robin_agent`. |

## Re-generating from schema

`bun run --filter '@whatsappos/db' generate` re-emits `0000_initial_schema.sql`
from `src/schema.ts`. If you regenerate, re-prepend the `CREATE EXTENSION
vector` statement at the top of the file. The hand-written migrations
(`0001_*`, `0002_*`) are independent and never overwritten.

## Drizzle journal

`meta/_journal.json` only tracks the auto-generated `0000_initial_schema`. The
hand-written migrations are not entered there because drizzle-kit's snapshot
model does not represent indexes-with-USING-clauses or RPC functions. Pilot 1
applies migrations via Supabase MCP directly, so the journal is informational.
