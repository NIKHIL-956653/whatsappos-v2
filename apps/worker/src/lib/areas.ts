import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";

/**
 * Area alias resolution (Phase 4, F4/F5). Listings store canonical English
 * area names; leads say "JBR", "مارينا", "मरीना" or typos. resolve_area
 * (migration 0018) maps alias → canonical (exact, then trigram); anything
 * it can't map is logged to area_alias_misses for the weekly coverage
 * review and passed through unchanged — the RPC then behaves exactly as it
 * did before this layer existed.
 */

export interface AreaResolution {
  /** What to search with: the canonical name, or the raw input on a miss. */
  canonical: string;
  method: "exact" | "fuzzy" | "none";
}

export async function resolveAreaForSearch(
  db: Database,
  log: Logger,
  brokerageId: string,
  raw: string | null | undefined,
): Promise<AreaResolution | null> {
  const input = raw?.trim();
  if (!input) return null;
  let rows: Array<{ canonical: string; method: string }> = [];
  try {
    rows = (await db.execute(
      sql`SELECT canonical, method FROM resolve_area(${input})`,
    )) as unknown as Array<{ canonical: string; method: string }>;
  } catch (err) {
    // Resolution is an upgrade, never a dependency: on any failure the raw
    // string goes to the RPC, which is the pre-Phase-4 behaviour.
    log.warn("area resolution failed; using raw input", {
      raw: input,
      err: err instanceof Error ? err.message : String(err),
    });
    return { canonical: input, method: "none" };
  }
  const hit = rows[0];
  if (hit?.canonical) {
    return { canonical: hit.canonical, method: hit.method === "fuzzy" ? "fuzzy" : "exact" };
  }
  try {
    await db.execute(
      sql`INSERT INTO area_alias_misses (brokerage_id, raw, normalized)
          VALUES (${brokerageId}::uuid, ${input}, normalize_place(${input}))`,
    );
  } catch (err) {
    log.warn("area miss log failed", { err: err instanceof Error ? err.message : String(err) });
  }
  return { canonical: input, method: "none" };
}
