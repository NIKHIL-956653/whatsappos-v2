import { type Database, sql } from "@whatsappos/db";
import { type Logger, QUEUE, redisConnectionFromUrl } from "@whatsappos/shared";
import { DelayedError, Worker } from "bullmq";
import { runAgent } from "../agent/run";
import { maybeRefreshConversationSummary } from "../agent/summary";
import { acquireConvLock } from "../lib/conv-lock";

/**
 * Optional interactive-reply context the inbound webhook captures when a
 * lead taps a Twilio quick-reply button or selects a list-picker item.
 * null on plain-text inbounds. Consumers (consent gate, listings/slot
 * pickers) branch directly on these structured IDs to skip free-text
 * classification.
 */
export interface InteractivePayload {
  buttonPayload: string | null;
  buttonText: string | null;
  listId: string | null;
  repliedToMessageSid: string | null;
}

export interface InboundJobData {
  conversationId: string;
  messageId: string;
  twilioSid: string;
  brokerageId: string;
  flushBatch?: boolean;
  interactive?: InteractivePayload | null;
  /** Times this job waited for a busy conversation (Phase 8). */
  lockRetries?: number;
}

export interface InboundWorkerOptions {
  db: Database;
  log: Logger;
  redisUrl: string;
  concurrency?: number;
}

/**
 * Multi-message debounce: jobs are skipped if either condition holds:
 *  (a) A NEWER inbound exists in this conversation — that job will produce
 *      one coherent reply covering this and any earlier rapid-fire messages.
 *  (b) A NEWER outbound exists since this inbound — the bot has already
 *      replied to a state that includes this inbound, so this job would
 *      duplicate, AND would generate a prompt where the conversation ends
 *      with an `assistant` turn (which Anthropic rejects with 400).
 */
async function isStaleInbound(
  db: Database,
  conversationId: string,
  messageId: string,
): Promise<boolean> {
  const rows = (await db.execute<{ stale: boolean }>(
    sql`
      SELECT EXISTS (
        SELECT 1
        FROM messages newer
        INNER JOIN messages self ON self.id = ${messageId}::uuid
        WHERE newer.conversation_id = ${conversationId}::uuid
          AND newer.sent_at > self.sent_at
          AND newer.direction IN ('inbound', 'outbound')
      ) AS stale
    `,
  )) as unknown as Array<{ stale: boolean }>;
  return rows[0]?.stale === true;
}

/** A reply takes ~5–25s; 30 × 2s covers a slow one without spinning forever. */
const LOCK_RETRY_LIMIT = 30;
const LOCK_RETRY_DELAY_MS = 2_000;

export function startInboundWorker(opts: InboundWorkerOptions): Worker<InboundJobData> {
  const connection = redisConnectionFromUrl(opts.redisUrl);
  const worker = new Worker<InboundJobData>(
    QUEUE.inbound,
    async (job, token) => {
      const start = performance.now();
      opts.log.info("inbound job picked up", {
        conversation_id: job.data.conversationId,
        message_id: job.data.messageId,
      });
      if (await isStaleInbound(opts.db, job.data.conversationId, job.data.messageId)) {
        opts.log.info("inbound job skipped: newer inbound exists", {
          conversation_id: job.data.conversationId,
          message_id: job.data.messageId,
          elapsed_ms: Math.round(performance.now() - start),
        });
        return { kind: "silent", reason: "stale_inbound" };
      }
      // Acquire per-conversation lock to prevent duplicate-outbound race
      // when two jobs from the same conversation fire in parallel (saw
      // "Cash or mortgage?" sent twice in production 2026-05-10). The lock
      // serializes processing per conversation; concurrency across DIFFERENT
      // conversations still works.
      const lock = await acquireConvLock(job.data.conversationId, opts.log);
      if (!lock) {
        // Phase 8: dropping here lost messages — the running reply may not have
        // seen this one. Wait for it and re-check staleness instead.
        const retries = job.data.lockRetries ?? 0;
        if (retries < LOCK_RETRY_LIMIT && token) {
          await job.updateData({ ...job.data, lockRetries: retries + 1 });
          await job.moveToDelayed(Date.now() + LOCK_RETRY_DELAY_MS, token);
          opts.log.info("inbound job deferred: conversation busy", {
            conversation_id: job.data.conversationId,
            message_id: job.data.messageId,
            attempt: retries + 1,
          });
          throw new DelayedError();
        }
        opts.log.warn("inbound job dropped: conversation stayed busy", {
          conversation_id: job.data.conversationId,
          message_id: job.data.messageId,
          attempts: retries,
          elapsed_ms: Math.round(performance.now() - start),
        });
        return { kind: "silent", reason: "concurrent_processing" };
      }
      try {
        const result = await runAgent({
          db: opts.db,
          log: opts.log,
          conversationId: job.data.conversationId,
          messageId: job.data.messageId,
          interactive: job.data.interactive ?? null,
        });
        opts.log.info("inbound job done", {
          conversation_id: job.data.conversationId,
          message_id: job.data.messageId,
          result_kind: result.kind,
          elapsed_ms: Math.round(performance.now() - start),
        });
        // Rolling memory (Phase 5, F6) — after the reply, so it never sits
        // on the reply's latency. One COUNT when nothing is due.
        await refreshMemoryAfterTurn(opts.db, opts.log, job.data.conversationId);
        return result;
      } finally {
        await lock.release();
      }
    },
    {
      connection,
      concurrency: opts.concurrency ?? 4,
    },
  );

  worker.on("failed", (job, err) => {
    opts.log.error("inbound job failed", {
      job_id: job?.id,
      err: err instanceof Error ? err.message : String(err),
    });
  });

  return worker;
}

async function refreshMemoryAfterTurn(
  db: Database,
  log: Logger,
  conversationId: string,
): Promise<void> {
  try {
    const rows = (await db.execute(
      sql`SELECT brokerage_id FROM conversations WHERE id = ${conversationId}::uuid`,
    )) as unknown as Array<{ brokerage_id: string }>;
    const brokerageId = rows[0]?.brokerage_id;
    if (!brokerageId) return;
    await maybeRefreshConversationSummary(db, log, { conversationId, brokerageId });
  } catch (err) {
    log.warn("post-turn memory refresh failed", {
      conversation_id: conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
