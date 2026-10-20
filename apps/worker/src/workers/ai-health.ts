import { type Database, brokerages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import { writeAudit } from "../lib/audit";
import { captureEvent } from "../lib/posthog";

/**
 * 60s ai-health cron: when a brokerage has ai_paused=true with
 * reason='anthropic_outage' (or 'daily_spend_cap_hit' if cap_hit, but that
 * is intentionally NOT auto-recovered — the cap is a hard limit and Sai
 * should review). Tries a single cheap Haiku call. On success, flips
 * ai_paused back to false and writes an audit_log row + posthog event.
 *
 * Daily-spend-cap and per-conversation-cap pauses are NOT auto-recovered:
 * they require Sai to manually unblock once the budget resets at midnight
 * UTC (or whatever fiscal day is being used).
 */
export interface AiHealthRunnerOptions {
  db: Database;
  log: Logger;
  intervalMs?: number;
}

export function startAiHealthRunner(opts: AiHealthRunnerOptions): () => void {
  const intervalMs = opts.intervalMs ?? 60_000;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runOnce(opts.db, opts.log);
    } catch (err) {
      opts.log.error("ai-health tick crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}

async function runOnce(db: Database, log: Logger): Promise<void> {
  const env = getEnv();
  const paused = await db
    .select({
      id: brokerages.id,
      reason: brokerages.aiPausedReason,
      pausedAt: brokerages.aiPausedAt,
    })
    .from(brokerages)
    .where(
      sql`${brokerages.aiPaused} = true AND ${brokerages.aiPausedReason} = 'anthropic_outage'`,
    );
  if (paused.length === 0) return;

  for (const row of paused) {
    log.info("ai-health: probing anthropic", { brokerage_id: row.id });
    try {
      await callAnthropicWithRetry(
        {
          model: env.ANTHROPIC_MODEL_CLASSIFIER,
          max_tokens: 4,
          messages: [{ role: "user", content: "ping" }],
        },
        { log, maxRetries: 0 },
      );
      // Probe ok — recover.
      await db
        .update(brokerages)
        .set({ aiPaused: false, aiPausedReason: null, aiPausedAt: null })
        .where(sql`${brokerages.id} = ${row.id}`);
      await writeAudit(db, {
        brokerageId: row.id,
        eventType: "ai_resumed",
        actor: "system",
        metadata: { recovered_from: row.reason ?? "unknown" },
      });
      captureEvent({
        brokerageId: row.id,
        event: "outage_recovered",
        properties: { reason: row.reason ?? "unknown" },
        log,
      });
      log.info("ai-health: recovered", { brokerage_id: row.id });
    } catch (err) {
      log.warn("ai-health: probe still failing", {
        brokerage_id: row.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
