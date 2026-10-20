import {
  type Database,
  agents,
  conversations,
  eq,
  sql,
  viewingConfirmations,
  viewings,
} from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { sendWhatsAppTwoPhase } from "../lib/twilio";

/**
 * Agent-side WhatsApp inbound handler — Day 3 of the Slack → WhatsApp
 * transition (locked decision #8).
 *
 * When an agent's WhatsApp number sends a message into the brokerage's
 * Twilio inbound webhook, twilio-inbound.ts detects the From-phone matches
 * an `agents.phone` row and routes here INSTEAD of into the lead agent
 * loop (which is for consumer-facing messages).
 *
 * Two paths:
 *
 *   1. Button-tap on a Twilio Content template we sent
 *      (agent_viewing_confirm or pii_deletion_approval). Twilio includes
 *      `OriginalRepliedMessageSid` so we look up the matching record.
 *
 *   2. Free-text fallback. The "Reassign" action is intentionally not a
 *      quick-reply button (Meta caps at 3) — agent texts "REASSIGN" to
 *      reassign their most recent pending viewing. Same pattern can
 *      handle "SUGGEST <time>" or other future text fallbacks.
 *
 * Mirrors the DB writes in apps/api/src/routes/slack-action.ts so an
 * agent migrating from Slack to WhatsApp sees identical downstream
 * behavior (viewing status updates, lead notifications, conversation
 * state, etc.).
 */

export interface AgentInboundResult {
  /** What we did with this message. Useful for logging + tests. */
  outcome:
    | "viewing_confirmed"
    | "viewing_rejected"
    | "viewing_reschedule_requested"
    | "viewing_reassigned"
    | "viewing_reassign_no_other_agent"
    | "pii_approved"
    | "pii_held"
    | "ignored_no_correlation"
    | "ignored_unknown_payload"
    | "ignored_free_text";
  /** Human-readable detail to include in logs / tests. */
  detail: string;
  /** Viewing or lead this action targeted, if any. */
  targetId?: string;
}

export interface AgentInboundArgs {
  db: Database;
  log: Logger;
  agentId: string;
  agentName: string;
  brokerageId: string;
  /** Twilio's From phone after stripping `whatsapp:` prefix. */
  fromPhone: string;
  /** Plain-text body. Empty if pure button-tap. */
  body: string;
  /** Quick-reply button id (e.g. "viewing_confirm", "pii_approve"). */
  buttonPayload: string | null;
  /** SID of OUR template that the agent replied to. */
  repliedToMessageSid: string | null;
}

/**
 * Main entry. Returns an outcome string so the caller can log it cleanly
 * and tests can assert it without parsing logs.
 */
export async function handleAgentInbound(args: AgentInboundArgs): Promise<AgentInboundResult> {
  // Path 1: button tap. We require BOTH the payload and the
  // OriginalRepliedMessageSid — without the SID we can't disambiguate
  // which viewing the agent is responding to (multiple may be pending).
  if (args.buttonPayload) {
    return await handleButtonTap(args);
  }

  // Path 2: free-text fallback. Currently only "REASSIGN".
  const trimmed = args.body.trim().toUpperCase();
  if (trimmed === "REASSIGN") {
    return await handleReassignByFreeText(args);
  }

  // Anything else from an agent we ignore. We don't want agents
  // accidentally triggering the lead consent gate or the qualification
  // flow, and we don't want to be a generic chat surface for them.
  args.log.info("agent inbound: free-text not actionable", {
    agent_id: args.agentId,
    body_preview: args.body.slice(0, 80),
  });
  return {
    outcome: "ignored_free_text",
    detail: `unrecognized free-text from agent (preview: ${args.body.slice(0, 40)})`,
  };
}

async function handleButtonTap(args: AgentInboundArgs): Promise<AgentInboundResult> {
  const payload = args.buttonPayload;
  if (!payload) {
    return { outcome: "ignored_unknown_payload", detail: "no payload" };
  }

  // PII actions don't need viewing correlation — the only thing we need
  // is the lead_id, which the slack-action handler today encodes in the
  // payload via `pii_approve:<lead_id>`. For WhatsApp we'll need a different
  // mechanism (covered in Day 4 — the WA branch of notifyPiiDeletionRequest
  // will store lead_id in viewing_confirmations or its own table). For Day 3
  // we just acknowledge the payload shape.
  if (payload === "pii_approve" || payload === "pii_hold") {
    if (!args.repliedToMessageSid) {
      return {
        outcome: "ignored_no_correlation",
        detail: "pii action with no OriginalRepliedMessageSid",
      };
    }
    // Day 4 will populate a pii_approval_requests table or similar to
    // resolve repliedToMessageSid → lead_id. For now, log the intent.
    args.log.info("agent inbound: pii action received (Day 4 wiring pending)", {
      agent_id: args.agentId,
      payload,
      replied_to: args.repliedToMessageSid,
    });
    return {
      outcome: payload === "pii_approve" ? "pii_approved" : "pii_held",
      detail: `pii ${payload} acknowledged; full handler lands Day 4`,
    };
  }

  // Viewing actions need the OriginalRepliedMessageSid to resolve which
  // viewing they refer to.
  if (
    payload === "viewing_confirm" ||
    payload === "viewing_suggest_time" ||
    payload === "viewing_reject"
  ) {
    if (!args.repliedToMessageSid) {
      return {
        outcome: "ignored_no_correlation",
        detail: `${payload} with no OriginalRepliedMessageSid; cannot resolve viewing`,
      };
    }

    const viewingId = await resolveViewingFromMessageSid(
      args.db,
      args.repliedToMessageSid,
      args.agentId,
    );
    if (!viewingId) {
      args.log.warn("agent inbound: button tap resolves to no viewing", {
        agent_id: args.agentId,
        payload,
        replied_to: args.repliedToMessageSid,
      });
      return {
        outcome: "ignored_no_correlation",
        detail: `no viewing matched provider_message_id=${args.repliedToMessageSid}`,
      };
    }

    if (payload === "viewing_confirm") {
      return await applyViewingConfirm({ ...args, viewingId });
    }
    if (payload === "viewing_reject") {
      return await applyViewingReject({ ...args, viewingId });
    }
    if (payload === "viewing_suggest_time") {
      return await applyViewingReschedule({ ...args, viewingId });
    }
  }

  args.log.warn("agent inbound: unknown button payload", {
    agent_id: args.agentId,
    payload,
  });
  return { outcome: "ignored_unknown_payload", detail: `unknown payload: ${payload}` };
}

/**
 * Resolves viewing_id from the SID of OUR template message that the agent
 * tapped a button on. Also enforces that the viewing was assigned to THIS
 * agent (defense-in-depth — Twilio webhooks are signature-verified, but
 * we shouldn't trust the agent's phone match alone).
 */
async function resolveViewingFromMessageSid(
  db: Database,
  providerMessageId: string,
  agentId: string,
): Promise<string | null> {
  const rows = await db
    .select({ viewingId: viewingConfirmations.viewingId, agentId: viewingConfirmations.agentId })
    .from(viewingConfirmations)
    .where(eq(viewingConfirmations.providerMessageId, providerMessageId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.agentId !== agentId) return null; // not yours to act on
  return row.viewingId;
}

interface ViewingActionArgs extends AgentInboundArgs {
  viewingId: string;
}

async function applyViewingConfirm(args: ViewingActionArgs): Promise<AgentInboundResult> {
  // Pull the viewing + lead context for the lead-facing notification.
  const ctx = await loadViewingActionContext(args.db, args.viewingId);
  if (!ctx) {
    return { outcome: "ignored_no_correlation", detail: "viewing not found" };
  }

  await args.db.transaction(async (tx) => {
    await tx
      .update(viewings)
      .set({
        status: "confirmed",
        agentResponseAt: new Date(),
        agentResponse: "confirmed",
      })
      .where(sql`${viewings.id} = ${args.viewingId}`);
    await tx
      .update(viewingConfirmations)
      .set({ respondedAt: new Date(), response: "confirmed" })
      .where(sql`${viewingConfirmations.viewingId} = ${args.viewingId}`);
    await tx
      .update(conversations)
      .set({ currentStep: "viewing_confirmed" })
      .where(sql`${conversations.id} = ${ctx.conversationId}`);
  });

  await sendLeadNote(
    args,
    ctx,
    `Confirmed — ${args.agentName} will see you for ${ctx.listingTitle} on ${ctx.scheduledAt.toISOString()}.`,
  );

  return {
    outcome: "viewing_confirmed",
    detail: `viewing ${args.viewingId} confirmed by ${args.agentName}`,
    targetId: args.viewingId,
  };
}

async function applyViewingReject(args: ViewingActionArgs): Promise<AgentInboundResult> {
  const ctx = await loadViewingActionContext(args.db, args.viewingId);
  if (!ctx) {
    return { outcome: "ignored_no_correlation", detail: "viewing not found" };
  }

  await args.db.transaction(async (tx) => {
    await tx
      .update(viewings)
      .set({
        status: "rejected",
        agentResponseAt: new Date(),
        agentResponse: "rejected",
        cancelledBy: "agent",
      })
      .where(sql`${viewings.id} = ${args.viewingId}`);
    await tx
      .update(viewingConfirmations)
      .set({ respondedAt: new Date(), response: "rejected" })
      .where(sql`${viewingConfirmations.viewingId} = ${args.viewingId}`);
  });

  await sendLeadNote(
    args,
    ctx,
    `Sorry, ${args.agentName} can't make that time. I can suggest some alternatives if you'd like.`,
  );

  return {
    outcome: "viewing_rejected",
    detail: `viewing ${args.viewingId} rejected by ${args.agentName}`,
    targetId: args.viewingId,
  };
}

async function applyViewingReschedule(args: ViewingActionArgs): Promise<AgentInboundResult> {
  const ctx = await loadViewingActionContext(args.db, args.viewingId);
  if (!ctx) {
    return { outcome: "ignored_no_correlation", detail: "viewing not found" };
  }

  // Mirrors slack-action.ts: rescheduling marks the viewing as 'rescheduled',
  // escalates the conversation to a human, and tells the lead the agent will
  // message them directly with a new time. Stage-3 simplification — the
  // alternative would be a full reschedule picker, but Sai's preference is
  // to let the human agent take it from here.
  await args.db.transaction(async (tx) => {
    await tx
      .update(viewings)
      .set({
        status: "rescheduled",
        agentResponseAt: new Date(),
        agentResponse: "reschedule_requested",
      })
      .where(sql`${viewings.id} = ${args.viewingId}`);
    await tx
      .update(viewingConfirmations)
      .set({ respondedAt: new Date(), response: "reschedule_requested" })
      .where(sql`${viewingConfirmations.viewingId} = ${args.viewingId}`);
    await tx
      .update(conversations)
      .set({ currentHandler: "human", state: "escalated" })
      .where(sql`${conversations.id} = ${ctx.conversationId}`);
  });

  await sendLeadNote(
    args,
    ctx,
    `${args.agentName} would like to suggest a different time and will message you directly.`,
  );

  return {
    outcome: "viewing_reschedule_requested",
    detail: `viewing ${args.viewingId} reschedule requested by ${args.agentName}`,
    targetId: args.viewingId,
  };
}

async function handleReassignByFreeText(args: AgentInboundArgs): Promise<AgentInboundResult> {
  // Find this agent's most recent pending viewing (status='proposed' or
  // 'rescheduled', not yet responded to). If there's exactly one, reassign
  // it. If zero or multiple, refuse and tell the agent.
  const pending = await args.db.execute<{ viewing_id: string }>(
    sql`SELECT v.id AS viewing_id
        FROM viewings v
        INNER JOIN viewing_confirmations vc ON vc.viewing_id = v.id
        WHERE v.agent_id = ${args.agentId}::uuid
          AND v.status IN ('proposed','rescheduled')
          AND vc.responded_at IS NULL
        ORDER BY vc.sent_at DESC
        LIMIT 2`,
  );
  const rows = pending as unknown as Array<{ viewing_id: string }>;

  if (rows.length === 0) {
    return {
      outcome: "ignored_free_text",
      detail: "REASSIGN typed but no pending viewings for this agent",
    };
  }
  if (rows.length > 1) {
    args.log.warn("agent inbound: REASSIGN ambiguous — multiple pending viewings", {
      agent_id: args.agentId,
      pending_count: rows.length,
    });
    return {
      outcome: "ignored_free_text",
      detail: "REASSIGN ambiguous — multiple pending viewings; ask the agent which one",
    };
  }

  const viewingId = rows[0]?.viewing_id;
  if (!viewingId) {
    return { outcome: "ignored_free_text", detail: "REASSIGN: no viewing id resolved" };
  }

  // Find the next active agent via round-robin (same RPC slack-action.ts uses).
  const next = (await args.db.execute<{ find_round_robin_agent: string | null }>(
    sql`SELECT find_round_robin_agent(${args.brokerageId}::uuid) AS find_round_robin_agent`,
  )) as unknown as Array<{ find_round_robin_agent: string | null }>;
  const newAgentId = next[0]?.find_round_robin_agent ?? null;

  if (!newAgentId || newAgentId === args.agentId) {
    return {
      outcome: "viewing_reassign_no_other_agent",
      detail: "no other active agent available to reassign to",
      targetId: viewingId,
    };
  }

  await args.db
    .update(viewings)
    .set({ agentId: newAgentId, agentResponseAt: new Date(), agentResponse: "reassigned" })
    .where(sql`${viewings.id} = ${viewingId}`);

  // The viewing-timeout cron will re-issue the agent_viewing_confirm to the
  // newly-assigned agent on its next tick (within 60s). Same Slack pattern.
  return {
    outcome: "viewing_reassigned",
    detail: `viewing ${viewingId} reassigned from ${args.agentName} to agent ${newAgentId}`,
    targetId: viewingId,
  };
}

interface ViewingActionContext {
  conversationId: string;
  leadId: string;
  leadPhone: string;
  listingTitle: string;
  scheduledAt: Date;
}

async function loadViewingActionContext(
  db: Database,
  viewingId: string,
): Promise<ViewingActionContext | null> {
  const rows = (await db.execute<{
    conversation_id: string;
    lead_id: string;
    lead_phone: string;
    listing_title: string;
    scheduled_at: Date;
  }>(
    sql`SELECT
          c.id AS conversation_id,
          v.lead_id,
          ld.phone AS lead_phone,
          l.title AS listing_title,
          v.scheduled_at
        FROM viewings v
        INNER JOIN leads ld ON ld.id = v.lead_id
        INNER JOIN listings l ON l.id = v.listing_id
        INNER JOIN conversations c ON c.lead_id = ld.id
        WHERE v.id = ${viewingId}::uuid
        LIMIT 1`,
  )) as unknown as Array<{
    conversation_id: string;
    lead_id: string;
    lead_phone: string;
    listing_title: string;
    scheduled_at: Date;
  }>;
  const r = rows[0];
  if (!r) return null;
  return {
    conversationId: r.conversation_id,
    leadId: r.lead_id,
    leadPhone: r.lead_phone,
    listingTitle: r.listing_title,
    scheduledAt: r.scheduled_at,
  };
}

async function sendLeadNote(
  args: AgentInboundArgs,
  ctx: ViewingActionContext,
  body: string,
): Promise<void> {
  try {
    await sendWhatsAppTwoPhase(args.db, {
      conversationId: ctx.conversationId,
      toPhone: ctx.leadPhone,
      body,
      log: args.log,
    });
  } catch (err) {
    args.log.warn("agent inbound: lead notification failed (DB state already updated)", {
      conversation_id: ctx.conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Lookup helper used by twilio-inbound.ts: is this From-phone an agent
 * for this brokerage? Returns the agent row if yes, null otherwise.
 *
 * Active-only — inactive agents (per H3) cannot drive actions. If an
 * inactive agent tries to confirm/reject/etc., we silently route to the
 * normal lead path (which will hit the consent gate / spam classifier
 * and probably no-op). This is fine because the agent shouldn't have
 * been DMed in the first place.
 */
export async function resolveAgentByPhone(
  db: Database,
  brokerageId: string,
  fromPhone: string,
): Promise<{ id: string; name: string } | null> {
  const rows = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      sql`${agents.brokerageId} = ${brokerageId}::uuid
          AND ${agents.phone} = ${fromPhone}
          AND ${agents.active} = true`,
    )
    .limit(1);
  return rows[0] ?? null;
}
