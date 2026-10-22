import { type Logger, getEnv } from "@whatsappos/shared";
import OpenAI from "openai";
import { recordToCassette, replayFromCassette } from "./cassette";

/**
 * Query embeddings for hybrid retrieval (Phase 4B).
 *
 * Listings are embedded offline by tools/compute-embeddings.ts
 * (text-embedding-3-small, 1536 dims — matches the schema's vector column).
 * This module embeds the *lead's query* at request time so the vector leg of
 * search_listings_semantic can run. text-embedding-3 is multilingual, which
 * is the whole point: an Arabic query lands near English listing text, where
 * trigram matching scores ~0.
 *
 * Fail-open: no OPENAI_API_KEY, or a failed call, returns null and the
 * caller searches on the trigram leg alone — a worse answer, never a failed
 * turn. The one loud path is a cassette miss in replay mode, same contract
 * as the Anthropic cassette: a "deterministic" eval run must never silently
 * produce different retrieval than the recording did.
 *
 * Cost: ~$0.00000002 per query (negligible; logged, not cost-tracked).
 */

let cachedClient: OpenAI | undefined;

function getClient(): OpenAI | null {
  const env = getEnv();
  if (!env.OPENAI_API_KEY) return null;
  if (!cachedClient) cachedClient = new OpenAI({ apiKey: env.OPENAI_API_KEY });
  return cachedClient;
}

/** Test hook, mirroring resetWhisperClient. */
export function resetEmbeddingsClient(): void {
  cachedClient = undefined;
}

/**
 * Embedding for one query string, or null when the vector leg must be
 * skipped. Cassette-aware: replay serves the recorded vector (a miss throws,
 * loudly, like the brain's cassette); record persists the live response.
 */
export async function embedQuery(text: string, log: Logger): Promise<number[] | null> {
  const env = getEnv();
  const params = {
    provider: "openai-embeddings",
    model: env.OPENAI_EMBEDDING_MODEL,
    input: text,
  };

  const replayed = replayFromCassette<number[]>(params);
  if (replayed) return replayed;

  const client = getClient();
  if (!client) {
    log.warn("OPENAI_API_KEY not set; semantic search runs trigram-only");
    return null;
  }
  try {
    const res = await client.embeddings.create({
      model: env.OPENAI_EMBEDDING_MODEL,
      input: text,
    });
    const vec = res.data[0]?.embedding ?? null;
    if (vec) recordToCassette(params, vec);
    else log.warn("embedding response had no vector; semantic search runs trigram-only");
    return vec;
  } catch (err) {
    log.warn("embedding call failed; semantic search runs trigram-only", {
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
