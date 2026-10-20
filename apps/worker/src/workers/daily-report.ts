import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { type NotificationChannel, notifyOperationalAlert } from "../lib/notifications";
import { captureEvent } from "../lib/posthog";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * Daily-report cron: aggregates today's metrics, computes the DoW-normalized
 * leak rate via the compute_leak_rate RPC, inserts a daily_reports row,
 * posts to slack_leads_channel_id, and sends a WhatsApp summary to the
 * broker_phone.
 *
 * Scheduled for 17:00 Asia/Dubai per product-design.md. The runner accepts
 * an explicit Date for testing (the real cron registers a BullMQ
 * repeatable job in the worker boot).
 */

export interface DailyReportRunArgs {
  db: Database;
  log: Logger;
  /** Override "now" — used by tests and the demo trigger. */
  now?: Date;
}

type MetricsRow = Record<string, unknown> & {
  leads_received: number;
  leads_qualified: number;
  viewings_proposed: number;
  viewings_confirmed: number;
  viewings_rejected: number;
  viewings_cancelled_by_lead: number;
  escalations: number;
  spam_filtered: number;
  voice_notes_handled: number;
  images_handled: number;
  avg_ai_response_seconds: number | null;
};

type BrokerageRow = Record<string, unknown> & {
  id: string;
  timezone: string;
  notification_channel: NotificationChannel;
  slack_leads_channel_id: string | null;
  slack_admin_channel_id: string | null;
  broker_phone: string | null;
};

export async function runDailyReport(args: DailyReportRunArgs): Promise<void> {
  const { db, log } = args;
  const now = args.now ?? new Date();
  const reportDate = now.toISOString().slice(0, 10);
  const dayOfWeek = now.getUTCDay();

  const brokerages = (await db.execute<BrokerageRow>(
    sql`
      SELECT id, timezone, notification_channel, slack_leads_channel_id,
             slack_admin_channel_id, broker_phone
      FROM brokerages
      WHERE ai_paused = false OR ai_paused_reason != 'sai_disabled'
    `,
  )) as unknown as Array<BrokerageRow & Record<string, unknown>>;

  for (const b of brokerages) {
    const metricsRows = (await db.execute<MetricsRow>(
      sql`
        WITH today AS (
          SELECT
            (SELECT COUNT(*) FROM leads
              WHERE brokerage_id = ${b.id}::uuid
                AND first_contact_at::date = ${reportDate}::date) AS leads_received,
            (SELECT COUNT(*) FROM leads
              WHERE brokerage_id = ${b.id}::uuid
                AND qualification_status = 'qualified'
                AND first_contact_at::date = ${reportDate}::date) AS leads_qualified,
            (SELECT COUNT(*) FROM viewings
              WHERE brokerage_id = ${b.id}::uuid
                AND created_at::date = ${reportDate}::date) AS viewings_proposed,
            (SELECT COUNT(*) FROM viewings
              WHERE brokerage_id = ${b.id}::uuid
                AND status = 'confirmed'
                AND created_at::date = ${reportDate}::date) AS viewings_confirmed,
            (SELECT COUNT(*) FROM viewings
              WHERE brokerage_id = ${b.id}::uuid
                AND status = 'rejected'
                AND created_at::date = ${reportDate}::date) AS viewings_rejected,
            (SELECT COUNT(*) FROM viewings
              WHERE brokerage_id = ${b.id}::uuid
                AND cancelled_by = 'lead'
                AND created_at::date = ${reportDate}::date) AS viewings_cancelled_by_lead,
            (SELECT COUNT(*) FROM leads
              WHERE brokerage_id = ${b.id}::uuid
                AND escalated = true
                AND first_contact_at::date = ${reportDate}::date) AS escalations,
            (SELECT COUNT(*) FROM conversations
              WHERE brokerage_id = ${b.id}::uuid
                AND state = 'spam'
                AND created_at::date = ${reportDate}::date) AS spam_filtered,
            (SELECT COUNT(*) FROM messages m
              JOIN conversations c ON c.id = m.conversation_id
              WHERE c.brokerage_id = ${b.id}::uuid
                AND m.voice_transcript IS NOT NULL
                AND m.sent_at::date = ${reportDate}::date) AS voice_notes_handled,
            (SELECT COUNT(*) FROM messages m
              JOIN conversations c ON c.id = m.conversation_id
              WHERE c.brokerage_id = ${b.id}::uuid
                AND m.image_description IS NOT NULL
                AND m.sent_at::date = ${reportDate}::date) AS images_handled,
            (SELECT ROUND(AVG(response_latency_seconds))::int FROM messages m
              JOIN conversations c ON c.id = m.conversation_id
              WHERE c.brokerage_id = ${b.id}::uuid
                AND m.direction = 'outbound'
                AND m.response_latency_seconds IS NOT NULL
                AND m.sent_at::date = ${reportDate}::date) AS avg_ai_response_seconds
        )
        SELECT * FROM today
      `,
    )) as unknown as Array<MetricsRow & Record<string, unknown>>;
    const m = metricsRows[0];
    if (!m) continue;

    const leakRows = (await db.execute<{
      leak_rate: number | null;
      leak_events_count: number;
    }>(
      sql`SELECT leak_rate, leak_events_count FROM compute_leak_rate(
            ${b.id}::uuid,
            ${reportDate}::date,
            ${reportDate}::date,
            true
          )`,
    )) as unknown as Array<
      {
        leak_rate: number | null;
        leak_events_count: number;
      } & Record<string, unknown>
    >;
    const leak = leakRows[0];
    const leakRatePct = leak?.leak_rate != null ? Number((leak.leak_rate * 100).toFixed(2)) : null;
    const leakEventsCount = Number(leak?.leak_events_count ?? 0);

    await db.execute(
      sql`
        INSERT INTO daily_reports (
          brokerage_id, report_date, leads_received, leads_qualified,
          viewings_proposed, viewings_confirmed, viewings_rejected,
          viewings_cancelled_by_lead, escalations, spam_filtered,
          voice_notes_handled, images_handled, avg_ai_response_seconds,
          leak_events_count, leak_rate_percent, day_of_week, sent_at
        )
        VALUES (
          ${b.id}::uuid, ${reportDate}::date, ${m.leads_received}, ${m.leads_qualified},
          ${m.viewings_proposed}, ${m.viewings_confirmed}, ${m.viewings_rejected},
          ${m.viewings_cancelled_by_lead}, ${m.escalations}, ${m.spam_filtered},
          ${m.voice_notes_handled}, ${m.images_handled}, ${m.avg_ai_response_seconds ?? null},
          ${leakEventsCount}, ${leakRatePct}, ${dayOfWeek}, now()
        )
        ON CONFLICT (brokerage_id, report_date) DO UPDATE SET
          leads_received = EXCLUDED.leads_received,
          leads_qualified = EXCLUDED.leads_qualified,
          viewings_proposed = EXCLUDED.viewings_proposed,
          viewings_confirmed = EXCLUDED.viewings_confirmed,
          viewings_rejected = EXCLUDED.viewings_rejected,
          viewings_cancelled_by_lead = EXCLUDED.viewings_cancelled_by_lead,
          escalations = EXCLUDED.escalations,
          spam_filtered = EXCLUDED.spam_filtered,
          voice_notes_handled = EXCLUDED.voice_notes_handled,
          images_handled = EXCLUDED.images_handled,
          avg_ai_response_seconds = EXCLUDED.avg_ai_response_seconds,
          leak_events_count = EXCLUDED.leak_events_count,
          leak_rate_percent = EXCLUDED.leak_rate_percent,
          day_of_week = EXCLUDED.day_of_week,
          sent_at = EXCLUDED.sent_at
      `,
    );

    const summary = formatSummary(reportDate, m, leakRatePct, leakEventsCount);

    try {
      await notifyOperationalAlert({
        db,
        log,
        routing: {
          brokerageId: b.id,
          notificationChannel: (b.notification_channel ?? "whatsapp") as NotificationChannel,
          slackLeadsChannelId: b.slack_leads_channel_id,
          slackAdminChannelId: b.slack_admin_channel_id,
          brokerPhone: b.broker_phone,
        },
        destination: "leads",
        text: summary.title,
        blocks: [
          { type: "header", text: { type: "plain_text", text: summary.title } },
          { type: "section", text: { type: "mrkdwn", text: summary.body } },
        ],
      });
    } catch (err) {
      log.warn("daily-report: notification failed", {
        brokerage_id: b.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    if (b.broker_phone) {
      try {
        await sendWhatsAppTwoPhase(db, {
          conversationId: b.id, // brokerages table id is reused as a synthetic conversation id for the broker
          toPhone: b.broker_phone,
          body: `${summary.title}\n${summary.body}`,
          log,
        });
      } catch (err) {
        // Broker conversation row doesn't exist yet — fall back to direct send
        // via the slack channel only. Building a synthetic broker conversation
        // is wired in stage 5 with the dashboard.
        log.warn("daily-report: broker whatsapp failed (likely no synthetic conv)", {
          brokerage_id: b.id,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    captureEvent({
      brokerageId: b.id,
      event: "daily_report_sent",
      properties: {
        report_date: reportDate,
        leads_received: m.leads_received,
        leads_qualified: m.leads_qualified,
        leak_rate_percent: leakRatePct,
      },
      log,
    });

    log.info("daily-report sent", {
      brokerage_id: b.id,
      report_date: reportDate,
      leads_received: m.leads_received,
      leak_rate_percent: leakRatePct,
    });
  }
}

function formatSummary(
  date: string,
  m: MetricsRow,
  leakRatePct: number | null,
  leakEventsCount: number,
): { title: string; body: string } {
  const title = `Daily report — ${date}`;
  const lines = [
    `*Leads received:* ${m.leads_received}`,
    `*Qualified:* ${m.leads_qualified}`,
    `*Viewings proposed → confirmed:* ${m.viewings_proposed} → ${m.viewings_confirmed}`,
    `*Escalations:* ${m.escalations}`,
    `*Spam filtered:* ${m.spam_filtered}`,
    `*Avg AI response:* ${m.avg_ai_response_seconds ?? "—"}s`,
    `*Leak rate (DoW-normalized):* ${leakRatePct == null ? "—" : `${leakRatePct}%`} (${leakEventsCount} events)`,
  ];
  return { title, body: lines.join("\n") };
}
