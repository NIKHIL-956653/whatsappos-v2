import { createHash } from "node:crypto";
import type { Logger } from "@whatsappos/shared";
import type { Redis } from "ioredis";

/**
 * Sliding-window limits for the Twilio webhook (Phase 8).
 *
 * A limited inbound is DEFERRED, never dropped. Twilio's default webhook
 * retry policy only covers connection failures, so answering 4xx would lose
 * the message for good — a STOP included. The route persists every inbound
 * and only pushes its worker job back until the window has room. Every
 * inbound must keep a job: the worker skips a job when a newer inbound
 * exists, trusting the newest job to reply for the whole burst.
 *
 * One Lua script prunes, counts, conditionally adds and sets expiry, so two
 * concurrent requests can't both take the last slot.
 */

export interface RateLimitConfig {
  limit: number;
  windowSeconds: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** Requests in the window, counting this one when allowed. */
  current: number;
  limit: number;
  /** When rejected: ms until the oldest entry leaves the window. 0 when allowed. */
  retryAfterMs: number;
}

/** 30/min is far past human typing; the 4s debounce already absorbs normal double-texts. */
export const DEFAULT_PHONE_LIMIT: RateLimitConfig = { limit: 30, windowSeconds: 60 };
/** 200 distinct inbounds/min for one brokerage is a storm or a replay, not a sales day. */
export const DEFAULT_BROKERAGE_LIMIT: RateLimitConfig = { limit: 200, windowSeconds: 60 };
/** Upper bound on the limiter's Redis round trips before the webhook gives up on it. */
export const DEFAULT_LIMITER_TIMEOUT_MS = 1_000;

const KEY_PREFIX = "rl:twilio:";

// KEYS[1] window key · ARGV: now ms, window start ms, limit, member, key ttl ms
const SLIDING_WINDOW_LUA = `
redis.call("ZREMRANGEBYSCORE", KEYS[1], "-inf", ARGV[2])
local count = redis.call("ZCARD", KEYS[1])
if count < tonumber(ARGV[3]) then
  redis.call("ZADD", KEYS[1], ARGV[1], ARGV[4])
  redis.call("PEXPIRE", KEYS[1], ARGV[5])
  return {1, count + 1, "0"}
end
local oldest = redis.call("ZRANGE", KEYS[1], 0, 0, "WITHSCORES")
return {0, count, oldest[2] or "0"}
`;

/**
 * Check one window and record the request if it fits. A rejected request is
 * not recorded, so it doesn't extend its own penalty.
 */
export async function checkRateLimit(
  redis: Redis,
  key: string,
  config: RateLimitConfig,
  now: number = Date.now(),
): Promise<RateLimitResult> {
  const windowMs = config.windowSeconds * 1000;
  // Unique per request so two hits in the same millisecond are two entries.
  const member = `${now}:${Math.random().toString(36).slice(2, 10)}`;
  const reply = await redis.eval(
    SLIDING_WINDOW_LUA,
    1,
    `${KEY_PREFIX}${key}`,
    now,
    now - windowMs,
    config.limit,
    member,
    windowMs + 1_000,
  );
  if (!Array.isArray(reply) || reply.length < 3) {
    throw new Error("rate limit script returned an unexpected reply");
  }
  const current = Number(reply[1]);
  if (Number(reply[0]) === 1) {
    return { allowed: true, current, limit: config.limit, retryAfterMs: 0 };
  }
  const oldest = Number(reply[2]);
  const retryAfterMs = oldest > 0 ? Math.max(1, oldest + windowMs - now) : windowMs;
  return { allowed: false, current, limit: config.limit, retryAfterMs };
}

/** Redis key for a phone's window. Hashed so lead numbers never sit in Redis. */
export function phoneWindowKey(phone: string): string {
  return `phone:${createHash("sha256").update(phone).digest("hex").slice(0, 32)}`;
}

export interface WebhookRateLimitResult {
  allowed: boolean;
  rejectedBy?: "phone" | "brokerage";
  result: RateLimitResult;
}

/**
 * Per-phone, then per-brokerage. The phone check runs first so one noisy
 * number is stopped before it spends the brokerage's budget.
 */
export async function checkWebhookRateLimits(
  redis: Redis,
  args: {
    phone: string;
    brokerageId: string;
    phoneLimits?: RateLimitConfig;
    brokerageLimits?: RateLimitConfig;
    now?: number;
  },
): Promise<WebhookRateLimitResult> {
  const now = args.now ?? Date.now();
  const phone = await checkRateLimit(
    redis,
    phoneWindowKey(args.phone),
    args.phoneLimits ?? DEFAULT_PHONE_LIMIT,
    now,
  );
  if (!phone.allowed) return { allowed: false, rejectedBy: "phone", result: phone };

  const brokerage = await checkRateLimit(
    redis,
    `brokerage:${args.brokerageId}`,
    args.brokerageLimits ?? DEFAULT_BROKERAGE_LIMIT,
    now,
  );
  if (!brokerage.allowed) return { allowed: false, rejectedBy: "brokerage", result: brokerage };
  return { allowed: true, result: brokerage };
}

export interface InboundDispatch {
  /** Delay before the worker job fires. */
  delayMs: number;
  /** Set when a limit pushed the job past the normal debounce. */
  deferredBy?: "phone" | "brokerage";
  /** Window state behind a deferral, for logs. */
  current?: number;
  limit?: number;
}

/**
 * When should the worker pick this inbound up? There is no "drop" answer
 * (see the file header). Opt-outs skip the limiter so STOP is honoured at
 * normal speed. A missing, slow or failing Redis falls back to the normal
 * debounce — a limiter outage must not hold up or lose an inbound.
 */
export async function planInboundDispatch(args: {
  redis: Redis | undefined;
  log: Logger;
  phone: string;
  brokerageId: string;
  isOptOut: boolean;
  debounceMs: number;
  phoneLimits?: RateLimitConfig;
  brokerageLimits?: RateLimitConfig;
  timeoutMs?: number;
  now?: number;
}): Promise<InboundDispatch> {
  if (!args.redis || args.isOptOut) return { delayMs: args.debounceMs };
  try {
    const rl = await withTimeout(
      checkWebhookRateLimits(args.redis, args),
      args.timeoutMs ?? DEFAULT_LIMITER_TIMEOUT_MS,
    );
    if (rl.allowed) return { delayMs: args.debounceMs };
    return {
      delayMs: Math.max(args.debounceMs, rl.result.retryAfterMs),
      deferredBy: rl.rejectedBy,
      current: rl.result.current,
      limit: rl.result.limit,
    };
  } catch (err) {
    args.log.warn("rate limit check failed; using normal debounce", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { delayMs: args.debounceMs };
  }
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`rate limit check timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
