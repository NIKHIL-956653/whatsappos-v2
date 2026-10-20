import { type Logger, getEnv } from "@whatsappos/shared";
import IORedis, { type Redis } from "ioredis";

/**
 * Per-conversation Redis lock — prevents two BullMQ workers from running
 * the agent loop on the same conversation in parallel, which was causing
 * duplicate outbound bot replies (saw "Cash or mortgage?" sent twice in
 * production 2026-05-10).
 *
 * The stale-inbound DB check catches the SEQUENTIAL case (one job done →
 * next one starts → sees newer outbound → skips). It can't catch the
 * SIMULTANEOUS case: two jobs both pass the stale check before either
 * has persisted its outbound, both run Sonnet, both send.
 *
 * This lock serializes per-conversation processing. TTL of 60s is well
 * above the longest observed agent loop (~25s); the lock auto-expires
 * if a worker crashes mid-process.
 */

let cachedRedis: Redis | undefined;

function getRedis(): Redis {
  if (!cachedRedis) {
    const env = getEnv();
    cachedRedis = new IORedis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      // Same TLS config as the BullMQ connection — Upstash requires it.
      tls: env.REDIS_URL.startsWith("rediss://") ? {} : undefined,
    });
  }
  return cachedRedis;
}

export function resetConvLockClient(): void {
  cachedRedis?.disconnect();
  cachedRedis = undefined;
}

export interface ConvLock {
  /** Releases the lock. Idempotent — safe to call multiple times. */
  release(): Promise<void>;
}

const LOCK_TTL_SECONDS = 60;

/**
 * Acquire a per-conversation lock. Returns null if another worker already
 * holds it (caller should skip silently — the in-flight worker will reply).
 * Otherwise returns a handle whose `release()` must be called when done.
 */
export async function acquireConvLock(
  conversationId: string,
  log?: Logger,
): Promise<ConvLock | null> {
  const redis = getRedis();
  const key = `conv-lock:${conversationId}`;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
  try {
    // SET key value NX EX 60 — atomic acquire-with-expiry
    const result = await redis.set(key, token, "EX", LOCK_TTL_SECONDS, "NX");
    if (result !== "OK") {
      log?.info("conv-lock: contention, skipping", { conversation_id: conversationId });
      return null;
    }
    return {
      async release() {
        // Only delete if WE still own the lock — guards against deleting
        // a lock that's been re-acquired by someone else after our TTL.
        const script = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
        try {
          await redis.eval(script, 1, key, token);
        } catch (err) {
          log?.warn("conv-lock: release failed", {
            conversation_id: conversationId,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      },
    };
  } catch (err) {
    // Fail-open: if Redis is unreachable, run anyway. Better to risk a rare
    // duplicate than to drop all messages while Redis is hiccuping.
    log?.warn("conv-lock: redis error, proceeding without lock", {
      conversation_id: conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { async release() {} };
  }
}
