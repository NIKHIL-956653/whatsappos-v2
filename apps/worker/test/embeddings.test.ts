import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetEnvCache } from "@whatsappos/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CassetteMissError, recordToCassette } from "../src/lib/cassette";
import { embedQuery, resetEmbeddingsClient } from "../src/lib/embeddings";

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
  provider: "openai-embeddings",
  model: "text-embedding-3-small",
  input,
});

let dir: string;

describe("embedQuery", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) vi.stubEnv(k, v);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    dir = mkdtempSync(join(tmpdir(), "wos-embed-"));
    vi.stubEnv("ANTHROPIC_CASSETTE_DIR", dir);
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", undefined);
    resetEnvCache();
    resetEmbeddingsClient();
    vi.mocked(log as { warn: ReturnType<typeof vi.fn> }).warn?.mockClear?.();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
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

  it("a replay miss throws loudly, exactly like the brain's cassette", async () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    await expect(embedQuery("never recorded", log)).rejects.toThrow(CassetteMissError);
  });
});
