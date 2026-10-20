import { resetEnvCache } from "@whatsappos/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The model call is replaced; cost.ts keeps its real usageFromResponse but
// recordAnthropicCost becomes a spy so no DB is needed.
vi.mock("../src/lib/anthropic", () => ({ callAnthropicWithRetry: vi.fn() }));
vi.mock("../src/lib/cost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cost")>()),
  recordAnthropicCost: vi.fn(async () => undefined),
}));

import { classifySpam } from "../src/agent/classifiers";
import { callAnthropicWithRetry } from "../src/lib/anthropic";
import { recordAnthropicCost } from "../src/lib/cost";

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

function haikuReply(json: string) {
  return {
    content: [{ type: "text", text: json }],
    usage: {
      input_tokens: 120,
      output_tokens: 9,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  } as never;
}

// biome-ignore lint/suspicious/noExplicitAny: placeholder db handle — recordAnthropicCost is mocked
const db: any = {};
const cost = { db, brokerageId: "b1", conversationId: "c1" };

describe("classifiers — cost accounting (Phase 0)", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
    resetEnvCache();
    vi.clearAllMocks();
  });
  afterEach(() => vi.restoreAllMocks());

  it("records the call against the conversation when a cost context is given", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValue(
      haikuReply('{"spam":true,"kind":"crypto"}'),
    );

    const out = await classifySpam("Get rich with $BUTT coin", { cost });

    expect(out).toEqual({ spam: true, kind: "crypto" });
    expect(recordAnthropicCost).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordAnthropicCost).mock.calls[0]?.[1]).toEqual({
      brokerageId: "b1",
      conversationId: "c1",
      model: "claude-haiku-4-5",
      inputTokens: 120,
      outputTokens: 9,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    });
  });

  it("records nothing when no cost context is given (test-only path)", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValue(haikuReply('{"spam":false,"kind":null}'));

    await classifySpam("Hi, looking for a 2BR in Marina", {});

    expect(recordAnthropicCost).not.toHaveBeenCalled();
  });

  it("never lets a failed cost write change the classification", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValue(
      haikuReply('{"spam":true,"kind":"romance"}'),
    );
    vi.mocked(recordAnthropicCost).mockRejectedValueOnce(new Error("db down"));
    const warn = vi.fn();

    const out = await classifySpam("Hi handsome, want to chat?", {
      cost,
      log: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });

    // Had the error escaped, classifySpam's own catch would have returned the
    // SAFE default {spam:false} and silently skipped the check.
    expect(out).toEqual({ spam: true, kind: "romance" });
    expect(warn).toHaveBeenCalledWith("classifier cost record failed", { err: "db down" });
  });
});
