# Database migrations

These SQL files are applied to Supabase Postgres in numerical order via the
Supabase MCP `apply_migration` tool. The V2 dev database (`whatsappos-v2`,
ap-south-1) has `0000`–`0021` applied and the demo brokerage seeded (`0022` pending).

## Files

| File | Source | Purpose |
| --- | --- | --- |
| `0000_initial_schema.sql` | drizzle-kit (auto-generated, then hand-edited to prepend `CREATE EXTENSION vector`) | All 17 tables with H1-H5 fields and indexes (excluding ivfflat). |
| `0001_listings_embedding_ivfflat.sql` | hand-written | ivfflat cosine index on `listings.embedding` (drizzle-kit does not yet emit the USING clause for vector indexes). |
| `0002_rpcs.sql` | hand-written (added in a follow-up commit) | The 7 RPC functions per product-design.md §3, including H5 placeholder body in `get_conversation_context` and H3 active-only filter in `find_round_robin_agent`. |
| `0003`–`0013` | hand-written | Incremental pilot and V2 changes, one concern each (media filename, portal bridge, notification channel, EOI, Trakheesi permit, reconfirmation, intent, mortgage partner, cache tokens, eval tables). |
| `0014_schema_backfill.sql` | hand-written | Objects that only ever existed via `drizzle-kit push` (`brokerage_members`, `agents.user_id`, Google OAuth columns, `messages.interactive_actions`). `0007` also creates `off_plan_projects` for the same reason. With these, `0000`–`0018` applied in order to an empty database reproduces `schema.ts` exactly. |
| `0015_eval_cache_write.sql` | hand-written | `eval_turn_results.cache_write_tokens`, so the eval suite can report prompt-cache effectiveness (Phase 5). |
| `0016_memory_and_local_day.sql` | hand-written | `conversations.context_summary_through/updated_at` for the rolling summary (F6); `cost_tracking` trigger deriving `date`/`hour` in the brokerage's timezone + H1 cap on the local day (F13). |
| `0017_grounding_mode.sql` | hand-written | `brokerages.grounding_mode` ('guard' | 'placeholders') — the Phase 3 Option B rollout flag. |
| `0018_area_aliases.sql` | hand-written | `normalize_place`/`resolve_area` + `area_aliases` seed (EN/AR/HI + trigram fuzzy) and `area_alias_misses` — Phase 4 bilingual area resolution. |
| `0019_hybrid_retrieval_trgm.sql` | hand-written | GIN trigram indexes on listings title/description/area/building for the trigram leg of Phase 4B hybrid retrieval (vector leg uses the 0001 ivfflat index). |
| `0020_message_translations.sql` | hand-written | `messages.translations` jsonb — per-message cache for the operator live-translation view (Phase 7): `{"en": "...", "ar": "..."}`. |
| `0021_audit_log_fk_set_null.sql` | hand-written | `audit_log` target FKs re-created `ON DELETE SET NULL`, matching schema.ts (0000 made them NO ACTION — drift surfaced by the erasure eval cases). |
| `0022_lock_down_data_api.sql` | hand-written | Closes the Supabase Data API: RLS on every public table (no policies), anon/authenticated grants and defaults revoked, `search_path` pinned on our functions. The app connects as `postgres` (owner, bypasses RLS) and is unaffected. **Every new table must `ENABLE ROW LEVEL SECURITY` in the migration that creates it** — `tools/apply-migrations.ts` fails otherwise. |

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
