/**
 * Anthropic cassette: record/replay of messages.create responses.
 *
 * Phase 0 eval harness plumbing. In `record` mode every successful call is
 * written to one JSON file keyed by a hash of the request; in `replay` mode
 * the same request returns the stored response without touching the network
 * (CI runs the eval suite with no API key). A replay miss throws loudly —
 * silently falling back to the live API would make a "deterministic" run
 * cost money and drift.
 *
 * The key hashes a stable-stringified request with UUIDs and ISO timestamps
 * blanked out, so re-seeding the eval database (fresh listing/conversation
 * ids) does not invalidate a cassette. Anything that changes what the model
 * is asked — prompt text, tool definitions, history, max_tokens — does,
 * which is the point: a changed prompt must be re-recorded and re-reviewed.
 *
 * Controlled by env, read at call time (tests flip it per case):
 *   ANTHROPIC_CASSETTE_MODE = off | record | replay   (default off)
 *   ANTHROPIC_CASSETTE_DIR  = directory of <key>.json  (default tools/eval/cassettes)
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type CassetteMode = "off" | "record" | "replay";

export const DEFAULT_CASSETTE_DIR = "tools/eval/cassettes";

export function cassetteMode(): CassetteMode {
  const raw = (process.env.ANTHROPIC_CASSETTE_MODE ?? "off").toLowerCase();
  if (raw === "record" || raw === "replay") return raw;
  return "off";
}

export function cassetteDir(): string {
  return process.env.ANTHROPIC_CASSETTE_DIR || DEFAULT_CASSETTE_DIR;
}

/** JSON.stringify with object keys sorted at every level, so key order never changes the hash. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeys((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TS_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;

/** Blank out identifiers that legitimately differ between otherwise identical requests. */
export function normalizeForKey(serialized: string): string {
  return serialized.replace(UUID_RE, "<uuid>").replace(ISO_TS_RE, "<ts>");
}

export function cassetteKey(params: unknown): string {
  return createHash("sha256")
    .update(normalizeForKey(stableStringify(params)))
    .digest("hex");
}

export class CassetteMissError extends Error {
  readonly key: string;
  constructor(key: string, dir: string) {
    super(
      `cassette miss: no recording ${key.slice(0, 12)}… in ${dir} — run the eval harness in record mode to capture it`,
    );
    this.name = "CassetteMissError";
    this.key = key;
  }
}

interface CassetteFile {
  key: string;
  model: string | null;
  recorded_at: string;
  response: unknown;
}

function fileFor(key: string): string {
  return join(cassetteDir(), `${key}.json`);
}

/**
 * In replay mode returns the stored response for `params` (throws
 * CassetteMissError when there is none). In every other mode returns
 * undefined so the caller proceeds to the live API.
 */
export function replayFromCassette<T>(params: unknown): T | undefined {
  if (cassetteMode() !== "replay") return undefined;
  const key = cassetteKey(params);
  const file = fileFor(key);
  if (!existsSync(file)) throw new CassetteMissError(key, cassetteDir());
  const parsed = JSON.parse(readFileSync(file, "utf8")) as CassetteFile;
  return parsed.response as T;
}

/** In record mode persists `response` under the key for `params`; otherwise a no-op. */
export function recordToCassette(params: unknown, response: unknown): void {
  if (cassetteMode() !== "record") return;
  const key = cassetteKey(params);
  const dir = cassetteDir();
  mkdirSync(dir, { recursive: true });
  const model =
    params &&
    typeof params === "object" &&
    typeof (params as { model?: unknown }).model === "string"
      ? (params as { model: string }).model
      : null;
  const body: CassetteFile = { key, model, recorded_at: new Date().toISOString(), response };
  writeFileSync(fileFor(key), `${JSON.stringify(body, null, 2)}\n`, "utf8");
}
