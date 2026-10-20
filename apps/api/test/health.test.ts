import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

describe("/health", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) {
      process.env[k] = v;
    }
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 200 with db latency when DB ping succeeds", async () => {
    vi.doMock("@whatsappos/db", () => ({
      sql: (strings: TemplateStringsArray) => ({ raw: strings.join("") }),
      createDb: () => ({
        execute: async () => ({ rows: [{ "?column?": 1 }] }),
      }),
    }));

    const { healthRoute } = await import("../src/routes/health");
    const res = await healthRoute.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; db_latency_ms: number };
    expect(body.status).toBe("ok");
    expect(typeof body.db_latency_ms).toBe("number");
  });

  it("returns 503 when DB ping fails", async () => {
    vi.doMock("@whatsappos/db", () => ({
      sql: (strings: TemplateStringsArray) => ({ raw: strings.join("") }),
      createDb: () => ({
        execute: async () => {
          throw new Error("connection refused");
        },
      }),
    }));

    const { healthRoute } = await import("../src/routes/health");
    const res = await healthRoute.request("/health");
    expect(res.status).toBe(503);
    const body = (await res.json()) as { status: string; error: string };
    expect(body.status).toBe("degraded");
    expect(body.error).toContain("connection refused");
  });
});
