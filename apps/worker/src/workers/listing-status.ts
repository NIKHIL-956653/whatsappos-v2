import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * 60s listing-status cron (product-design.md §2 G31):
 *
 * For listings whose status changed from active → sold/reserved/off_market
 * recently AND have not yet been processed (no listing_status_changes row),
 * find conversations that mentioned that listing in the last 14 days, send
 * a notification to each lead, cancel pending viewings, and write the
 * listing_status_changes audit row so we don't re-process.
 *
 * Idempotency: the (listing_id, changed_at) pair is the natural key —
 * we insert listing_status_changes BEFORE notifying so a crash mid-flight
 * doesn't double-send. If the insert succeeds and the Twilio send fails,
 * the recovery cron handles the pending outbound.
 */

export interface ListingStatusRunnerOptions {
  db: Database;
  log: Logger;
  intervalMs?: number;
}

export function startListingStatusRunner(opts: ListingStatusRunnerOptions): () => void {
  const intervalMs = opts.intervalMs ?? 60_000;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runOnce(opts.db, opts.log);
    } catch (err) {
      opts.log.error("listing-status tick crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}

type ChangedRow = {
  listing_id: string;
  brokerage_id: string;
  title: string;
  area: string;
  status: string;
  status_changed_at: Date;
} & Record<string, unknown>;

type AffectedRow = {
  conversation_id: string;
  lead_id: string;
  lead_phone: string;
} & Record<string, unknown>;

async function runOnce(db: Database, log: Logger): Promise<void> {
  // Find listings whose status flipped to non-active recently and don't yet
  // have a listing_status_changes row for the current change.
  const changed = (await db.execute<ChangedRow>(
    sql`
      SELECT
        l.id AS listing_id,
        l.brokerage_id,
        l.title,
        l.area,
        l.status,
        l.status_changed_at
      FROM listings l
      INNER JOIN brokerages b ON b.id = l.brokerage_id
      WHERE l.status IN ('sold','reserved','off_market')
        AND l.status_changed_at > now() - interval '5 minutes'
        AND NOT b.ai_paused  -- skip paused brokerages: full pause stops lead-facing notifications
        AND NOT EXISTS (
          SELECT 1 FROM listing_status_changes lsc
          WHERE lsc.listing_id = l.id
            AND lsc.changed_at >= l.status_changed_at - interval '5 seconds'
        )
      LIMIT 25
    `,
  )) as unknown as ChangedRow[];

  for (const row of changed) {
    // Find conversations that referenced this listing in the last 14 days.
    const affected = (await db.execute<AffectedRow>(
      sql`
        SELECT DISTINCT
          m.conversation_id,
          c.lead_id,
          ld.phone AS lead_phone
        FROM messages m
        INNER JOIN conversations c ON c.id = m.conversation_id
        INNER JOIN leads ld ON ld.id = c.lead_id
        WHERE m.grounded_listing_ids @> ARRAY[${row.listing_id}::uuid]
          AND m.sent_at > now() - interval '14 days'
          AND c.state IN ('active','dormant')
          AND ld.opted_out = false
      `,
    )) as unknown as AffectedRow[];

    // Insert the audit row first so a crash doesn't double-send.
    await db.execute(
      sql`INSERT INTO listing_status_changes
            (listing_id, brokerage_id, old_status, new_status,
             affected_conversations_count, notifications_sent)
          VALUES (
            ${row.listing_id}::uuid,
            ${row.brokerage_id}::uuid,
            'active',
            ${row.status},
            ${affected.length},
            false
          )`,
    );

    // Cancel pending/proposed viewings for this listing.
    await db.execute(
      sql`UPDATE viewings
          SET status = 'cancelled', cancelled_by = 'listing_status',
              cancellation_reason = 'listing_status_changed_to_' || ${row.status}
          WHERE listing_id = ${row.listing_id}::uuid
            AND status IN ('proposed','confirmed','rescheduled')`,
    );

    // Notify each affected lead.
    let sent = 0;
    for (const a of affected) {
      try {
        await sendWhatsAppTwoPhase(db, {
          conversationId: a.conversation_id,
          toPhone: a.lead_phone,
          body: `Heads-up — ${row.title} in ${row.area} is no longer available. Want me to find similar options?`,
          log,
        });
        sent += 1;
      } catch (err) {
        log.warn("listing-status: notify failed", {
          listing_id: row.listing_id,
          conversation_id: a.conversation_id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (sent > 0) {
      await db.execute(
        sql`UPDATE listing_status_changes
            SET notifications_sent = true
            WHERE listing_id = ${row.listing_id}::uuid
              AND changed_at >= ${row.status_changed_at}::timestamptz - interval '5 seconds'`,
      );
    }
    log.info("listing-status: processed", {
      listing_id: row.listing_id,
      new_status: row.status,
      affected: affected.length,
      sent,
    });
  }
}
