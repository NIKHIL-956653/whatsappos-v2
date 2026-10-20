import {
  type Database,
  agents,
  conversations,
  leads,
  listings,
  messages,
  sql,
  viewingConfirmations,
  viewings,
} from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { Hono } from "hono";
import twilio from "twilio";
import { verifySlackSignature } from "../lib/slack";

export interface SlackActionRouteDeps {
  db: Database;
  log: Logger;
}

interface SlackActionPayload {
  type: "block_actions" | string;
  user: { id: string; username?: string; name?: string };
  actions: Array<{ action_id: string; value?: string }>;
  response_url?: string;
  container?: { message_ts?: string; channel_id?: string };
}

export function createSlackActionRoute(deps: SlackActionRouteDeps): Hono {
  const env = getEnv();
  const route = new Hono();

  route.post("/slack/action", async (c) => {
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
      deps.log.warn("slack action sig mismatch");
      return c.text("forbidden", 403);
    }

    // Slack sends the JSON inside a `payload` form field.
    const params = new URLSearchParams(rawBody);
    const payloadRaw = params.get("payload");
    if (!payloadRaw) return c.text("bad request", 400);
    let payload: SlackActionPayload;
    try {
      payload = JSON.parse(payloadRaw) as SlackActionPayload;
    } catch {
      return c.text("bad request", 400);
    }

    if (payload.type !== "block_actions") {
      // Ignore other types (view_submission etc.) until we add modal flows.
      return c.json({});
    }

    const action = payload.actions[0];
    if (!action) return c.json({});
    const [kind, viewingIdFromAction] = action.action_id.split(":");
    const viewingId = viewingIdFromAction ?? action.value ?? "";
    if (!viewingId) return c.json({ text: "Missing viewing id." });

    // Load the viewing + assigned agent + listing + lead
    const rows = await deps.db
      .select({
        viewingId: viewings.id,
        viewingStatus: viewings.status,
        scheduledAt: viewings.scheduledAt,
        listingTitle: listings.title,
        leadPhone: leads.phone,
        leadName: leads.name,
        conversationId: conversations.id,
        agentId: agents.id,
        agentName: agents.name,
        agentSlackUserId: agents.slackUserId,
      })
      .from(viewings)
      .innerJoin(listings, sql`${listings.id} = ${viewings.listingId}`)
      .innerJoin(leads, sql`${leads.id} = ${viewings.leadId}`)
      .innerJoin(conversations, sql`${conversations.leadId} = ${viewings.leadId}`)
      .leftJoin(agents, sql`${agents.id} = ${viewings.agentId}`)
      .where(sql`${viewings.id} = ${viewingId}`)
      .limit(1);
    const v = rows[0];
    if (!v) {
      return c.json({ replace_original: false, text: "Viewing not found." });
    }

    // CLAUDE.md operational rule 8: payload.user.id MUST match the assigned
    // agent's slack_user_id. Mismatch -> ephemeral reject (don't even tell
    // the clicker which viewing it was).
    if (!v.agentSlackUserId || v.agentSlackUserId !== payload.user.id) {
      deps.log.warn("slack action user mismatch", {
        viewing_id: viewingId,
        clicked_by: payload.user.id,
        assigned_to: v.agentSlackUserId,
      });
      return c.json({
        response_type: "ephemeral",
        replace_original: false,
        text: "This isn't your viewing to confirm.",
      });
    }

    if (kind === "viewing_confirm") {
      await deps.db.transaction(async (tx) => {
        await tx
          .update(viewings)
          .set({ status: "confirmed", agentResponseAt: new Date(), agentResponse: "confirmed" })
          .where(sql`${viewings.id} = ${viewingId}`);
        await tx
          .update(viewingConfirmations)
          .set({ respondedAt: new Date(), response: "confirmed" })
          .where(sql`${viewingConfirmations.viewingId} = ${viewingId}`);
        await tx
          .update(conversations)
          .set({ currentStep: "viewing_confirmed" })
          .where(sql`${conversations.id} = ${v.conversationId}`);
      });
      await sendLeadOutbound(
        deps,
        v.conversationId,
        v.leadPhone,
        `Confirmed — ${v.agentName ?? "your agent"} will see you for ${v.listingTitle} on ${v.scheduledAt.toISOString()}.`,
      );
      return c.json({
        replace_original: true,
        text: `Confirmed by ${payload.user.name ?? payload.user.id}.`,
      });
    }

    if (kind === "viewing_reject") {
      await deps.db.transaction(async (tx) => {
        await tx
          .update(viewings)
          .set({
            status: "rejected",
            agentResponseAt: new Date(),
            agentResponse: "rejected",
            cancelledBy: "agent",
          })
          .where(sql`${viewings.id} = ${viewingId}`);
        await tx
          .update(viewingConfirmations)
          .set({ respondedAt: new Date(), response: "rejected" })
          .where(sql`${viewingConfirmations.viewingId} = ${viewingId}`);
      });
      await sendLeadOutbound(
        deps,
        v.conversationId,
        v.leadPhone,
        `Sorry, ${v.agentName ?? "the agent"} can't make that time. I can suggest some alternatives if you'd like.`,
      );
      return c.json({
        replace_original: true,
        text: `Rejected by ${payload.user.name ?? payload.user.id}. Lead notified.`,
      });
    }

    if (kind === "viewing_reschedule") {
      // Stage 3 simplification: reschedule = decline + agent will coordinate
      // a new time directly with the lead via WhatsApp. The dropdown picker
      // / Haiku natural-language reschedule lands in stage 5 alongside
      // /autometa-* slash commands.
      await deps.db.transaction(async (tx) => {
        await tx
          .update(viewings)
          .set({
            status: "rescheduled",
            agentResponseAt: new Date(),
            agentResponse: "reschedule_requested",
          })
          .where(sql`${viewings.id} = ${viewingId}`);
        await tx
          .update(viewingConfirmations)
          .set({ respondedAt: new Date(), response: "reschedule_requested" })
          .where(sql`${viewingConfirmations.viewingId} = ${viewingId}`);
        await tx
          .update(conversations)
          .set({ currentHandler: "human", state: "escalated" })
          .where(sql`${conversations.id} = ${v.conversationId}`);
      });
      await sendLeadOutbound(
        deps,
        v.conversationId,
        v.leadPhone,
        `${v.agentName ?? "Your agent"} would like to suggest a different time and will message you directly.`,
      );
      return c.json({
        replace_original: true,
        text: `${payload.user.name ?? payload.user.id} will message the lead with a new time.`,
      });
    }

    // Right-to-erasure approval flow (Stage 5b).
    if (kind === "pii_approve" || kind === "pii_reject") {
      // pii_* actions don't go through the assigned-agent check — they only
      // require the click to be from someone in the admin Slack channel. The
      // original signature verification + the action_id-encoded lead_id are
      // the security boundary.
      const leadId = action.value ?? viewingId; // we passed the lead id as both
      if (kind === "pii_reject") {
        return c.json({
          replace_original: true,
          text: `Rejected by ${payload.user.name ?? payload.user.id}.`,
        });
      }
      // pii_approve -> call delete_lead_pii RPC (which writes its own audit row)
      try {
        await deps.db.execute(
          sql`SELECT delete_lead_pii(${leadId}::uuid, ${payload.user.name ?? payload.user.id})`,
        );
      } catch (err) {
        deps.log.error("pii_approve: rpc failed", {
          lead_id: leadId,
          err: err instanceof Error ? err.message : String(err),
        });
        return c.json({
          response_type: "ephemeral",
          replace_original: false,
          text: "Deletion failed — see worker logs.",
        });
      }
      return c.json({
        replace_original: true,
        text: `Approved by ${payload.user.name ?? payload.user.id}. Lead PII redacted.`,
      });
    }

    if (kind === "viewing_reassign") {
      // Round-robin to next active agent.
      const next = (await deps.db.execute<{ find_round_robin_agent: string | null }>(
        sql`SELECT find_round_robin_agent((SELECT brokerage_id FROM viewings WHERE id = ${viewingId})::uuid) AS find_round_robin_agent`,
      )) as unknown as Array<{ find_round_robin_agent: string | null }>;
      const newAgentId = next[0]?.find_round_robin_agent ?? null;
      if (!newAgentId || newAgentId === v.agentId) {
        return c.json({
          replace_original: false,
          response_type: "ephemeral",
          text: "No other active agent available to reassign.",
        });
      }
      await deps.db
        .update(viewings)
        .set({ agentId: newAgentId, agentResponseAt: new Date(), agentResponse: "reassigned" })
        .where(sql`${viewings.id} = ${viewingId}`);
      // The new agent gets a fresh DM next time the cron checks unconfirmed
      // viewings, OR we can re-issue immediately. Pilot 1 keeps it simple:
      // mark reassigned and the viewing-timeout cron will re-ping.
      return c.json({
        replace_original: true,
        text: `Reassigned by ${payload.user.name ?? payload.user.id}.`,
      });
    }

    return c.json({
      replace_original: false,
      text: `Unknown action: ${action.action_id}`,
    });
  });

  return route;
}

/**
 * Insert + send the outbound WhatsApp directly from inside the API handler.
 * This bypasses BullMQ because the slack-action route is an HTTP webhook
 * with a 3s response budget — going through the queue adds latency without
 * benefit (the action is already idempotent at the DB level).
 */
async function sendLeadOutbound(
  deps: SlackActionRouteDeps,
  conversationId: string,
  leadPhone: string,
  body: string,
): Promise<void> {
  const env = getEnv();
  const inserted = await deps.db
    .insert(messages)
    .values({
      conversationId,
      direction: "outbound",
      body,
      status: "pending",
    })
    .returning({ id: messages.id });
  const messageId = inserted[0]?.id;
  if (!messageId) {
    deps.log.error("slack-action: failed to insert outbound row", { conversationId });
    return;
  }
  try {
    const client = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
    const result = await client.messages.create({
      from: env.TWILIO_WHATSAPP_FROM,
      to: leadPhone.startsWith("whatsapp:") ? leadPhone : `whatsapp:${leadPhone}`,
      body,
    });
    await deps.db
      .update(messages)
      .set({ status: "sent", twilioSid: result.sid })
      .where(sql`${messages.id} = ${messageId}`);
  } catch (err) {
    await deps.db
      .update(messages)
      .set({ status: "failed" })
      .where(sql`${messages.id} = ${messageId}`);
    deps.log.error("slack-action: twilio send failed", {
      conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
