import { type Database, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { type NotificationChannel, notifyOperationalAlert } from "../lib/notifications";
import { captureEvent } from "../lib/posthog";

/**
 * Cost-alert cron at 02:00 daily.
 *
 * For each brokerage, compares yesterday's anthropic spend against the
 * 7-day rolling average. If yesterday >= multiplier * avg AND avg > 0
 * (so we don't fire on the very first day with no baseline), DM the
 * broker via Slack channel. Multiplier is brokerages.cost_alert_threshold_
 * multiplier (default 3.0).
 */

export interface CostAlertRunArgs {
  db: Database;
  log: Logger;
  /** Override "now" for tests. */
  now?: Date;
}

type SpendRow = Record<string, unknown> & {
  brokerage_id: string;
  yesterday_usd: number;
  rolling_avg_usd: number;
  multiplier: number;
  notification_channel: NotificationChannel;
  slack_leads_channel_id: string | null;
  slack_admin_channel_id: string | null;
  broker_phone: string | null;
};

export async function runCostAlert(args: CostAlertRunArgs): Promise<void> {
  const { db, log } = args;
  const now = args.now ?? new Date();
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const rows = (await db.execute<SpendRow>(
    sql`
      WITH per_brokerage AS (
        SELECT
          b.id AS brokerage_id,
          b.cost_alert_threshold_multiplier::numeric AS multiplier,
          b.notification_channel,
          b.slack_leads_channel_id,
          b.slack_admin_channel_id,
          b.broker_phone,
          COALESCE(
            (SELECT SUM(anthropic_estimated_usd)::numeric FROM cost_tracking
              WHERE brokerage_id = b.id AND date = ${yesterday}::date),
            0
          ) AS yesterday_usd,
          COALESCE(
            (SELECT (SUM(anthropic_estimated_usd) / 7.0)::numeric FROM cost_tracking
              WHERE brokerage_id = b.id
                AND date >= ${sevenDaysAgo}::date
                AND date < ${yesterday}::date),
            0
          ) AS rolling_avg_usd
        FROM brokerages b
      )
      SELECT * FROM per_brokerage
    `,
  )) as unknown as Array<SpendRow & Record<string, unknown>>;

  for (const r of rows) {
    const yesterdayUsd = Number(r.yesterday_usd);
    const avgUsd = Number(r.rolling_avg_usd);
    const mult = Number(r.multiplier ?? 3);
    if (avgUsd <= 0) continue; // no baseline yet
    if (yesterdayUsd < avgUsd * mult) continue;

    const text = `:warning: Cost spike — yesterday's Anthropic spend was $${yesterdayUsd.toFixed(2)}, ${(yesterdayUsd / avgUsd).toFixed(1)}× the 7-day rolling average ($${avgUsd.toFixed(2)}/day).`;
    try {
      await notifyOperationalAlert({
        db,
        log,
        routing: {
          brokerageId: r.brokerage_id,
          notificationChannel: (r.notification_channel ?? "whatsapp") as NotificationChannel,
          slackLeadsChannelId: r.slack_leads_channel_id,
          slackAdminChannelId: r.slack_admin_channel_id,
          brokerPhone: r.broker_phone,
        },
        destination: "leads",
        text,
      });
    } catch (err) {
      log.warn("cost-alert: notification failed", {
        brokerage_id: r.brokerage_id,
        err: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    captureEvent({
      brokerageId: r.brokerage_id,
      event: "cap_hit",
      properties: {
        kind: "cost_alert",
        yesterday_usd: yesterdayUsd,
        rolling_avg_usd: avgUsd,
        multiplier: mult,
      },
      log,
    });
    log.warn("cost-alert: fired", {
      brokerage_id: r.brokerage_id,
      yesterday_usd: yesterdayUsd,
      avg_usd: avgUsd,
    });
  }
}
