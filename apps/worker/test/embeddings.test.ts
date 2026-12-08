import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetEnvCache } from "@whatsappos/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CassetteMissError, recordToCassette } from "../src/lib/cassette";
import { EMBEDDING_DIMS, embedQuery, l2Normalize } from "../src/lib/embeddings";

const baseEnv = {
  DATABASE_URL: "postgres://u:p@h:5432/db",
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "eyJabc",
  SUPABASE_ANON_KEY: "eyJanon",
  ANTHROPIC_API_KEY: "sk-ant-x",
  TWILIO_ACCOUNT_SID: "ACx",
  TWILIO_AUTH_TOKEN: "tok",
  TWILIO_WHATSAPP_FROM: "whatsapp:+14155238886",
  REDIS_URL: "rediss://default:p@h.upstash.io:6379",
  SLACK_BOT_TOKEN: "xoxb-x",
  SLACK_SIGNING_SECRET: "sec",
  SLACK_LEADS_CHANNEL_ID: "C123",
  SLACK_ADMIN_CHANNEL_ID: "C456",
};

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

/** Same key shape embedQuery hashes, for seeding the cassette in tests. */
const paramsFor = (input: string) => ({
  provider: "gemini-embeddings",
  model: "gemini-embedding-001",
  task_type: "RETRIEVAL_QUERY",
  input,
});

let dir: string;

describe("l2Normalize", () => {
  it("scales to unit length and leaves the zero vector alone", () => {
    expect(l2Normalize([3, 4])).toEqual([0.6, 0.8]);
    expect(l2Normalize([0, 0])).toEqual([0, 0]);
  });
});

describe("embedQuery", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) vi.stubEnv(k, v);
    vi.stubEnv("GEMINI_API_KEY", undefined);
    dir = mkdtempSync(join(tmpdir(), "wos-embed-"));
    vi.stubEnv("ANTHROPIC_CASSETTE_DIR", dir);
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", undefined);
    resetEnvCache();
    (log as { warn: ReturnType<typeof vi.fn> }).warn.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetEnvCache();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns null and warns when there is no key — the turn survives on trigram", async () => {
    expect(await embedQuery("sea view", log)).toBeNull();
    expect((log as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalledWith(
      expect.stringContaining("trigram-only"),
    );
  });

  it("replays a recorded vector without a key and without the network", async () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "record");
    recordToCassette(paramsFor("sea view"), [0.25, -0.5]);
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    expect(await embedQuery("sea view", log)).toEqual([0.25, -0.5]);
  });

  it("records a skipped vector leg so replay skips it too, instead of missing", async () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "record");
    expect(await embedQuery("sea view", log)).toBeNull();
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    expect(await embedQuery("sea view", log)).toBeNull();
  });

  it("a replay miss throws loudly, exactly like the brain's cassette", async () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    await expect(embedQuery("never recorded", log)).rejects.toThrow(CassetteMissError);
  });

  it("normalizes the live Gemini response and asks for the schema's dims", async () => {
    vi.stubEnv("GEMINI_API_KEY", "g-key");
    resetEnvCache();
    const values = Array.from({ length: EMBEDDING_DIMS }, (_, i) =>
      i === 0 ? 3 : i === 1 ? 4 : 0,
    );
    const fetchMock = vi.fn(async (_url: unknown, init: { body: string }) => {
      expect(JSON.parse(init.body)).toMatchObject({
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: EMBEDDING_DIMS,
      });
      return new Response(JSON.stringify({ embedding: { values } }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const vec = await embedQuery("sea view", log);
    expect(vec?.slice(0, 2)).toEqual([0.6, 0.8]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails open on a Gemini error", async () => {
    vi.stubEnv("GEMINI_API_KEY", "g-key");
    resetEnvCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("quota", { status: 429 })),
    );
    expect(await embedQuery("sea view", log)).toBeNull();
    expect((log as { warn: ReturnType<typeof vi.fn> }).warn).toHaveBeenCalled();
  });
});
