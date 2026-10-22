import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { embedQuery } from "./embeddings";

/**
 * Hybrid listing retrieval (Phase 4B).
 *
 * search_listings_semantic shipped as an ILIKE stub, so a qualitative query
 * only matched listings that contained the literal words — and an Arabic or
 * Hindi query matched nothing at all, because listing text is English.
 *
 * Now two legs, fused with Reciprocal Rank Fusion:
 *   - vector: pgvector cosine over listings.embedding (multilingual, carries
 *     cross-language and paraphrased queries — "quiet, near the metro, sea
 *     view" in any script)
 *   - trigram: pg_trgm word_similarity over title/description/area/building
 *     (carries exact names, ref fragments and typos — "Marina Gte 2")
 *
 * Each leg degrades independently: no embedding (no key, no vectors in the
 * DB, a failed call) means the trigram leg still answers, and vice versa.
 * RRF needs no score calibration between the legs, which is why it is used
 * instead of a weighted sum of incomparable similarity scores.
 */

/** Rank-20 cutoff per leg: past that, 1/(k+rank) contributes almost nothing. */
const LEG_LIMIT = 20;
/** Standard RRF constant; damps the gap between rank 1 and rank 2. */
export const RRF_K = 60;
/** word_similarity floor for the trigram leg, below which matches are noise. */
const TRIGRAM_FLOOR = 0.25;

export interface RetrievedListing {
  id: string;
  ref_no: unknown;
  title: unknown;
  area: unknown;
  building: unknown;
  bedrooms: unknown;
  bathrooms: unknown;
  sqft: number | null;
  priceAed: number | null;
  transaction: unknown;
  status: unknown;
  description: unknown;
}

export interface FusedListing extends RetrievedListing {
  /** Sum over legs of 1/(RRF_K + rank). Reported to the model as evidence of match strength. */
  rrf_score: number;
  /** How many legs returned this listing (2 = both vector and trigram agree). */
  legs: number;
}

/**
 * Reciprocal Rank Fusion over ranked legs. Pure, so the fusion rule is a
 * unit test. First-seen row data wins (legs return the same columns); ties
 * break on id so the order is deterministic.
 */
export function rrfFuse<T extends { id: string }>(
  legs: ReadonlyArray<ReadonlyArray<T>>,
  k: number = RRF_K,
): Array<T & { rrf_score: number; legs: number }> {
  const byId = new Map<string, T & { rrf_score: number; legs: number }>();
  for (const leg of legs) {
    leg.forEach((row, i) => {
      const prev = byId.get(row.id);
      const contribution = 1 / (k + i + 1);
      if (prev) {
        prev.rrf_score += contribution;
        prev.legs += 1;
      } else {
        byId.set(row.id, { ...row, rrf_score: contribution, legs: 1 });
      }
    });
  }
  return [...byId.values()].sort(
    (a, b) => b.rrf_score - a.rrf_score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

const LISTING_COLUMNS = sql.raw(
  "id, ref_no, title, area, building, bedrooms, bathrooms, sqft, price_aed, transaction, status, description",
);

function normalizeRow(r: Record<string, unknown>): RetrievedListing {
  return {
    id: String(r.id),
    ref_no: r.ref_no,
    title: r.title,
    area: r.area,
    building: r.building,
    bedrooms: r.bedrooms,
    bathrooms: r.bathrooms,
    sqft: r.sqft == null ? null : Number(r.sqft),
    priceAed: r.price_aed == null ? null : Number(r.price_aed),
    transaction: r.transaction,
    status: r.status,
    description: r.description,
  };
}

export interface HybridSearchResult {
  listings: FusedListing[];
  retrieval: {
    method: "hybrid" | "trigram_only";
    vector_hits: number;
    trigram_hits: number;
  };
}

export interface HybridSearchArgs {
  brokerageId: string;
  query: string;
  limit?: number;
  /** Injectable for tests; defaults to the real OpenAI-backed embedder. */
  embedFn?: (text: string, log: Logger) => Promise<number[] | null>;
}

/** Vector leg: cosine distance over the ivfflat index. Empty when the query could not be embedded. */
async function vectorLeg(
  db: Database,
  brokerageId: string,
  embedding: number[],
): Promise<RetrievedListing[]> {
  const vec = JSON.stringify(embedding);
  const rows = (await db.execute(
    sql`SELECT ${LISTING_COLUMNS}
          FROM listings
         WHERE brokerage_id = ${brokerageId}::uuid
           AND status = 'active'
           AND embedding IS NOT NULL
         ORDER BY embedding <=> ${vec}::vector
         LIMIT ${LEG_LIMIT}`,
  )) as unknown as Array<Record<string, unknown>>;
  return rows.map(normalizeRow);
}

/** Trigram leg: best word_similarity across the text columns, floored to cut noise. */
async function trigramLeg(
  db: Database,
  brokerageId: string,
  query: string,
): Promise<RetrievedListing[]> {
  const rows = (await db.execute(
    sql`SELECT ${LISTING_COLUMNS},
               GREATEST(
                 word_similarity(${query}, title),
                 word_similarity(${query}, coalesce(description, '')),
                 word_similarity(${query}, area),
                 word_similarity(${query}, coalesce(building, ''))
               ) AS sim
          FROM listings
         WHERE brokerage_id = ${brokerageId}::uuid
           AND status = 'active'
           AND GREATEST(
                 word_similarity(${query}, title),
                 word_similarity(${query}, coalesce(description, '')),
                 word_similarity(${query}, area),
                 word_similarity(${query}, coalesce(building, ''))
               ) > ${TRIGRAM_FLOOR}
         ORDER BY sim DESC, id
         LIMIT ${LEG_LIMIT}`,
  )) as unknown as Array<Record<string, unknown>>;
  return rows.map(normalizeRow);
}

/**
 * The hybrid search behind search_listings_semantic. Never throws on a
 * degraded leg: embedding failures are logged inside embedQuery and the
 * trigram leg stands alone.
 */
export async function hybridSearchListings(
  db: Database,
  log: Logger,
  args: HybridSearchArgs,
): Promise<HybridSearchResult> {
  const { brokerageId, query, limit = 5, embedFn = embedQuery } = args;
  const embedding = await embedFn(query, log);
  const [vector, trigram] = await Promise.all([
    embedding ? vectorLeg(db, brokerageId, embedding) : Promise.resolve([]),
    trigramLeg(db, brokerageId, query),
  ]);
  const fused = rrfFuse([vector, trigram]).slice(0, limit);
  return {
    listings: fused,
    retrieval: {
      method: embedding ? "hybrid" : "trigram_only",
      vector_hits: vector.length,
      trigram_hits: trigram.length,
    },
  };
}
