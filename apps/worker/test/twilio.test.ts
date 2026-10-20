import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTwilioClient, sendWhatsAppTwoPhase } from "../src/lib/twilio";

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

interface FakeRow {
  id: string;
  status: string;
  twilioSid: string | null;
}

function fakeDb() {
  const rows: FakeRow[] = [];
  let nextId = 1;
  const calls: { kind: string; values?: unknown; sets?: unknown }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal Drizzle facsimile for unit test
  const db: any = {
    rows,
    calls,
    insert: () => ({
      values: (values: Partial<FakeRow>) => ({
        returning: async () => {
          const id = `m_${nextId++}`;
          const row: FakeRow = { id, status: values.status ?? "sent", twilioSid: null };
          rows.push(row);
          calls.push({ kind: "insert", values });
          return [{ id }];
        },
      }),
    }),
    update: () => ({
      set: (sets: Partial<FakeRow>) => ({
        where: async () => {
          const r = rows[rows.length - 1];
          if (r) Object.assign(r, sets);
          calls.push({ kind: "update", sets });
        },
      }),
    }),
  };
  return db;
}

function fakeTwilio(handler: () => Promise<{ sid: string }>) {
  return {
    messages: {
      create: () => handler(),
    },
  } as never;
}

describe("sendWhatsAppTwoPhase", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
    resetTwilioClient();
  });
  afterEach(() => vi.restoreAllMocks());

  it("happy path: pending → sent with sid", async () => {
    const db = fakeDb();
    const client = fakeTwilio(async () => ({ sid: "SMabc123" }));
    const out = await sendWhatsAppTwoPhase(db, {
      conversationId: "c1",
      toPhone: "+971500000000",
      body: "hello",
      client,
    });
    expect(out.twilioSid).toBe("SMabc123");
    expect(db.rows[0]).toEqual({ id: out.messageId, status: "sent", twilioSid: "SMabc123" });
    // First call inserts pending, then update flips to sent.
    expect(db.calls[0]?.kind).toBe("insert");
    expect((db.calls[0]?.values as { status: string }).status).toBe("pending");
    expect(db.calls.at(-1)?.kind).toBe("update");
  });

  it("twilio failure flips status to failed and rethrows", async () => {
    const db = fakeDb();
    const client = fakeTwilio(async () => {
      throw new Error("twilio 500 internal");
    });
    await expect(
      sendWhatsAppTwoPhase(db, {
        conversationId: "c1",
        toPhone: "+971500000000",
        body: "hello",
        client,
      }),
    ).rejects.toThrow(/twilio 500/);
    expect(db.rows[0]?.status).toBe("failed");
    expect(db.rows[0]?.twilioSid).toBeNull();
  });

  it("kind:'media' sends mediaUrl + body to Twilio and persists media_urls + media_filename", async () => {
    const db = fakeDb();
    let calledParams: { body?: string; mediaUrl?: string[]; to?: string } | undefined;
    const client = {
      messages: {
        create: async (params: { body?: string; mediaUrl?: string[]; to?: string }) => {
          calledParams = params;
          return { sid: "SMmedia1" };
        },
      },
    } as never;

    const out = await sendWhatsAppTwoPhase(db, {
      conversationId: "c1",
      toPhone: "+971500000000",
      content: {
        kind: "media",
        body: "Marina Shores by Emaar — 1BR/2BR/3BR from AED 1.7M.",
        mediaUrl: "https://example.com/brochure.pdf",
        mediaFilename: "Marina-Shores.pdf",
      },
      client,
    });

    expect(out.twilioSid).toBe("SMmedia1");
    expect(calledParams?.body).toBe("Marina Shores by Emaar — 1BR/2BR/3BR from AED 1.7M.");
    expect(calledParams?.mediaUrl).toEqual(["https://example.com/brochure.pdf"]);
    expect(calledParams?.to).toBe("whatsapp:+971500000000");

    const insertCall = db.calls.find((c: { kind: string }) => c.kind === "insert");
    const values = insertCall?.values as {
      body: string;
      mediaUrls: string[] | null;
      mediaFilename: string | null;
    };
    expect(values.body).toBe("Marina Shores by Emaar — 1BR/2BR/3BR from AED 1.7M.");
    expect(values.mediaUrls).toEqual(["https://example.com/brochure.pdf"]);
    expect(values.mediaFilename).toBe("Marina-Shores.pdf");
  });

  it("kind:'media' under CHAT_DEV_MODE skips Twilio but still persists media_urls", async () => {
    const db = fakeDb();
    let twilioCalled = false;
    const client = {
      messages: {
        create: async () => {
          twilioCalled = true;
          return { sid: "should-not-be-used" };
        },
      },
    } as never;

    const prev = process.env.CHAT_DEV_MODE;
    process.env.CHAT_DEV_MODE = "1";
    try {
      const out = await sendWhatsAppTwoPhase(db, {
        conversationId: "c1",
        toPhone: "+971500000000",
        content: {
          kind: "media",
          body: "caption",
          mediaUrl: "https://example.com/x.pdf",
          mediaFilename: "x.pdf",
        },
        client,
      });
      expect(twilioCalled).toBe(false);
      expect(out.twilioSid).toMatch(/^chat-dev-out-/);
    } finally {
      if (prev === undefined) process.env.CHAT_DEV_MODE = undefined;
      else process.env.CHAT_DEV_MODE = prev;
    }

    const insertCall = db.calls.find((c: { kind: string }) => c.kind === "insert");
    const values = insertCall?.values as {
      mediaUrls: string[] | null;
      mediaFilename: string | null;
    };
    expect(values.mediaUrls).toEqual(["https://example.com/x.pdf"]);
    expect(values.mediaFilename).toBe("x.pdf");
  });

  it("normalizes a bare phone to whatsapp: prefix", async () => {
    const db = fakeDb();
    let calledTo: string | undefined;
    const client = {
      messages: {
        create: async (params: { to: string }) => {
          calledTo = params.to;
          return { sid: "SMx" };
        },
      },
    } as never;
    await sendWhatsAppTwoPhase(db, {
      conversationId: "c1",
      toPhone: "+971500000000",
      body: "hi",
      client,
    });
    expect(calledTo).toBe("whatsapp:+971500000000");
  });
});
