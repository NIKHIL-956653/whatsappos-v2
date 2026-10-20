import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callAnthropicWithRetry, resetAnthropicClient } from "../src/lib/anthropic";
import {
  CassetteMissError,
  cassetteKey,
  cassetteMode,
  normalizeForKey,
  recordToCassette,
  replayFromCassette,
  stableStringify,
} from "../src/lib/cassette";

const baseEnv = {
  DATABASE_URL: "postgres://u:p@h:5432/db",
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "eyJabc",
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

const params = {
  model: "claude-sonnet-4-6",
  max_tokens: 16,
  system: "You are the receptionist.",
  messages: [{ role: "user" as const, content: "hi" }],
};

const response = { id: "msg_rec", content: [{ type: "text", text: "hello" }], usage: {} };

let dir: string;

describe("cassette", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
    resetAnthropicClient();
    dir = mkdtempSync(join(tmpdir(), "wos-cassette-"));
    vi.stubEnv("ANTHROPIC_CASSETTE_DIR", dir);
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("defaults to off and treats unknown modes as off", () => {
    expect(cassetteMode()).toBe("off");
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "banana");
    expect(cassetteMode()).toBe("off");
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "REPLAY");
    expect(cassetteMode()).toBe("replay");
  });

  it("stableStringify ignores key order", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      stableStringify({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    );
  });

  it("key is stable across UUID and ISO-timestamp differences only", () => {
    const a = cassetteKey({
      ...params,
      messages: [
        {
          role: "user",
          content: "listing 7c9e6679-7425-40de-944b-e07fc1f90ae7 at 2026-10-20T06:00:00.000Z",
        },
      ],
    });
    const b = cassetteKey({
      ...params,
      messages: [
        {
          role: "user",
          content: "listing 11111111-2222-3333-4444-555555555555 at 2025-01-01T00:00:00Z",
        },
      ],
    });
    const c = cassetteKey({
      ...params,
      messages: [
        {
          role: "user",
          content: "listing 11111111-2222-3333-4444-555555555555 at 2025-01-01T00:00:00Z, 3 beds",
        },
      ],
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(normalizeForKey("x 7c9e6679-7425-40de-944b-e07fc1f90ae7 y")).toBe("x <uuid> y");
  });

  it("record writes one file per key; replay reads it back", () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "record");
    recordToCassette(params, response);
    const files = readdirSync(dir);
    expect(files).toEqual([`${cassetteKey(params)}.json`]);

    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    expect(replayFromCassette(params)).toEqual(response);
  });

  it("replay miss throws CassetteMissError; off mode never reads or writes", () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    expect(() => replayFromCassette(params)).toThrow(CassetteMissError);

    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "off");
    recordToCassette(params, response);
    expect(readdirSync(dir)).toEqual([]);
    expect(replayFromCassette(params)).toBeUndefined();
  });

  it("callAnthropicWithRetry serves a replay without touching the client", async () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "record");
    recordToCassette(params, response);
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");

    const client = {
      messages: {
        create: () => {
          throw new Error("network must not be touched in replay mode");
        },
      },
    } as unknown as Anthropic;
    const out = await callAnthropicWithRetry(params, { client });
    expect((out as { id: string }).id).toBe("msg_rec");
  });

  it("callAnthropicWithRetry records a live response in record mode", async () => {
    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "record");
    const client = {
      messages: { create: async () => ({ id: "msg_live", content: [] }) },
    } as unknown as Anthropic;
    const out = await callAnthropicWithRetry(params, { client });
    expect((out as { id: string }).id).toBe("msg_live");
    expect(existsSync(join(dir, `${cassetteKey(params)}.json`))).toBe(true);

    vi.stubEnv("ANTHROPIC_CASSETTE_MODE", "replay");
    expect((replayFromCassette(params) as { id: string }).id).toBe("msg_live");
  });
});
