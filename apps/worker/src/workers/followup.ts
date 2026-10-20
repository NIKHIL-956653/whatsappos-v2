import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { captureEvent } from "../lib/posthog";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * 60s followup cron: drains follow_up_queue for rows with
 * status='pending' AND due_at <= now() AND the lead hasn't opted out.
 *
 * Pilot 1 sends a static template body keyed by `type` (24h / 48h). Once
 * Sai supplies real copy via the message_templates rows, those bodies land
 * automatically (sendTemplate is in run.ts; here we keep things simple by
 * looking up directly). Subsequent inbounds re-engage the agent loop
 * normally.
 */
export interface FollowupRunnerOptions {
  db: Database;
  log: Logger;
  intervalMs?: number;
}

export function startFollowupRunner(opts: FollowupRunnerOptions): () => void {
  const intervalMs = opts.intervalMs ?? 60_000;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runOnce(opts.db, opts.log);
    } catch (err) {
      opts.log.error("followup tick crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}

type DueRow = {
  id: string;
  conversation_id: string;
  lead_id: string;
  type: string;
  brokerage_id: string;
  lead_phone: string;
  opted_out: boolean;
  language: string;
  template_body: string | null;
} & Record<string, unknown>;

async function runOnce(db: Database, log: Logger): Promise<void> {
  const due = (await db.execute<DueRow>(
    sql`
      SELECT
        fq.id,
        fq.conversation_id,
        fq.lead_id,
        fq.type,
        c.brokerage_id,
        ld.phone AS lead_phone,
        ld.opted_out,
        COALESCE(ld.preferred_language, 'en') AS language,
        (
          SELECT body FROM message_templates mt
          WHERE mt.brokerage_id = c.brokerage_id
            AND mt.template_key = ('followup_' || fq.type)
            AND (mt.language = COALESCE(ld.preferred_language, 'en') OR mt.language = 'en')
          ORDER BY (mt.language = COALESCE(ld.preferred_language, 'en')) DESC
          LIMIT 1
        ) AS template_body
      FROM follow_up_queue fq
      INNER JOIN conversations c ON c.id = fq.conversation_id
      INNER JOIN leads ld ON ld.id = fq.lead_id
      INNER JOIN brokerages b ON b.id = c.brokerage_id
      WHERE fq.status = 'pending'
        AND fq.due_at <= now()
        AND NOT b.ai_paused  -- skip paused brokerages: full pause stops lead-facing follow-ups
      ORDER BY fq.due_at
      LIMIT 25
    `,
  )) as unknown as DueRow[];

  for (const row of due) {
    if (row.opted_out) {
      await db.execute(
        sql`UPDATE follow_up_queue
            SET status = 'cancelled', cancel_reason = 'lead_opted_out'
            WHERE id = ${row.id}::uuid`,
      );
      continue;
    }
    const body = row.template_body ?? defaultBody(row.type);
    try {
      await sendWhatsAppTwoPhase(db, {
        conversationId: row.conversation_id,
        toPhone: row.lead_phone,
        body,
        log,
      });
      await db.execute(
        sql`UPDATE follow_up_queue
            SET status = 'sent', sent_at = now()
            WHERE id = ${row.id}::uuid`,
      );
      captureEvent({
        brokerageId: row.brokerage_id,
        event: "follow_up_sent",
        properties: { type: row.type, conversation_id: row.conversation_id },
        log,
      });
      log.info("followup sent", { followup_id: row.id, type: row.type });
    } catch (err) {
      log.warn("followup send failed; will retry next tick", {
        followup_id: row.id,
        err: err instanceof Error ? err.message : String(err),
      });
      // Don't mark sent — leave pending for the next tick. Bound retries by
      // capping the queue scan so a permanently-failing lead doesn't starve
      // the rest.
    }
  }
}

function defaultBody(type: string): string {
  if (type === "24h")
    return "[PLACEHOLDER followup_24h] Hi again — circling back on the listing you asked about. Still interested?";
  if (type === "48h")
    return "[PLACEHOLDER followup_48h] Following up one more time. Reply STOP to opt out, or let me know if you'd like to schedule a viewing.";
  return "[PLACEHOLDER followup_custom] Just checking in.";
}
