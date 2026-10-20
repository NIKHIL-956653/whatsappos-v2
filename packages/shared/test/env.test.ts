import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/env";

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

describe("parseEnv", () => {
  it("parses a valid env with defaults", () => {
    const env = parseEnv(baseEnv as NodeJS.ProcessEnv);
    expect(env.NODE_ENV).toBe("development");
    expect(env.PORT).toBe(8080);
    expect(env.DEFAULT_DAILY_ANTHROPIC_SPEND_CAP_USD).toBe(10);
    expect(env.DEFAULT_PER_CONVERSATION_HOURLY_COST_CAP_USD).toBe(1);
    expect(env.ANTHROPIC_MODEL_BRAIN).toBe("claude-sonnet-4-6");
    expect(env.ANTHROPIC_MODEL_CLASSIFIER).toBe("claude-haiku-4-5");
    expect(env.OPENAI_EMBEDDING_MODEL).toBe("text-embedding-3-small");
  });

  it("rejects missing required keys", () => {
    expect(() =>
      parseEnv({ ...baseEnv, ANTHROPIC_API_KEY: undefined } as NodeJS.ProcessEnv),
    ).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("rejects malformed Anthropic key", () => {
    expect(() =>
      parseEnv({ ...baseEnv, ANTHROPIC_API_KEY: "wrong-prefix" } as NodeJS.ProcessEnv),
    ).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("rejects non-TLS redis url", () => {
    expect(() =>
      parseEnv({ ...baseEnv, REDIS_URL: "redis://h:6379" } as NodeJS.ProcessEnv),
    ).toThrow(/REDIS_URL/);
  });

  it("coerces cost caps from strings", () => {
    const env = parseEnv({
      ...baseEnv,
      DEFAULT_DAILY_ANTHROPIC_SPEND_CAP_USD: "25.5",
      DEFAULT_PER_CONVERSATION_HOURLY_COST_CAP_USD: "0.5",
    } as NodeJS.ProcessEnv);
    expect(env.DEFAULT_DAILY_ANTHROPIC_SPEND_CAP_USD).toBe(25.5);
    expect(env.DEFAULT_PER_CONVERSATION_HOURLY_COST_CAP_USD).toBe(0.5);
  });
});
