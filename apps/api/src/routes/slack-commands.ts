import { type Database, brokerages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { Hono } from "hono";
import { verifySlackSignature } from "../lib/slack";

export interface SlackCommandsRouteDeps {
  db: Database;
  log: Logger;
  brokerageId?: string;
}

/**
 * Slack slash commands per product-design.md §2:
 *   /autometa-pause   — pause AI for the current brokerage
 *   /autometa-resume  — resume AI
 *   /autometa-status  — show current pause state + key metrics
 *
 * Routed via POST /slack/commands. Payload is application/x-www-form-urlencoded
 * with fields: command, text, user_id, user_name, channel_id, etc. We verify
 * the signing-secret signature first, then parse + dispatch.
 *
 * Commands respond with an ephemeral message (response_type=ephemeral) so
 * the rest of the channel doesn't see the output.
 */
export function createSlackCommandsRoute(deps: SlackCommandsRouteDeps): Hono {
  const env = getEnv();
  const route = new Hono();

  route.post("/slack/commands", async (c) => {
    const rawBody = await c.req.text();
    const sig = c.req.header("x-slack-signature") ?? null;
    const ts = c.req.header("x-slack-request-timestamp") ?? null;
    if (
      !verifySlackSignature({
        signingSecret: env.SLACK_SIGNING_SECRET,
        signatureHeader: sig,
        timestampHeader: ts,
        rawBody,
      })
    ) {
      deps.log.warn("slack command sig mismatch");
      return c.text("forbidden", 403);
    }

    const params = new URLSearchParams(rawBody);
    const command = params.get("command") ?? "";
    const userName = params.get("user_name") ?? "unknown";
    const userId = params.get("user_id") ?? "unknown";
    const brokerageId = deps.brokerageId ?? env.DEMO_BROKERAGE_ID;

    if (command === "/autometa-pause") {
      await deps.db
        .update(brokerages)
        .set({
          aiPaused: true,
          aiPausedReason: "manual",
          aiPausedAt: new Date(),
        })
        .where(sql`${brokerages.id} = ${brokerageId}`);
      await deps.db.execute(
        sql`INSERT INTO audit_log (brokerage_id, event_type, actor, metadata)
            VALUES (${brokerageId}::uuid, 'ai_paused', ${userId},
              jsonb_build_object('reason', 'manual', 'user_name', ${userName}))`,
      );
      return c.json({
        response_type: "ephemeral",
        text: ":pause_button: AI paused for the brokerage. New leads will get a static welcome and a human will need to take over. Run `/autometa-resume` to turn AI back on.",
      });
    }

    if (command === "/autometa-resume") {
      await deps.db
        .update(brokerages)
        .set({ aiPaused: false, aiPausedReason: null, aiPausedAt: null })
        .where(sql`${brokerages.id} = ${brokerageId}`);
      await deps.db.execute(
        sql`INSERT INTO audit_log (brokerage_id, event_type, actor, metadata)
            VALUES (${brokerageId}::uuid, 'ai_resumed', ${userId},
              jsonb_build_object('user_name', ${userName}))`,
      );
      return c.json({
        response_type: "ephemeral",
        text: ":white_check_mark: AI resumed.",
      });
    }

    if (command === "/autometa-status") {
      const rows = (await deps.db.execute<{
        ai_paused: boolean;
        ai_paused_reason: string | null;
        ai_paused_at: Date | null;
        leads_today: number;
        viewings_today: number;
      }>(
        sql`
          SELECT
            b.ai_paused,
            b.ai_paused_reason,
            b.ai_paused_at,
            (SELECT COUNT(*) FROM leads WHERE brokerage_id = b.id AND first_contact_at::date = current_date) AS leads_today,
            (SELECT COUNT(*) FROM viewings WHERE brokerage_id = b.id AND created_at::date = current_date) AS viewings_today
          FROM brokerages b
          WHERE b.id = ${brokerageId}::uuid
        `,
      )) as unknown as Array<
        {
          ai_paused: boolean;
          ai_paused_reason: string | null;
          ai_paused_at: Date | null;
          leads_today: number;
          viewings_today: number;
        } & Record<string, unknown>
      >;
      const row = rows[0];
      if (!row) return c.json({ response_type: "ephemeral", text: "Brokerage not found." });
      const status = row.ai_paused
        ? `:pause_button: PAUSED (${row.ai_paused_reason ?? "unknown"} since ${row.ai_paused_at?.toISOString() ?? "?"})`
        : ":green_circle: ACTIVE";
      return c.json({
        response_type: "ephemeral",
        text: `*Autometa AI status*\n${status}\nLeads today: ${row.leads_today}\nViewings today: ${row.viewings_today}`,
      });
    }

    return c.json({ response_type: "ephemeral", text: `Unknown command: ${command}` });
  });

  return route;
}
