import { createDb, sql } from "@whatsappos/db";
import { listings } from "@whatsappos/db/schema";
import { createLogger, getEnv } from "@whatsappos/shared";
/**
 * Computes pgvector embeddings for every listing using Gemini's
 * gemini-embedding-001, truncated to 1536 dims (matches the schema) and
 * L2-normalized (truncated MRL vectors are not pre-normalized). Documents
 * embed with taskType RETRIEVAL_DOCUMENT; the worker embeds queries with
 * RETRIEVAL_QUERY — the asymmetric pair Gemini tunes for search.
 * Idempotent: re-runs only embed listings whose `embedding` is NULL unless
 * --force is passed.
 *
 * Run with:
 *   set -a && source .env && set +a && bun run tools/compute-embeddings.ts
 * (PowerShell: load .env first or set GEMINI_API_KEY/DATABASE_URL inline.)
 *
 * Requires: GEMINI_API_KEY, DATABASE_URL.
 *
 * Cost: free tier covers it; 5 listings is a handful of calls.
 */
import { embedWithGemini } from "../apps/worker/src/lib/embeddings";

const env = getEnv();
const log = createLogger({ level: env.LOG_LEVEL, service: "embeddings" });

if (!env.GEMINI_API_KEY) {
  log.error("GEMINI_API_KEY not set; cannot compute embeddings");
  process.exit(1);
}

const FORCE = process.argv.includes("--force");

function buildEmbeddingText(row: typeof listings.$inferSelect): string {
  const amenities =
    row.amenities && typeof row.amenities === "object"
      ? Object.entries(row.amenities as Record<string, unknown>)
          .filter(([, v]) => v === true)
          .map(([k]) => k.replace(/_/g, " "))
          .join(", ")
      : "";
  const txn = row.transaction === "rent" ? `for rent (${row.rentPeriod ?? "yearly"})` : "for sale";
  const priceStr = `AED ${Number(row.priceAed).toLocaleString()}`;
  const sqftStr = row.sqft ? `${row.sqft} sqft` : "";
  return [
    row.title,
    row.area,
    row.building ? `building: ${row.building}` : "",
    `${row.bedrooms} bed, ${row.bathrooms ?? "?"} bath`,
    sqftStr,
    `${priceStr} ${txn}`,
    amenities ? `amenities: ${amenities}` : "",
    row.description ?? "",
  ]
    .filter(Boolean)
    .join(". ");
}

async function main() {
  const db = createDb({ connectionString: env.DATABASE_URL, max: 2 });
  const apiKey = env.GEMINI_API_KEY as string;

  const rows = FORCE
    ? await db.select().from(listings)
    : await db.select().from(listings).where(sql`${listings.embedding} IS NULL`);

  if (rows.length === 0) {
    log.info("no listings need embedding (use --force to re-embed)");
    process.exit(0);
  }

  log.info("computing embeddings", { count: rows.length, model: env.GEMINI_EMBEDDING_MODEL });

  for (const row of rows) {
    const text = buildEmbeddingText(row);
    const start = performance.now();
    let embedding: number[];
    try {
      embedding = await embedWithGemini(
        text,
        "RETRIEVAL_DOCUMENT",
        apiKey,
        env.GEMINI_EMBEDDING_MODEL,
      );
    } catch (err) {
      log.error("embedding failed for listing", {
        listing_id: row.id,
        err: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    await db
      .update(listings)
      .set({ embedding, updatedAt: new Date() })
      .where(sql`${listings.id} = ${row.id}`);
    log.info("embedded", {
      listing_id: row.id,
      title: row.title,
      latency_ms: Math.round(performance.now() - start),
    });
  }

  // Verify counts
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(listings)
    .where(sql`${listings.embedding} IS NOT NULL`);

  log.info("embedding complete", { listings_with_embedding: count });
  process.exit(0);
}

main().catch((err) => {
  log.error("embedding failed", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
