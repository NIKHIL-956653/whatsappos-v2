import type { Database } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { recoverPendingOutbound } from "../lib/twilio";

export interface PendingRecoveryRunnerOptions {
  db: Database;
  log: Logger;
  /** Tick cadence in ms. Default 60_000 (60s). */
  intervalMs?: number;
  /** Stale threshold passed to recoverPendingOutbound. Default 60_000. */
  staleAfterMs?: number;
}

/**
 * Starts a setInterval-based pending-outbound recovery cron. Returns a stop
 * function. We don't use BullMQ for this — it's a simple sweep against a
 * partial index (messages_pending_idx) and runs in the worker process. If the
 * worker dies, restarting it picks up where it left off via the same index.
 */
export function startPendingRecoveryRunner(opts: PendingRecoveryRunnerOptions): () => void {
  const intervalMs = opts.intervalMs ?? 60_000;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const result = await recoverPendingOutbound(opts.db, {
        staleAfterMs: opts.staleAfterMs,
        log: opts.log,
      });
      if (result.inspected > 0) {
        opts.log.info("pending recovery tick", {
          inspected: result.inspected,
          recovered: result.recovered,
          failed: result.failed,
        });
      }
    } catch (err) {
      opts.log.error("pending recovery crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}
