import { type Logger, getEnv } from "@whatsappos/shared";
import { recordToCassette, replayFromCassette } from "./cassette";

/**
 * Query embeddings for hybrid retrieval (Phase 4B), via Gemini.
 *
 * Listings are embedded offline by tools/compute-embeddings.ts
 * (gemini-embedding-001, truncated to 1536 dims — matches the schema's
 * vector column). This module embeds the *lead's query* at request time so
 * the vector leg of search_listings_semantic can run. The model is
 * multilingual, which is the whole point: an Arabic query lands near English
 * listing text, where trigram matching scores ~0.
 *
 * Gemini specifics: queries use taskType RETRIEVAL_QUERY and documents
 * RETRIEVAL_DOCUMENT (asymmetric embedding, tuned for exactly this shape of
 * search), and vectors truncated below 3072 dims are not pre-normalized, so
 * both sides L2-normalize here before use. Cosine distance is scale-
 * invariant either way; normalizing keeps stored vectors comparable if a
 * different distance is ever used.
 *
 * Fail-open: no GEMINI_API_KEY, or a failed call, returns null and the
 * caller searches on the trigram leg alone — a worse answer, never a failed
 * turn. The one loud path is a cassette miss in replay mode, same contract
 * as the Anthropic cassette: a "deterministic" eval run must never silently
 * produce different retrieval than the recording did.
 *
 * Cost: free tier covers pilot volume; logged, not cost-tracked.
 */

/** Matches the schema's vector(1536) column. */
export const EMBEDDING_DIMS = 1536;

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/** L2-normalize; returns the vector unchanged when its norm is 0. */
export function l2Normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  return norm === 0 ? vec : vec.map((v) => v / norm);
}

export type EmbeddingTaskType = "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT";

/**
 * One Gemini embedContent call, normalized. Throws on HTTP/shape errors —
 * callers decide whether that is fatal (backfill) or degradable (queries).
 */
export async function embedWithGemini(
  text: string,
  taskType: EmbeddingTaskType,
  apiKey: string,
  model: string,
): Promise<number[]> {
  const res = await fetch(`${GEMINI_BASE}/${model}:embedContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      content: { parts: [{ text }] },
      taskType,
      outputDimensionality: EMBEDDING_DIMS,
    }),
  });
  if (!res.ok) {
    throw new Error(`gemini embedContent ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const body = (await res.json()) as { embedding?: { values?: number[] } };
  const values = body.embedding?.values;
  if (!Array.isArray(values) || values.length !== EMBEDDING_DIMS) {
    throw new Error(
      `gemini embedContent returned ${values?.length ?? 0} dims, wanted ${EMBEDDING_DIMS}`,
    );
  }
  return l2Normalize(values);
}

/**
 * Embedding for one query string, or null when the vector leg must be
 * skipped. Cassette-aware: replay serves the recorded vector (a miss throws,
 * loudly, like the brain's cassette); record persists the live response.
 *
 * A skipped leg is recorded too, as null. Without that, a run recorded with
 * no GEMINI_API_KEY left no cassette for the embedding, and replay — which
 * looks up the cassette before checking the key — missed and failed the turn.
 * That is why every semantic-sea-view case was red in CI.
 */
export async function embedQuery(text: string, log: Logger): Promise<number[] | null> {
  const env = getEnv();
  const params = {
    provider: "gemini-embeddings",
    model: env.GEMINI_EMBEDDING_MODEL,
    task_type: "RETRIEVAL_QUERY",
    input: text,
  };

  const replayed = replayFromCassette<number[] | null>(params);
  if (replayed !== undefined) return replayed;

  if (!env.GEMINI_API_KEY) {
    log.warn("GEMINI_API_KEY not set; semantic search runs trigram-only");
    recordToCassette(params, null);
    return null;
  }
  try {
    const vec = await embedWithGemini(
      text,
      "RETRIEVAL_QUERY",
      env.GEMINI_API_KEY,
      env.GEMINI_EMBEDDING_MODEL,
    );
    recordToCassette(params, vec);
    return vec;
  } catch (err) {
    log.warn("embedding call failed; semantic search runs trigram-only", {
      err: err instanceof Error ? err.message : String(err),
    });
    recordToCassette(params, null);
    return null;
  }
}
