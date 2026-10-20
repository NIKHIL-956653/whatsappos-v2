import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callAnthropicWithRetry, resetAnthropicClient } from "../src/lib/anthropic";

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

function fakeClient(handler: (call: number) => Promise<unknown>) {
  let n = 0;
  return {
    messages: {
      create: () => {
        n += 1;
        return handler(n);
      },
    },
  } as unknown as Anthropic;
}

describe("callAnthropicWithRetry", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
    resetAnthropicClient();
  });
  afterEach(() => vi.restoreAllMocks());

  const params = {
    model: "claude-sonnet-4-6",
    max_tokens: 16,
    messages: [{ role: "user" as const, content: "hi" }],
  };

  it("returns first-attempt success without retry", async () => {
    const client = fakeClient(async () => ({ id: "msg_1", content: [] }));
    const out = await callAnthropicWithRetry(params, { client, maxRetries: 3 });
    expect((out as { id: string }).id).toBe("msg_1");
  });

  it("retries on 429 then succeeds", async () => {
    const client = fakeClient(async (n) => {
      if (n < 3) {
        throw new Anthropic.APIError(429, undefined, "rate limited", undefined);
      }
      return { id: "msg_ok", content: [] };
    });
    const out = await callAnthropicWithRetry(params, { client, maxRetries: 3, baseDelayMs: 1 });
    expect((out as { id: string }).id).toBe("msg_ok");
  });

  it("does not retry on 401", async () => {
    const client = fakeClient(async () => {
      throw new Anthropic.APIError(401, undefined, "unauthorized", undefined);
    });
    await expect(
      callAnthropicWithRetry(params, { client, maxRetries: 3, baseDelayMs: 1 }),
    ).rejects.toThrow(/unauthorized/);
  });

  it("retries on network error then throws after maxRetries", async () => {
    const client = fakeClient(async () => {
      throw new Error("fetch failed: ECONNRESET");
    });
    await expect(
      callAnthropicWithRetry(params, { client, maxRetries: 2, baseDelayMs: 1 }),
    ).rejects.toThrow(/ECONNRESET/);
  });

  it("retries on 5xx", async () => {
    const client = fakeClient(async (n) => {
      if (n === 1) throw new Anthropic.APIError(503, undefined, "service unavailable", undefined);
      return { id: "msg_recover", content: [] };
    });
    const out = await callAnthropicWithRetry(params, { client, maxRetries: 3, baseDelayMs: 1 });
    expect((out as { id: string }).id).toBe("msg_recover");
  });
});
