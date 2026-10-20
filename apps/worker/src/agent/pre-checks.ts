import { type Database, brokerages, conversations, leads, sql } from "@whatsappos/db";
import type { AgentContext, Logger, PreCheckResult } from "@whatsappos/shared";
import { writeAudit } from "../lib/audit";
import {
  notifyLeadEscalation,
  notifyPiiDeletionRequest,
  resolveBrokerageRouting,
} from "../lib/notifications";
import {
  classifyDeletionRequest,
  classifyInjection,
  classifyNegotiation,
  classifySpam,
} from "./classifiers";

/**
 * The 9-step pre-check chain per product-design.md §2:
 *   1. STOP keyword (regex)
 *   2. opted_out flag
 *   3. ai_paused flag
 *   4. spam classifier (Haiku)
 *   5. consent gate routing  -- handled in consent.ts (the run loop calls
 *      this BEFORE pre-checks for new conversations; pre-checks short
 *      circuits if current_step is awaiting_consent so that consent.ts
 *      can take over).
 *   6. HUMAN keyword (regex)
 *   7. current_handler != 'ai'
 *   8. negotiation/out-of-scope (Haiku)
 *   9. prompt injection (Haiku)
 *
 * First match wins; subsequent steps are skipped. The result tells the
 * orchestrator whether to short-circuit and which template to send (if any).
 */

// English/Arabic/Hindi opt-out keywords. Match as whole words (case-insensitive).
const STOP_REGEX = /\b(stop|unsubscribe|opt[\s-]?out|cancel|توقف|إلغاء|بند|बंद|रोको)\b/i;

// HUMAN keywords across English/Arabic/Hindi. The escalation match is
// "anchor + intent" — both must be present. This prevents false positives
// like "AI agent", "chatbot", or someone saying "I'm a real estate agent
// myself". Intent words like "talk to / speak to / want / need / call /
// connect with / get / give me" before the anchor are what mark a true
// human-handoff request.
//
// We also explicitly EXCLUDE leads who said AI/bot/automated/assistant
// right before the anchor (e.g. "AI agent" / "this AI" should NOT escalate).
const HUMAN_REGEX =
  /\b(?:talk|speak|chat|connect|contact|call|need|want|get|give\s*me|put\s*me|transfer|escalate|أريد|كلم|بدي|वकील|बात\s*करना|बंदा\s*चाहिए|बात\s*कर)\b[\s\S]{0,40}\b(?:human|real\s*person|person|live\s*agent|real\s*agent|إنسان|بشري|إنسان\s*حقيقي|असली\s*बंदा|इंसान)\b/i;
// Soft fallback: bare "human" still escalates because it's unambiguous.
// "agent" alone does NOT (too many false positives in real-estate context).
const HUMAN_FALLBACK_REGEX =
  /\b(human|real\s*person|live\s*agent|real\s*agent|real\s*human|إنسان\s*حقيقي|असली\s*इंसान)\b/i;
// Negative pattern — never escalate if the message refers to the AI itself.
const AI_REFERENCE_REGEX =
  /\b(ai|a\.\s*i\.?|bot|chatbot|chat\s*bot|assistant|automated|robot|ذكاء\s*اصطناعي|روبوت|एआई|बॉट|सहायक|ऑटोमेटेड)\b/i;

export interface PreChecksArgs {
  ctx: AgentContext;
  inboundBody: string;
  /**
   * Optional structured payload from a Twilio quick-reply / list-picker
   * tap. If present and the payload ID is one we created in our own
   * Content templates, the spam classifier is bypassed — the webhook is
   * signature-verified and the payload came from OUR UI, so it's
   * trustworthy by construction. Prevents Haiku from misreading our own
   * button labels (e.g. "Start with AI") as injection attempts.
   */
  interactive?: {
    buttonPayload: string | null;
    listId: string | null;
  } | null;
  db: Database;
  log: Logger;
}

// IDs we set in tools/setup-twilio-content.ts. A button tap returning
// one of these is unambiguously a lead choosing from a picker we sent.
const TRUSTED_INTERACTIVE_PAYLOADS = new Set([
  // welcome_menu (v1 + v2)
  "start_ai",
  "wait_human",
  "opt_out",
  // transaction_type_picker
  "buy_ready",
  "rent",
  "off_plan",
  // bedrooms_picker (v1 + v2)
  "studio",
  "1br",
  "2br",
  "3br",
  "4br",
  "5br_plus",
  "flexible_bedrooms",
  // budget_range_picker (off-plan + ready-property flows)
  "under_1m",
  "1_2m",
  "2_3m",
  "3_5m",
  "5_10m",
  "10m_plus",
  // financing_picker
  "cash",
  "mortgage",
  "both",
  // timeline_picker
  "within_month",
  "one_to_three",
  "just_looking",
  // viewing_confirm
  "yes_viewing",
  "more_listings",
  "talk_human",
]);

function isTrustedInteractiveReply(args: PreChecksArgs): boolean {
  const i = args.interactive;
  if (!i) return false;
  // Quick-reply button taps return a known payload ID.
  if (i.buttonPayload && TRUSTED_INTERACTIVE_PAYLOADS.has(i.buttonPayload)) {
    return true;
  }
  // List-picker taps (dates, times, listings) return an ID we generated
  // — ISO timestamps, UUIDs, or short keys. We trust any non-empty listId
  // since the webhook is signature-verified and the only way to get a
  // listId is by tapping an item in a Content template we created.
  if (i.listId && i.listId.length > 0) return true;
  return false;
}

export async function runPreChecks(args: PreChecksArgs): Promise<PreCheckResult> {
  const { ctx, inboundBody, db, log } = args;
  // Every classifier call below is charged to this conversation (Phase 0).
  const cost = { db, brokerageId: ctx.brokerageId, conversationId: ctx.conversationId };

  // Step 1: STOP keyword
  if (STOP_REGEX.test(inboundBody)) {
    await markOptedOut(db, ctx.leadId, "stop_keyword");
    log.info("pre-check stop keyword", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "stop", replyTemplateKey: "opt_out_ack" };
  }

  // Step 2: lead opted out (handled separately for analytics; STOP also flips
  // this, but a lead might also be flipped manually).
  const leadRow = await db
    .select({ optedOut: leads.optedOut })
    .from(leads)
    .where(sql`${leads.id} = ${ctx.leadId}`)
    .limit(1);
  if (leadRow[0]?.optedOut) {
    log.info("pre-check opted out", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "opted_out" };
  }

  // Step 3: brokerage AI paused
  const brokerageRow = await db
    .select({ aiPaused: brokerages.aiPaused })
    .from(brokerages)
    .where(sql`${brokerages.id} = ${ctx.brokerageId}`)
    .limit(1);
  if (brokerageRow[0]?.aiPaused) {
    log.info("pre-check ai paused", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "ai_paused" };
  }

  // Step 4: spam classifier
  // BUT: skip if the inbound is a structured tap from one of OUR Twilio
  // Content templates (signature-verified webhook + known payload ID).
  // Otherwise Haiku misreads our own button labels like "Start with AI"
  // as injection attempts and silently kills the conversation.
  if (!isTrustedInteractiveReply(args)) {
    const spam = await classifySpam(inboundBody, { log, cost });
    if (spam.spam) {
      await db
        .update(conversations)
        .set({ state: "spam" })
        .where(sql`${conversations.id} = ${ctx.conversationId}`);
      log.info("pre-check spam", {
        conversation_id: ctx.conversationId,
        kind: spam.kind,
      });
      return { shortCircuit: true, reason: "spam" };
    }
  } else {
    log.info("pre-check spam: bypassed (trusted interactive reply)", {
      conversation_id: ctx.conversationId,
      button_payload: args.interactive?.buttonPayload,
      list_id: args.interactive?.listId,
    });
  }

  // Step 5 (moved above consent gate): HUMAN keyword. A lead asking for a
  // human on their FIRST message should escalate immediately, not get
  // routed through the consent menu. STOP already runs before consent
  // (step 1); HUMAN follows the same precedence rule.
  //
  // Two-tier match:
  //   - Strong: intent verb (talk/speak/want/connect/...) + anchor (human/real person/...)
  //   - Fallback: bare "human" / "real person" / "live agent" alone
  // Negative gate: if the message also mentions "AI" / "bot" / "assistant"
  // referring to OUR bot, treat it as NOT a human-handoff request.
  const wantsHuman =
    !AI_REFERENCE_REGEX.test(inboundBody) &&
    (HUMAN_REGEX.test(inboundBody) || HUMAN_FALLBACK_REGEX.test(inboundBody));
  if (wantsHuman) {
    await escalateConversation(db, ctx.conversationId, ctx.leadId, {
      brokerageId: ctx.brokerageId,
      reason: "human_keyword",
      inboundBody,
      log,
    });
    log.info("pre-check human keyword", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "human_keyword", replyTemplateKey: "human_handoff_ack" };
  }

  // Step 6: consent gate routing. The orchestrator sees reason='consent_pending'
  // and hands off to consent.ts.
  if (ctx.currentStep === "awaiting_consent") {
    return { shortCircuit: true, reason: "consent_pending" };
  }

  // Step 7: handler != 'ai'
  if (ctx.currentHandler !== "ai" && ctx.currentHandler !== "none") {
    log.info("pre-check handler not ai", {
      conversation_id: ctx.conversationId,
      handler: ctx.currentHandler,
    });
    return { shortCircuit: true, reason: "handler_not_ai" };
  }

  // Step 8: negotiation / out-of-scope.
  //
  // We DELIBERATELY only run this classifier once the lead has been
  // qualified or is past matching. During the active qualification phase
  // (greeting/qualifying/matching), the classifier has a high false-positive
  // rate on budget statements like "around 2.5M" — Haiku flags them as
  // negotiation even when the lead is just stating their budget. Sonnet's
  // system prompt already instructs it to call escalate_to_human for true
  // negotiation, so the agent loop handles the genuine cases correctly.
  // Once the lead is matched/booking, the classifier is much more accurate
  // because the conversation is firmly past budget elicitation.
  const skipNegotiationCheck =
    ctx.currentStep === "greeting" ||
    ctx.currentStep === "qualifying" ||
    ctx.currentStep === "matching";
  if (!skipNegotiationCheck) {
    const neg = await classifyNegotiation(inboundBody, { log, cost });
    if (neg.category !== "ok") {
      await escalateConversation(db, ctx.conversationId, ctx.leadId, {
        brokerageId: ctx.brokerageId,
        reason: `negotiation:${neg.category}`,
        inboundBody,
        log,
      });
      log.info("pre-check escalation category", {
        conversation_id: ctx.conversationId,
        category: neg.category,
      });
      return {
        shortCircuit: true,
        reason: "negotiation",
        replyTemplateKey: "human_handoff_ack",
      };
    }
  }

  // Step 9: prompt injection
  const inj = await classifyInjection(inboundBody, { log, cost });
  if (inj.injection) {
    log.warn("pre-check injection attempt", { conversation_id: ctx.conversationId });
    await escalateConversation(db, ctx.conversationId, ctx.leadId, {
      brokerageId: ctx.brokerageId,
      reason: "prompt_injection",
      inboundBody,
      log,
    });
    return {
      shortCircuit: true,
      reason: "prompt_injection",
      replyTemplateKey: "human_handoff_ack",
    };
  }

  // Step 10 (G11 right-to-erasure): deletion request -> queue in #admin
  // Slack channel for Sai's approval; do NOT auto-delete. Returns silent
  // so the lead doesn't get an automated reply confirming deletion.
  const del = await classifyDeletionRequest(inboundBody, { log, cost });
  if (del.deletion_request) {
    log.warn("pre-check deletion request detected", {
      conversation_id: ctx.conversationId,
    });
    await queueDeletionForAdminApproval(db, ctx, inboundBody, log);
    return {
      shortCircuit: true,
      reason: "negotiation",
      replyTemplateKey: "human_handoff_ack",
    };
  }

  return { shortCircuit: false };
}

async function queueDeletionForAdminApproval(
  db: Database,
  ctx: AgentContext,
  inboundBody: string,
  log: Logger,
): Promise<void> {
  const routing = await resolveBrokerageRouting(db, ctx.brokerageId);
  const leadRows = await db
    .select({ phone: leads.phone, name: leads.name })
    .from(leads)
    .where(sql`${leads.id} = ${ctx.leadId}`)
    .limit(1);

  await writeAudit(db, {
    brokerageId: ctx.brokerageId,
    eventType: "pii_deletion_requested",
    actor: "system",
    targetLeadId: ctx.leadId,
    targetConversationId: ctx.conversationId,
    metadata: { excerpt: inboundBody.slice(0, 200) },
  });

  if (!routing) {
    log.warn("deletion request: brokerage routing not found", {
      conversation_id: ctx.conversationId,
    });
    return;
  }
  try {
    await notifyPiiDeletionRequest({
      db,
      log,
      routing,
      text: `PII deletion request from ${leadRows[0]?.name ?? "Anonymous"} (${leadRows[0]?.phone ?? "?"})`,
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "PII deletion request" },
        },
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*Lead*\n${leadRows[0]?.name ?? "Anonymous"}\n${leadRows[0]?.phone ?? ""}`,
            },
            {
              type: "mrkdwn",
              text: `*Excerpt*\n${inboundBody.slice(0, 280)}`,
            },
          ],
        },
        {
          type: "actions",
          block_id: `pii_deletion_${ctx.leadId}`,
          elements: [
            {
              type: "button",
              style: "primary",
              text: { type: "plain_text", text: "Approve deletion" },
              value: ctx.leadId,
              action_id: `pii_approve:${ctx.leadId}`,
              confirm: {
                title: { type: "plain_text", text: "Confirm" },
                text: {
                  type: "plain_text",
                  text: "This anonymizes phone+name and redacts every message body. Cannot be undone.",
                },
                confirm: { type: "plain_text", text: "Yes, delete" },
                deny: { type: "plain_text", text: "Cancel" },
              },
            },
            {
              type: "button",
              style: "danger",
              text: { type: "plain_text", text: "Reject" },
              value: ctx.leadId,
              action_id: `pii_reject:${ctx.leadId}`,
            },
          ],
        },
      ],
    });
  } catch (err) {
    log.error("deletion request: notification failed", {
      conversation_id: ctx.conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function markOptedOut(db: Database, leadId: string, _reason: string): Promise<void> {
  await db.update(leads).set({ optedOut: true }).where(sql`${leads.id} = ${leadId}`);
}

async function escalateConversation(
  db: Database,
  conversationId: string,
  leadId: string,
  meta?: { brokerageId: string; reason: string; inboundBody: string; log: Logger },
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`UPDATE conversations
          SET current_handler = 'escalated', state = 'escalated', updated_at = now()
          WHERE id = ${conversationId}::uuid`,
    );
    await tx.execute(sql`UPDATE leads SET escalated = true WHERE id = ${leadId}::uuid`);
  });
  if (meta) {
    await postPreCheckEscalationAlert({
      db,
      log: meta.log,
      brokerageId: meta.brokerageId,
      conversationId,
      leadId,
      reason: meta.reason,
      inboundBody: meta.inboundBody,
    });
  }
}

/**
 * Slack alert for escalations that originate from the pre-check chain
 * (HUMAN keyword, negotiation classifier, prompt injection). Mirrors the
 * card the escalate_to_human tool posts. Errors are logged and swallowed.
 */
async function postPreCheckEscalationAlert(args: {
  db: Database;
  log: Logger;
  brokerageId: string;
  conversationId: string;
  leadId: string;
  reason: string;
  inboundBody: string;
}): Promise<void> {
  try {
    const routing = await resolveBrokerageRouting(args.db, args.brokerageId);
    if (!routing) {
      args.log.warn("pre-check escalation alert: brokerage not found", {
        conversation_id: args.conversationId,
      });
      return;
    }

    const leadRows = await args.db
      .select({
        phone: leads.phone,
        name: leads.name,
        budgetMax: leads.budgetMax,
        area: leads.areaPreference,
        bedrooms: leads.bedrooms,
        timeline: leads.timeline,
        financing: leads.financing,
      })
      .from(leads)
      .where(sql`${leads.id} = ${args.leadId}`)
      .limit(1);
    const lead = leadRows[0];

    const profile = lead
      ? [
          lead.area ? `Area: *${lead.area}*` : null,
          lead.bedrooms ? `Beds: *${lead.bedrooms}*` : null,
          lead.budgetMax ? `Budget: *AED ${Number(lead.budgetMax).toLocaleString()}*` : null,
          lead.timeline ? `Timeline: *${lead.timeline}*` : null,
          lead.financing ? `Financing: *${lead.financing}*` : null,
        ]
          .filter(Boolean)
          .join("  ·  ") || "_(no fields captured yet)_"
      : "";

    const dashOrigin = process.env.RAILWAY_PUBLIC_URL ?? "http://localhost:8080";
    const threadUrl = `${dashOrigin}/chat/${encodeURIComponent(lead?.phone ?? "")}`;
    const truncated =
      args.inboundBody.length > 280 ? `${args.inboundBody.slice(0, 280)}…` : args.inboundBody;

    await notifyLeadEscalation({
      db: args.db,
      log: args.log,
      routing,
      reason: args.reason,
      text: `Lead needs a human (${args.reason})`,
      blocks: [
        { type: "header", text: { type: "plain_text", text: "Lead needs a human" } },
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*Lead*\n${lead?.name ?? "Anonymous"}\n${lead?.phone ?? "(unknown)"}`,
            },
            { type: "mrkdwn", text: `*Reason*\n${args.reason}` },
          ],
        },
        { type: "section", text: { type: "mrkdwn", text: `*Profile so far*\n${profile}` } },
        { type: "section", text: { type: "mrkdwn", text: `*Last lead message*\n${truncated}` } },
        { type: "divider" },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "Open full thread" },
              url: threadUrl,
              action_id: `open_thread:${args.conversationId}`,
            },
          ],
        },
      ],
    });
  } catch (err) {
    args.log.error("pre-check escalation alert failed", {
      conversation_id: args.conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
