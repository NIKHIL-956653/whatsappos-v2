import { type Database, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * Viewing reconfirmation cron — fires every 5 minutes.
 *
 * For each confirmed viewing whose scheduled_at falls in the appropriate
 * window AND the corresponding reminder hasn't fired yet:
 *   - 24h-before window: scheduled_at - now() between 23h45m and 24h15m
 *   - 2h-before window:  scheduled_at - now() between 1h45m and 2h15m
 *
 * Sends a Twilio Content template (utility category) so it works even
 * outside the WA 24h customer-service window. Falls back gracefully when
 * the template SID isn't set in env (broker hasn't run setup-twilio-
 * content.ts yet) — logs and continues.
 *
 * Idempotency: each tier sets its own column (reminder_24h_sent_at /
 * reminder_2h_sent_at). The partial indexes
 * viewings_reminder_{24h,2h}_pending_idx make the SELECT cheap.
 *
 * Dubai viewing no-show rates run 20-40%; the reminders capture
 * meaningful agent time. See ARCHITECTURE.md § Viewing reconfirmation.
 */

export interface ViewingReconfirmationRunnerOptions {
  db: Database;
  log: Logger;
  intervalMs?: number;
}

type PendingRow = Record<string, unknown> & {
  viewing_id: string;
  conversation_id: string;
  lead_phone: string;
  agent_name: string | null;
  listing_title: string;
  scheduled_at: Date;
  timezone: string;
};

export function startViewingReconfirmationRunner(
  opts: ViewingReconfirmationRunnerOptions,
): () => void {
  const intervalMs = opts.intervalMs ?? 5 * 60_000;
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      await runOnce(opts.db, opts.log);
    } catch (err) {
      opts.log.error("viewing-reconfirmation tick crashed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      inFlight = false;
    }
  };
  // Fire once immediately so a freshly-deployed worker doesn't wait 5
  // minutes before catching the next reminder window.
  void tick();
  const handle = setInterval(tick, intervalMs);
  return () => clearInterval(handle);
}

async function runOnce(db: Database, log: Logger): Promise<void> {
  await runTier(db, log, {
    tier: "24h",
    selectSql: sql`
      SELECT
        v.id AS viewing_id,
        c.id AS conversation_id,
        ld.phone AS lead_phone,
        ag.name AS agent_name,
        l.title AS listing_title,
        v.scheduled_at,
        b.timezone
      FROM viewings v
      INNER JOIN leads ld ON ld.id = v.lead_id
      INNER JOIN listings l ON l.id = v.listing_id
      INNER JOIN brokerages b ON b.id = v.brokerage_id
      INNER JOIN conversations c ON c.lead_id = ld.id
      LEFT JOIN agents ag ON ag.id = v.agent_id
      WHERE v.status = 'confirmed'
        AND v.reminder_24h_sent_at IS NULL
        AND v.scheduled_at BETWEEN now() + interval '23 hours 45 minutes'
                                AND now() + interval '24 hours 15 minutes'
        AND NOT b.ai_paused
      LIMIT 50
    `,
    updateSql: (id) => sql`UPDATE viewings SET reminder_24h_sent_at = now() WHERE id = ${id}::uuid`,
    contentSidEnvKey: "TWILIO_CONTENT_SID_VIEWING_REMINDER_24H",
    formatTime: (d, tz) =>
      d.toLocaleString("en-GB", {
        timeZone: tz,
        weekday: "short",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    bodySnapshotPrefix: "Reminder: viewing tomorrow",
  });

  await runTier(db, log, {
    tier: "2h",
    selectSql: sql`
      SELECT
        v.id AS viewing_id,
        c.id AS conversation_id,
        ld.phone AS lead_phone,
        ag.name AS agent_name,
        l.title AS listing_title,
        v.scheduled_at,
        b.timezone
      FROM viewings v
      INNER JOIN leads ld ON ld.id = v.lead_id
      INNER JOIN listings l ON l.id = v.listing_id
      INNER JOIN brokerages b ON b.id = v.brokerage_id
      INNER JOIN conversations c ON c.lead_id = ld.id
      LEFT JOIN agents ag ON ag.id = v.agent_id
      WHERE v.status = 'confirmed'
        AND v.reminder_2h_sent_at IS NULL
        AND v.scheduled_at BETWEEN now() + interval '1 hour 45 minutes'
                                AND now() + interval '2 hours 15 minutes'
        AND NOT b.ai_paused
      LIMIT 50
    `,
    updateSql: (id) => sql`UPDATE viewings SET reminder_2h_sent_at = now() WHERE id = ${id}::uuid`,
    contentSidEnvKey: "TWILIO_CONTENT_SID_VIEWING_REMINDER_2H",
    formatTime: (d, tz) =>
      d.toLocaleString("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    bodySnapshotPrefix: "Quick check: still on for",
  });
}

interface TierConfig {
  tier: "24h" | "2h";
  selectSql: ReturnType<typeof sql>;
  updateSql: (viewingId: string) => ReturnType<typeof sql>;
  contentSidEnvKey:
    | "TWILIO_CONTENT_SID_VIEWING_REMINDER_24H"
    | "TWILIO_CONTENT_SID_VIEWING_REMINDER_2H";
  formatTime: (d: Date, tz: string) => string;
  bodySnapshotPrefix: string;
}

async function runTier(db: Database, log: Logger, cfg: TierConfig): Promise<void> {
  const env = getEnv();
  const sid = env[cfg.contentSidEnvKey];

  const rows = (await db.execute<PendingRow>(cfg.selectSql)) as unknown as PendingRow[];
  if (rows.length === 0) return;

  if (!sid) {
    log.warn(
      `viewing-reconfirmation: ${cfg.tier} template SID missing — skipping ${rows.length} reminders`,
      {
        env_var: cfg.contentSidEnvKey,
        viewing_ids: rows.map((r) => r.viewing_id),
      },
    );
    return;
  }

  for (const row of rows) {
    const formatted = (() => {
      try {
        return cfg.formatTime(row.scheduled_at, row.timezone || "Asia/Dubai");
      } catch {
        return row.scheduled_at.toISOString();
      }
    })();
    const agentName = row.agent_name ?? "your agent";
    try {
      await sendWhatsAppTwoPhase(db, {
        conversationId: row.conversation_id,
        toPhone: row.lead_phone,
        content: {
          kind: "interactive",
          contentSid: sid,
          contentVariables: {
            "1": agentName,
            "2": row.listing_title,
            "3": formatted,
          },
          bodySnapshot: `${cfg.bodySnapshotPrefix} *${row.listing_title}* at ${formatted}.`,
        },
        log,
      });
      // Set the timestamp AFTER successful send so a Twilio failure
      // means the next tick re-tries (still inside the 30-min window).
      await db.execute(cfg.updateSql(row.viewing_id));
      log.info(`viewing-reconfirmation: ${cfg.tier} reminder sent`, {
        viewing_id: row.viewing_id,
      });
    } catch (err) {
      log.warn(`viewing-reconfirmation: ${cfg.tier} reminder send failed`, {
        viewing_id: row.viewing_id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
