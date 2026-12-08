import type { Logger } from "@whatsappos/shared";
import { matchesStop } from "@whatsappos/worker/agent/keywords";
import type { Redis } from "ioredis";
import RedisMock from "ioredis-mock";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type RateLimitConfig,
  checkRateLimit,
  checkWebhookRateLimits,
  phoneWindowKey,
  planInboundDispatch,
} from "../src/lib/rate-limit";

// ioredis-mock runs the limiter's Lua script in-process (fengari), so these
// tests exercise the exact script Upstash runs.
const redis: Redis = new RedisMock();
const T0 = 1_761_000_000_000;
const cfg: RateLimitConfig = { limit: 3, windowSeconds: 60 };

function fakeLog(): Logger & { warn: ReturnType<typeof vi.fn> } {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

beforeEach(async () => {
  await redis.flushall();
});

afterAll(() => {
  redis.disconnect();
});

describe("checkRateLimit", () => {
  it("allows up to the limit, counting each request", async () => {
    for (let i = 1; i <= 3; i++) {
      const r = await checkRateLimit(redis, "k", cfg, T0 + i);
      expect(r).toMatchObject({ allowed: true, current: i, retryAfterMs: 0 });
    }
  });

  it("rejects past the limit and says when the oldest entry frees a slot", async () => {
    await checkRateLimit(redis, "k", cfg, T0);
    await checkRateLimit(redis, "k", cfg, T0 + 10_000);
    await checkRateLimit(redis, "k", cfg, T0 + 20_000);
    const r = await checkRateLimit(redis, "k", cfg, T0 + 30_000);
    expect(r).toMatchObject({ allowed: false, current: 3, limit: 3 });
    // Oldest entry (T0) leaves the 60s window at T0 + 60s → 30s from now.
    expect(r.retryAfterMs).toBe(30_000);
  });

  it("does not record a rejected request", async () => {
    for (let i = 0; i < 5; i++) await checkRateLimit(redis, "k", cfg, T0 + i);
    expect(await redis.zcard("rl:twilio:k")).toBe(3);
  });

  it("slides: entries older than the window stop counting", async () => {
    for (let i = 0; i < 3; i++) await checkRateLimit(redis, "k", cfg, T0 + i);
    expect((await checkRateLimit(redis, "k", cfg, T0 + 59_999)).allowed).toBe(false);
    expect((await checkRateLimit(redis, "k", cfg, T0 + 60_001)).allowed).toBe(true);
  });

  it("keeps different keys independent", async () => {
    for (let i = 0; i < 3; i++) await checkRateLimit(redis, "a", cfg, T0);
    expect((await checkRateLimit(redis, "a", cfg, T0)).allowed).toBe(false);
    expect((await checkRateLimit(redis, "b", cfg, T0)).allowed).toBe(true);
  });

  it("is atomic: 50 concurrent requests against a limit of 10 admit exactly 10", async () => {
    const tenPerMinute: RateLimitConfig = { limit: 10, windowSeconds: 60 };
    const results = await Promise.all(
      Array.from({ length: 50 }, () => checkRateLimit(redis, "burst", tenPerMinute, T0)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(await redis.zcard("rl:twilio:burst")).toBe(10);
  });
});

describe("checkWebhookRateLimits", () => {
  const phoneLimits: RateLimitConfig = { limit: 2, windowSeconds: 60 };
  const brokerageLimits: RateLimitConfig = { limit: 3, windowSeconds: 60 };

  it("stops a noisy phone before it spends the brokerage budget", async () => {
    const args = { phone: "+971500000011", brokerageId: "b1", phoneLimits, brokerageLimits };
    await checkWebhookRateLimits(redis, { ...args, now: T0 });
    await checkWebhookRateLimits(redis, { ...args, now: T0 });
    const r = await checkWebhookRateLimits(redis, { ...args, now: T0 });
    expect(r).toMatchObject({ allowed: false, rejectedBy: "phone" });
    expect(await redis.zcard("rl:twilio:brokerage:b1")).toBe(2);
  });

  it("limits the brokerage across many phones", async () => {
    for (let i = 0; i < 3; i++) {
      const ok = await checkWebhookRateLimits(redis, {
        phone: `+97150000002${i}`,
        brokerageId: "b2",
        phoneLimits,
        brokerageLimits,
        now: T0,
      });
      expect(ok.allowed).toBe(true);
    }
    const r = await checkWebhookRateLimits(redis, {
      phone: "+971500000029",
      brokerageId: "b2",
      phoneLimits,
      brokerageLimits,
      now: T0,
    });
    expect(r).toMatchObject({ allowed: false, rejectedBy: "brokerage" });
  });

  it("never stores the raw phone number in Redis", async () => {
    await checkWebhookRateLimits(redis, { phone: "+971501234567", brokerageId: "b3", now: T0 });
    const keys = await redis.keys("rl:twilio:*");
    expect(keys).toContain(`rl:twilio:${phoneWindowKey("+971501234567")}`);
    expect(keys.join(" ")).not.toContain("971501234567");
  });
});

describe("planInboundDispatch", () => {
  const base = {
    phone: "+971500000040",
    brokerageId: "b4",
    debounceMs: 4_000,
    phoneLimits: { limit: 2, windowSeconds: 60 },
    brokerageLimits: { limit: 100, windowSeconds: 60 },
  };

  async function fillPhoneWindow(): Promise<void> {
    for (let i = 0; i < 2; i++) {
      await checkWebhookRateLimits(redis, { ...base, now: T0 });
    }
  }

  it("uses the normal debounce under the limit", async () => {
    const d = await planInboundDispatch({
      ...base,
      redis,
      log: fakeLog(),
      isOptOut: false,
      now: T0,
    });
    expect(d).toEqual({ delayMs: 4_000 });
  });

  it("defers — never drops — a message over the limit", async () => {
    await fillPhoneWindow();
    const d = await planInboundDispatch({
      ...base,
      redis,
      log: fakeLog(),
      isOptOut: false,
      now: T0 + 15_000,
    });
    // Window frees at T0 + 60s → the job waits 45s instead of 4s.
    expect(d).toEqual({ delayMs: 45_000, deferredBy: "phone", current: 2, limit: 2 });
  });

  it("never defers less than the normal debounce", async () => {
    await fillPhoneWindow();
    const d = await planInboundDispatch({
      ...base,
      redis,
      log: fakeLog(),
      isOptOut: false,
      now: T0 + 59_000,
    });
    expect(d.delayMs).toBe(4_000);
    expect(d.deferredBy).toBe("phone");
  });

  it.each([
    ["en", "please stop"],
    ["ar", "توقفوا عن الرسائل"],
    ["hi", "मैसेज भेजना बंद करो"],
  ])("[%s] an opt-out skips the limiter even when the window is full: %s", async (_l, text) => {
    await fillPhoneWindow();
    const before = await redis.zcard(`rl:twilio:${phoneWindowKey(base.phone)}`);
    const d = await planInboundDispatch({
      ...base,
      redis,
      log: fakeLog(),
      isOptOut: matchesStop(text),
      now: T0 + 1_000,
    });
    expect(d).toEqual({ delayMs: 4_000 });
    expect(await redis.zcard(`rl:twilio:${phoneWindowKey(base.phone)}`)).toBe(before);
  });

  it("does not treat a non-opt-out 'stop' as an opt-out", async () => {
    await fillPhoneWindow();
    const d = await planInboundDispatch({
      ...base,
      redis,
      log: fakeLog(),
      isOptOut: matchesStop("Can I stop by the office tomorrow?"),
      now: T0 + 1_000,
    });
    expect(d.deferredBy).toBe("phone");
  });

  it("skips limiting when no Redis is configured", async () => {
    const d = await planInboundDispatch({
      ...base,
      redis: undefined,
      log: fakeLog(),
      isOptOut: false,
    });
    expect(d).toEqual({ delayMs: 4_000 });
  });

  it("fails open with a warning when Redis errors", async () => {
    const log = fakeLog();
    const broken = { eval: () => Promise.reject(new Error("ECONNRESET")) } as unknown as Redis;
    const d = await planInboundDispatch({ ...base, redis: broken, log, isOptOut: false });
    expect(d).toEqual({ delayMs: 4_000 });
    expect(log.warn).toHaveBeenCalledWith(
      "rate limit check failed; using normal debounce",
      expect.objectContaining({ err: "ECONNRESET" }),
    );
  });

  it("fails open when Redis hangs instead of holding the webhook", async () => {
    const log = fakeLog();
    const hung = { eval: () => new Promise(() => {}) } as unknown as Redis;
    const started = Date.now();
    const d = await planInboundDispatch({
      ...base,
      redis: hung,
      log,
      isOptOut: false,
      timeoutMs: 50,
    });
    expect(d).toEqual({ delayMs: 4_000 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(log.warn).toHaveBeenCalledWith(
      "rate limit check failed; using normal debounce",
      expect.objectContaining({ err: "rate limit check timed out after 50ms" }),
    );
  });
});
