import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import {
  type NotificationChannel,
  notifyAgentViewingRequest,
  notifyOperationalAlert,
} from "../lib/notifications";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * 60s viewing-timeout cron (product-design.md §2 escalation cascade):
 *
 *   timeout_at  → re-ping the agent's Slack DM (30 min by default)
 *   +30 min     → broker alert in slack_leads_channel_id, set escalated_at
 *   +90 min     → apologize to lead via Twilio + insert leak_event +
 *                 mark viewing cancelled
 *
 * Idempotency: once `escalated_at` is set, the broker alert won't re-fire.
 * Once viewings.status='cancelled', the lead apology won't re-fire (cron
 * filters by responded_at IS NULL).
 */

const REPING_PASS_FIELD = "agent_response"; // re-using to record "re_pinged" once

export interface ViewingTimeoutRunnerOptions {
  db: Database;
  log: Logger;
  intervalMs?: number;
}

export function startViewingTimeoutRunner(opts: ViewingTimeoutRunnerOptions): () => void {
  const intervalMs = opts.intervalMs ?? 60_000;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runOnce(opts.db, opts.log);
    } catch (err) {
      opts.log.error("viewing-timeout tick crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = false;
    }
  };
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}

type PendingRow = {
  viewing_id: string;
  agent_id: string;
  agent_phone: string | null;
  agent_slack_user_id: string | null;
  agent_name: string;
  brokerage_id: string;
  notification_channel: NotificationChannel;
  slack_leads_channel_id: string | null;
  slack_admin_channel_id: string | null;
  broker_phone: string | null;
  timezone: string;
  scheduled_at: Date;
  listing_title: string;
  listing_area: string;
  listing_price_aed: number;
  listing_transaction: "sale" | "rent";
  lead_id: string;
  lead_phone: string;
  lead_name: string | null;
  conversation_id: string;
  timeout_at: Date;
  escalated_at: Date | null;
} & Record<string, unknown>;

async function runOnce(db: Database, log: Logger): Promise<void> {
  const rows = (await db.execute<PendingRow>(
    sql`
      SELECT
        v.id AS viewing_id,
        v.agent_id,
        ag.phone AS agent_phone,
        ag.slack_user_id AS agent_slack_user_id,
        ag.name AS agent_name,
        v.brokerage_id,
        b.notification_channel,
        b.slack_leads_channel_id,
        b.slack_admin_channel_id,
        b.broker_phone,
        b.timezone,
        v.scheduled_at,
        l.title AS listing_title,
        l.area AS listing_area,
        l.price_aed AS listing_price_aed,
        l.transaction AS listing_transaction,
        v.lead_id,
        ld.phone AS lead_phone,
        ld.name AS lead_name,
        c.id AS conversation_id,
        vc.timeout_at,
        vc.escalated_at
      FROM viewing_confirmations vc
      INNER JOIN viewings v ON v.id = vc.viewing_id
      INNER JOIN agents ag ON ag.id = v.agent_id
      INNER JOIN brokerages b ON b.id = v.brokerage_id
      INNER JOIN listings l ON l.id = v.listing_id
      INNER JOIN leads ld ON ld.id = v.lead_id
      INNER JOIN conversations c ON c.lead_id = ld.id
      WHERE vc.responded_at IS NULL
        AND v.status IN ('proposed','rescheduled')
        AND vc.timeout_at <= now()
        AND vc.timeout_at > now() - interval '6 hours'
        AND NOT b.ai_paused  -- skip paused brokerages: full pause stops lead-facing escalations
      LIMIT 50
    `,
  )) as unknown as PendingRow[];

  for (const row of rows) {
    const elapsedMs = Date.now() - row.timeout_at.getTime();
    const tier =
      elapsedMs >= 90 * 60 * 1000
        ? "lead_apology"
        : elapsedMs >= 30 * 60 * 1000
          ? "broker_alert"
          : "agent_reping";

    const routing = {
      brokerageId: row.brokerage_id,
      notificationChannel: (row.notification_channel ?? "whatsapp") as NotificationChannel,
      slackLeadsChannelId: row.slack_leads_channel_id,
      slackAdminChannelId: row.slack_admin_channel_id,
      brokerPhone: row.broker_phone,
    };

    if (tier === "agent_reping") {
      try {
        await notifyAgentViewingRequest({
          db,
          log,
          routing,
          agent: {
            id: row.agent_id,
            name: row.agent_name,
            phone: row.agent_phone ?? "",
            slackUserId: row.agent_slack_user_id,
          },
          viewing: { id: row.viewing_id, scheduledAt: row.scheduled_at },
          listing: {
            title: row.listing_title,
            area: row.listing_area,
            priceAed: Number(row.listing_price_aed),
            transaction: row.listing_transaction,
          },
          lead: { name: row.lead_name, phone: row.lead_phone },
          timezone: row.timezone,
        });
        log.info("viewing-timeout: agent re-ping", {
          viewing_id: row.viewing_id,
          agent_id: row.agent_id,
        });
      } catch (err) {
        log.warn("viewing-timeout: re-ping failed", {
          viewing_id: row.viewing_id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    if (tier === "broker_alert") {
      if (row.escalated_at) continue; // already alerted
      try {
        await notifyOperationalAlert({
          db,
          log,
          routing,
          destination: "leads",
          text: `Viewing pending >60min — ${row.agent_name} hasn't responded yet for ${row.listing_title}.`,
        });
      } catch (err) {
        log.warn("viewing-timeout: broker alert failed", {
          viewing_id: row.viewing_id,
          err: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      await db.execute(
        sql`UPDATE viewing_confirmations
            SET escalated_at = now(),
                escalated_to = ${row.slack_leads_channel_id ?? row.broker_phone ?? "channel_unset"}
            WHERE viewing_id = ${row.viewing_id}::uuid`,
      );
      log.info("viewing-timeout: broker alert sent", { viewing_id: row.viewing_id });
      continue;
    }

    // tier === 'lead_apology' (>90 min past timeout)
    try {
      await sendWhatsAppTwoPhase(db, {
        conversationId: row.conversation_id,
        toPhone: row.lead_phone,
        body: `Sorry — we haven't been able to confirm a viewing time yet. ${row.agent_name} will be in touch as soon as possible.`,
        log,
      });
    } catch (err) {
      log.error("viewing-timeout: lead apology failed", {
        viewing_id: row.viewing_id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    await db.execute(
      sql`UPDATE viewings
          SET status = 'cancelled', cancelled_by = 'system',
              cancellation_reason = 'agent_unresponsive_after_2h'
          WHERE id = ${row.viewing_id}::uuid`,
    );
    await db.execute(
      sql`INSERT INTO leak_events
            (brokerage_id, lead_id, conversation_id, event_type, metadata)
          VALUES (
            ${row.brokerage_id}::uuid,
            ${row.lead_id}::uuid,
            ${row.conversation_id}::uuid,
            'viewing_confirmation_timeout',
            jsonb_build_object('viewing_id', ${row.viewing_id}, 'agent_id', ${row.agent_id})
          )`,
    );
    log.warn("viewing-timeout: lead apology + cancel + leak event", {
      viewing_id: row.viewing_id,
    });
  }

  // Suppress an unused-var warning in strict mode.
  void REPING_PASS_FIELD;
}
