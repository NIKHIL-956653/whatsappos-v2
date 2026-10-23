import { resetEnvCache } from "@whatsappos/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/anthropic", () => ({ callAnthropicWithRetry: vi.fn() }));
vi.mock("../src/lib/cost", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/cost")>()),
  recordAnthropicCost: vi.fn(async () => undefined),
}));

import { callAnthropicWithRetry } from "../src/lib/anthropic";
import { recordAnthropicCost } from "../src/lib/cost";
import {
  type ThreadMessage,
  mergeTranslations,
  pickUntranslated,
  translateThread,
} from "../src/lib/translate-thread";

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

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(),
} as never;

function msg(over: Partial<ThreadMessage> & { id: string }): ThreadMessage {
  return {
    body: "مرحبا، أبحث عن شقة في المارينا",
    direction: "inbound",
    bodyAnonymized: false,
    translations: null,
    ...over,
  };
}

function toolReply(translations: Array<{ n: number; text: string }>) {
  return {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t1", name: "thread_translation", input: { translations } }],
    usage: { input_tokens: 400, output_tokens: 60 },
  } as never;
}

/** db stub that records UPDATE calls. */
function fakeDb() {
  const calls: unknown[] = [];
  return {
    calls,
    db: {
      execute: vi.fn(async (q: unknown) => {
        calls.push(q);
        return [];
      }),
    } as never,
  };
}

beforeEach(() => {
  for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
  resetEnvCache();
  vi.mocked(callAnthropicWithRetry).mockReset();
  vi.mocked(recordAnthropicCost).mockClear();
});
afterEach(() => {
  resetEnvCache();
});

describe("pickUntranslated", () => {
  it("skips messages already in the target script", () => {
    const msgs = [
      msg({ id: "a", body: "Hi, looking for a 2BR in Dubai Marina" }), // Latin → skip for en
      msg({ id: "b", body: "مرحبا، أبحث عن شقة" }), // Arabic → translate to en
    ];
    expect(pickUntranslated(msgs, "en").map((m) => m.id)).toEqual(["b"]);
    expect(pickUntranslated(msgs, "ar").map((m) => m.id)).toEqual(["a"]);
  });

  it("skips cached, anonymized, system, and empty messages", () => {
    const msgs = [
      msg({ id: "cached", translations: { en: "Hello" } }),
      msg({ id: "anon", bodyAnonymized: true }),
      msg({ id: "sys", direction: "system" }),
      msg({ id: "empty", body: "   " }),
      msg({ id: "todo" }),
    ];
    expect(pickUntranslated(msgs, "en").map((m) => m.id)).toEqual(["todo"]);
  });

  it("translates Hindi into Arabic for an Arabic operator", () => {
    const msgs = [msg({ id: "hi", body: "मुझे मरीना में फ्लैट चाहिए" })];
    expect(pickUntranslated(msgs, "ar").map((m) => m.id)).toEqual(["hi"]);
    expect(pickUntranslated(msgs, "en").map((m) => m.id)).toEqual(["hi"]);
  });
});

describe("mergeTranslations", () => {
  it("combines cached translations with fresh ones (fresh wins)", () => {
    const msgs = [
      msg({ id: "a", translations: { en: "cached A" } }),
      msg({ id: "b", translations: { ar: "wrong language" } }),
      msg({ id: "c" }),
    ];
    const out = mergeTranslations(msgs, "en", { c: "fresh C", a: "fresh A" });
    expect(out).toEqual({ a: "fresh A", c: "fresh C" });
  });
});

describe("translateThread", () => {
  it("makes no model call when everything is cached or same-script", async () => {
    const { db } = fakeDb();
    const out = await translateThread(db, log, {
      brokerageId: "br1",
      conversationId: "cv1",
      messages: [
        msg({ id: "a", body: "Hello there" }),
        msg({ id: "b", translations: { en: "Hi" } }),
      ],
      target: "en",
    });
    expect(out).toEqual({});
    expect(callAnthropicWithRetry).not.toHaveBeenCalled();
  });

  it("translates, caches per message, and records cost", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValueOnce(
      toolReply([
        { n: 1, text: "Hello, I'm looking for an apartment in the Marina" },
        { n: 2, text: "Budget is 2.5 million" },
      ]),
    );
    const { db, calls } = fakeDb();
    const out = await translateThread(db, log, {
      brokerageId: "br1",
      conversationId: "cv1",
      messages: [
        msg({ id: "m1", body: "مرحبا، أبحث عن شقة في المارينا" }),
        msg({ id: "m2", body: "الميزانية ٢٫٥ مليون", direction: "outbound" }),
      ],
      target: "en",
    });
    expect(out).toEqual({
      m1: "Hello, I'm looking for an apartment in the Marina",
      m2: "Budget is 2.5 million",
    });
    expect(calls).toHaveLength(2); // one cache UPDATE per message
    expect(recordAnthropicCost).toHaveBeenCalledTimes(1);
    // The model sees role-labelled numbered lines.
    const req = vi.mocked(callAnthropicWithRetry).mock.calls[0]?.[0] as {
      messages: Array<{ content: string }>;
      tool_choice: { name: string };
    };
    expect(req.messages[0]?.content).toContain("1. [lead]");
    expect(req.messages[0]?.content).toContain("2. [agent]");
    expect(req.tool_choice.name).toBe("thread_translation");
  });

  it("fails open: a model error returns {} and never throws", async () => {
    vi.mocked(callAnthropicWithRetry).mockRejectedValueOnce(new Error("overloaded"));
    const { db, calls } = fakeDb();
    const out = await translateThread(db, log, {
      brokerageId: "br1",
      conversationId: "cv1",
      messages: [msg({ id: "m1" })],
      target: "en",
    });
    expect(out).toEqual({});
    expect(calls).toHaveLength(0);
  });

  it("ignores out-of-range or empty items from the model", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValueOnce(
      toolReply([
        { n: 1, text: "Good one" },
        { n: 9, text: "No such message" },
        { n: 1, text: "" },
      ]),
    );
    const { db } = fakeDb();
    const out = await translateThread(db, log, {
      brokerageId: "br1",
      conversationId: "cv1",
      messages: [msg({ id: "m1" })],
      target: "en",
    });
    expect(out).toEqual({ m1: "Good one" });
  });

  it("keeps rendering when the cache write fails", async () => {
    vi.mocked(callAnthropicWithRetry).mockResolvedValueOnce(toolReply([{ n: 1, text: "Hello" }]));
    const db = { execute: vi.fn(async () => Promise.reject(new Error("db down"))) } as never;
    const out = await translateThread(db, log, {
      brokerageId: "br1",
      conversationId: "cv1",
      messages: [msg({ id: "m1" })],
      target: "en",
    });
    expect(out).toEqual({ m1: "Hello" });
  });
});
