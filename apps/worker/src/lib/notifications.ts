import { type Database, auditLog, brokerages, eq, sql, viewingConfirmations } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { postToChannel, sendViewingConfirmationDm } from "./slack";
import { sendOperatorTemplate } from "./wa-operator-send";

/**
 * Notification routing — the front door for every operator-facing message
 * the system sends. Each brokerage has a `notification_channel` setting
 * ('slack' | 'whatsapp' | 'both' | 'none') and these helpers route
 * accordingly.
 *
 * Per locked design decision #8 (2026-05-15), the system is migrating from
 * Slack to WhatsApp for all 4 notification flows. This file is the
 * abstraction that makes the migration safe and per-brokerage:
 *
 *   - 'slack'    → existing Slack code paths, behavior unchanged
 *   - 'whatsapp' → Twilio Content templates (WIRED in Day 4 of the rip-out;
 *                  Day 1 logs + audit-logs and returns)
 *   - 'both'     → fire BOTH paths (used during a single brokerage's
 *                  transition window, typically a week or two)
 *   - 'none'     → audit-logged only, no message sent (test envs)
 *
 * The 5 functions in this file map to the 4 notification categories from
 * the audit:
 *
 *   A. Agent-facing viewing-confirm DM     → notifyAgentViewingRequest
 *      (the only category with interactive buttons — Confirm / Reschedule
 *       / Reject / Reassign)
 *   B. Lead escalation alerts              → notifyLeadEscalation
 *      (rich card posted to leads channel / broker phone)
 *   C. PII deletion approval queue         → notifyPiiDeletionRequest
 *      (Approve / Hold buttons — admin-only)
 *   D. Operational broker alerts (text)    → notifyOperationalAlert
 *      (cost spike, AI paused, viewing timeout, daily report)
 *
 * Plus one extra:
 *   E. Agent-facing cancellation alert     → notifyAgentViewingCancelled
 *      (lead cancelled the viewing — the agent should know but no buttons)
 *
 * See ARCHITECTURE.md § Notification routing.
 */

export type NotificationChannel = "slack" | "whatsapp" | "both" | "none";

interface BrokerageRouting {
  brokerageId: string;
  notificationChannel: NotificationChannel;
  slackLeadsChannelId: string | null;
  slackAdminChannelId: string | null;
  brokerPhone: string | null;
}

/**
 * Resolve a brokerage's notification routing config. Cached per call;
 * callers should pass the routing through if they already have it
 * loaded to avoid the round-trip.
 */
export async function resolveBrokerageRouting(
  db: Database,
  brokerageId: string,
): Promise<BrokerageRouting | null> {
  const rows = await db
    .select({
      brokerageId: brokerages.id,
      notificationChannel: brokerages.notificationChannel,
      slackLeadsChannelId: brokerages.slackLeadsChannelId,
      slackAdminChannelId: brokerages.slackAdminChannelId,
      brokerPhone: brokerages.brokerPhone,
    })
    .from(brokerages)
    .where(eq(brokerages.id, brokerageId))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    brokerageId: r.brokerageId,
    notificationChannel: (r.notificationChannel ?? "whatsapp") as NotificationChannel,
    slackLeadsChannelId: r.slackLeadsChannelId,
    slackAdminChannelId: r.slackAdminChannelId,
    brokerPhone: r.brokerPhone,
  };
}

// ============================================================================
// A. Agent-facing viewing-confirm DM (the interactive one)
// ============================================================================

export interface AgentViewingRequestArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  agent: {
    id: string;
    name: string;
    phone: string;
    slackUserId: string | null;
  };
  viewing: {
    id: string;
    scheduledAt: Date;
  };
  listing: {
    title: string;
    area: string;
    priceAed: number;
    transaction: "sale" | "rent";
  };
  lead: {
    name: string | null;
    phone: string;
  };
  timezone: string;
}

export interface AgentViewingRequestResult {
  delivered: Array<{ channel: "slack" | "whatsapp"; ref: string }>;
  skipped: Array<{ channel: "slack" | "whatsapp"; reason: string }>;
}

export async function notifyAgentViewingRequest(
  args: AgentViewingRequestArgs,
): Promise<AgentViewingRequestResult> {
  const result: AgentViewingRequestResult = { delivered: [], skipped: [] };
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.agent.slackUserId) {
      result.skipped.push({ channel: "slack", reason: "agent has no slack_user_id" });
    } else {
      const sent = await sendViewingConfirmationDm({
        agentSlackUserId: args.agent.slackUserId,
        viewingId: args.viewing.id,
        leadName: args.lead.name,
        leadPhone: args.lead.phone,
        listingTitle: args.listing.title,
        listingArea: args.listing.area,
        listingPriceAed: args.listing.priceAed,
        listingTransaction: args.listing.transaction,
        scheduledAt: args.viewing.scheduledAt,
        timezone: args.timezone,
        log: args.log,
      });
      result.delivered.push({ channel: "slack", ref: `${sent.channel}/${sent.ts}` });
    }
  }

  if (want("whatsapp")) {
    const sid = getEnv().TWILIO_CONTENT_SID_AGENT_VIEWING_CONFIRM;
    if (!sid) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "agent_viewing_request",
        reason: "wa_template_sid_missing",
        envVar: "TWILIO_CONTENT_SID_AGENT_VIEWING_CONFIRM",
        viewingId: args.viewing.id,
        agentId: args.agent.id,
      });
      result.skipped.push({ channel: "whatsapp", reason: "wa_template_sid_missing" });
    } else if (!args.agent.phone) {
      result.skipped.push({ channel: "whatsapp", reason: "agent has no phone" });
    } else {
      const send = await sendOperatorTemplate({
        toPhone: args.agent.phone,
        contentSid: sid,
        contentVariables: {
          "1": args.lead.name ?? "Anonymous",
          "2": args.listing.title,
          "3": args.listing.area,
          "4": formatLocalScheduled(args.viewing.scheduledAt, args.timezone),
          "5": args.listing.transaction === "rent" ? "Rent" : "Sale",
          "6": `AED ${args.listing.priceAed.toLocaleString()}`,
        },
        log: args.log,
      });
      if (send.error) {
        result.skipped.push({ channel: "whatsapp", reason: `twilio: ${send.error}` });
      } else {
        // Store the Twilio MessageSid on viewing_confirmations so
        // agent-actions.ts can resolve viewing_id from
        // OriginalRepliedMessageSid when the agent taps a button.
        try {
          await args.db
            .update(viewingConfirmations)
            .set({ providerMessageId: send.twilioSid })
            .where(eq(viewingConfirmations.viewingId, args.viewing.id));
        } catch (err) {
          args.log?.warn("failed to store provider_message_id (send already succeeded)", {
            viewing_id: args.viewing.id,
            twilio_sid: send.twilioSid,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        result.delivered.push({ channel: "whatsapp", ref: send.twilioSid });
      }
    }
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "agent_viewing_request",
      reason: "channel_none",
      viewingId: args.viewing.id,
      agentId: args.agent.id,
    });
    result.skipped.push({ channel: "slack", reason: "channel_none" });
  }

  return result;
}

// ============================================================================
// B. Lead escalation alert (rich card with reason + profile + recent turns)
// ============================================================================

export interface LeadEscalationArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  reason: string;
  text: string;
  blocks: unknown[];
}

export async function notifyLeadEscalation(args: LeadEscalationArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.routing.slackLeadsChannelId) {
      args.log?.warn("lead_escalation skipped: no slack_leads_channel_id", {
        brokerage_id: args.routing.brokerageId,
      });
    } else {
      try {
        await postToChannel({
          channelId: args.routing.slackLeadsChannelId,
          text: args.text,
          blocks: args.blocks,
          log: args.log,
        });
      } catch (err) {
        args.log?.warn("lead_escalation slack post failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (want("whatsapp")) {
    const sid = getEnv().TWILIO_CONTENT_SID_LEAD_ESCALATION_ALERT;
    if (!sid) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "lead_escalation",
        reason: "wa_template_sid_missing",
        envVar: "TWILIO_CONTENT_SID_LEAD_ESCALATION_ALERT",
        escalationReason: args.reason,
      });
    } else if (!args.routing.brokerPhone) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "lead_escalation",
        reason: "broker_phone_missing",
        escalationReason: args.reason,
      });
    } else {
      const vars = extractEscalationVariables(args);
      await sendOperatorTemplate({
        toPhone: args.routing.brokerPhone,
        contentSid: sid,
        contentVariables: vars,
        log: args.log,
      });
    }
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "lead_escalation",
      reason: "channel_none",
      escalationReason: args.reason,
    });
  }
}

// ============================================================================
// C. PII deletion approval (admin-only, with Approve/Hold buttons)
// ============================================================================

export interface PiiDeletionRequestArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  text: string;
  blocks: unknown[];
}

export async function notifyPiiDeletionRequest(args: PiiDeletionRequestArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.routing.slackAdminChannelId) {
      args.log?.warn("pii_deletion skipped: no slack_admin_channel_id", {
        brokerage_id: args.routing.brokerageId,
      });
    } else {
      try {
        await postToChannel({
          channelId: args.routing.slackAdminChannelId,
          text: args.text,
          blocks: args.blocks,
          log: args.log,
        });
      } catch (err) {
        args.log?.warn("pii_deletion slack post failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (want("whatsapp")) {
    const sid = getEnv().TWILIO_CONTENT_SID_PII_DELETION_APPROVAL;
    if (!sid) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "pii_deletion_request",
        reason: "wa_template_sid_missing",
        envVar: "TWILIO_CONTENT_SID_PII_DELETION_APPROVAL",
      });
    } else if (!args.routing.brokerPhone) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "pii_deletion_request",
        reason: "broker_phone_missing",
      });
    } else {
      const vars = extractPiiVariables(args);
      await sendOperatorTemplate({
        toPhone: args.routing.brokerPhone,
        contentSid: sid,
        contentVariables: vars,
        log: args.log,
      });
    }
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "pii_deletion_request",
      reason: "channel_none",
    });
  }
}

// ============================================================================
// D. Operational broker alert (text only — cost spike, AI paused, viewing
//    timeout, daily report)
// ============================================================================

export interface OperationalAlertArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  // Which channel to target. 'admin' = slack_admin_channel_id, 'leads' =
  // slack_leads_channel_id. WA branch always targets brokerPhone.
  destination: "admin" | "leads";
  text: string;
  blocks?: unknown[];
}

export async function notifyOperationalAlert(args: OperationalAlertArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    const channelId =
      args.destination === "admin"
        ? args.routing.slackAdminChannelId
        : args.routing.slackLeadsChannelId;
    if (!channelId) {
      args.log?.warn("operational_alert skipped: no slack channel configured", {
        brokerage_id: args.routing.brokerageId,
        destination: args.destination,
      });
    } else {
      try {
        await postToChannel({ channelId, text: args.text, blocks: args.blocks, log: args.log });
      } catch (err) {
        args.log?.warn("operational_alert slack post failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (want("whatsapp")) {
    const sid = getEnv().TWILIO_CONTENT_SID_BROKER_ADMIN_ALERT;
    if (!sid) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "operational_alert",
        reason: "wa_template_sid_missing",
        envVar: "TWILIO_CONTENT_SID_BROKER_ADMIN_ALERT",
        destination: args.destination,
      });
    } else if (!args.routing.brokerPhone) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "operational_alert",
        reason: "broker_phone_missing",
        destination: args.destination,
      });
    } else {
      const { title, body } = splitOperationalText(args.text);
      const dashboardUrl =
        process.env.RAILWAY_PUBLIC_URL ?? "https://autometa-whatsappos.up.railway.app";
      await sendOperatorTemplate({
        toPhone: args.routing.brokerPhone,
        contentSid: sid,
        contentVariables: {
          "1": title,
          "2": body,
          "3": dashboardUrl,
        },
        log: args.log,
      });
    }
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "operational_alert",
      reason: "channel_none",
      destination: args.destination,
    });
  }
}

// ============================================================================
// E. Agent-facing cancellation alert (lead cancelled the viewing — text only,
//    no buttons; agent just needs to know)
// ============================================================================

export interface AgentViewingCancelledArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  agent: {
    id: string;
    phone: string;
    slackUserId: string | null;
  };
  text: string;
}

export async function notifyAgentViewingCancelled(args: AgentViewingCancelledArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.agent.slackUserId) {
      args.log?.warn("agent_viewing_cancelled skipped: agent has no slack_user_id", {
        agent_id: args.agent.id,
      });
    } else {
      try {
        await postToChannel({
          channelId: args.agent.slackUserId,
          text: args.text,
          log: args.log,
        });
      } catch {
        // ignore — cancellation is already persisted
      }
    }
  }

  if (want("whatsapp")) {
    // Reuse broker_admin_alert as the carrier template — it's a generic
    // text-with-CTA shape that fits "Lead cancelled the viewing on X".
    // No correlation needed (it's informational, no buttons).
    const sid = getEnv().TWILIO_CONTENT_SID_BROKER_ADMIN_ALERT;
    if (!sid) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "agent_viewing_cancelled",
        reason: "wa_template_sid_missing",
        envVar: "TWILIO_CONTENT_SID_BROKER_ADMIN_ALERT",
        agentId: args.agent.id,
      });
    } else if (!args.agent.phone) {
      await auditNotificationGap(args.db, args.routing, {
        kind: "agent_viewing_cancelled",
        reason: "agent_phone_missing",
        agentId: args.agent.id,
      });
    } else {
      const dashboardUrl =
        process.env.RAILWAY_PUBLIC_URL ?? "https://autometa-whatsappos.up.railway.app";
      await sendOperatorTemplate({
        toPhone: args.agent.phone,
        contentSid: sid,
        contentVariables: {
          "1": "Viewing cancelled",
          "2": args.text,
          "3": dashboardUrl,
        },
        log: args.log,
      });
    }
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "agent_viewing_cancelled",
      reason: "channel_none",
      agentId: args.agent.id,
    });
  }
}

// ============================================================================
// Internal: audit-log a notification that was suppressed or routed to a
// not-yet-wired channel. Lets us debug "why didn't broker X get the alert?"
// without having to grep the logs.
// ============================================================================

async function auditNotificationGap(
  db: Database,
  routing: BrokerageRouting,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(auditLog).values({
      brokerageId: routing.brokerageId,
      eventType: "broker_setting_change",
      actor: "system:notifications",
      metadata: {
        gap: true,
        notification_channel: routing.notificationChannel,
        ...metadata,
      },
    });
  } catch {
    // audit-log failure must not break the notification path
  }
  // Tell the type system we read sql so the import isn't dead.
  void sql;
}

// ============================================================================
// WA template variable builders. Each helper extracts the right variables
// from a notify* args object to fill the corresponding Twilio Content
// template's {{1}}/{{2}}/etc. placeholders.
//
// Truncation matters: WhatsApp template variables have practical limits
// (Meta rejects messages with vars >1024 chars; quick-reply button text is
// 20 chars). We truncate to safe lengths and append "..." when needed.
// ============================================================================

function formatLocalScheduled(d: Date, timezone: string): string {
  try {
    return d.toLocaleString("en-GB", {
      timeZone: timezone,
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return d.toISOString();
  }
}

/**
 * Extract WA variables for `lead_escalation_alert`. The Slack version
 * sends a rich block-kit card; the WA template carries 4 vars (lead name,
 * phone, reason, dashboard URL). We synthesize URL from the brokerage's
 * dashboard route + lead phone (we don't always have lead phone in the
 * args, so we fall back to a brokerage-level dashboard URL).
 */
function extractEscalationVariables(args: LeadEscalationArgs): Record<string, string> {
  const dashboardOrigin =
    process.env.RAILWAY_PUBLIC_URL ?? "https://autometa-whatsappos.up.railway.app";
  // Best-effort: try to pull lead name + phone from the Slack block fields.
  // The Slack block shape we built in tool-handlers/pre-checks/run is
  // `*Lead*\n{name}\n{phone}` in the first block field — we extract from the
  // text. If the shape ever changes, this falls back to "Lead" / "(unknown)".
  let leadName = "Lead";
  let leadPhone = "(unknown)";
  type Block = { type?: string; fields?: Array<{ type?: string; text?: string }> };
  const blocks = args.blocks as Block[];
  for (const b of blocks) {
    if (b?.type === "section" && Array.isArray(b.fields)) {
      for (const f of b.fields) {
        if (typeof f?.text === "string" && f.text.startsWith("*Lead*")) {
          // Format: "*Lead*\n{name}\n{phone}"
          const lines = f.text.split("\n");
          if (lines[1]) leadName = truncate(lines[1], 60);
          if (lines[2]) leadPhone = truncate(lines[2], 30);
        }
      }
    }
  }
  return {
    "1": leadName,
    "2": leadPhone,
    "3": truncate(args.reason, 60),
    "4": `${dashboardOrigin}/dashboard`,
  };
}

/**
 * Extract WA variables for `pii_deletion_approval`. Same Slack-block
 * inspection trick — read lead name/phone + excerpt from the rich Slack
 * card we already built.
 */
function extractPiiVariables(args: PiiDeletionRequestArgs): Record<string, string> {
  let leadName = "Lead";
  let leadPhone = "(unknown)";
  let excerpt = "";
  type Block = { type?: string; fields?: Array<{ type?: string; text?: string }> };
  const blocks = args.blocks as Block[];
  for (const b of blocks) {
    if (b?.type === "section" && Array.isArray(b.fields)) {
      for (const f of b.fields) {
        if (typeof f?.text === "string") {
          if (f.text.startsWith("*Lead*")) {
            const lines = f.text.split("\n");
            if (lines[1]) leadName = truncate(lines[1], 60);
            if (lines[2]) leadPhone = truncate(lines[2], 30);
          } else if (f.text.startsWith("*Excerpt*")) {
            excerpt = truncate(f.text.replace(/^\*Excerpt\*\n/, ""), 280);
          }
        }
      }
    }
  }
  return {
    "1": leadName,
    "2": leadPhone,
    "3": excerpt,
  };
}

/**
 * The operational alert helpers (cost-alert, daily-report, viewing-timeout)
 * pass a single `text` field but the broker_admin_alert template needs
 * title + body. Heuristic: split on the first "\n\n", or if absent, treat
 * the whole text as body and use a generic title.
 */
function splitOperationalText(text: string): { title: string; body: string } {
  const idx = text.indexOf("\n\n");
  if (idx > 0 && idx < 60) {
    return {
      title: truncate(text.slice(0, idx), 60),
      body: truncate(text.slice(idx + 2), 800),
    };
  }
  return { title: "Operational alert", body: truncate(text, 800) };
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}
