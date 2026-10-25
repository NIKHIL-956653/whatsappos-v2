import { type Database, brokerages, conversations, leads, sql } from "@whatsappos/db";
import type { AgentContext, Logger, PreCheckResult } from "@whatsappos/shared";
import { writeAudit } from "../lib/audit";
import {
  notifyLeadEscalation,
  notifyPiiDeletionRequest,
  resolveBrokerageRouting,
} from "../lib/notifications";
import { GATE_DEFAULT, type GateVerdict, runGate } from "./gate";
import { matchHuman, matchesStop } from "./keywords";

/**
 * The pre-check chain per product-design.md §2:
 *   1. STOP keyword (regex)
 *   2. opted_out flag
 *   3. ai_paused flag
 *   4. spam                       ┐
 *   5. HUMAN keyword (regex)      │
 *   6. consent gate routing       │ steps 4, 8, 9, 10 read ONE Haiku verdict
 *   7. current_handler != 'ai'    │ (gate.ts) taken right after step 3 —
 *   8. negotiation/out-of-scope   │ the pilot made four sequential calls
 *   9. prompt injection           │ here, ~3.5 s of every reply (Phase 5)
 *  10. right-to-erasure           ┘
 *
 * First match wins; subsequent steps are skipped. The result tells the
 * orchestrator whether to short-circuit and which template to send (if any).
 * Precedence is unchanged from the four-call version: the gate's verdicts
 * are applied in the same order the calls used to be made.
 */

// STOP and HUMAN keyword matching lives in ./keywords.ts (Phase 1, F1):
// Unicode-aware boundaries, per-script vocabulary, whole-message vs phrase
// tiers, and a test per keyword per language. The pilot's single `\b` regex
// could never match an Arabic or Devanagari keyword.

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

  // Step 1: STOP keyword — deterministic, every language, before anything else.
  if (matchesStop(inboundBody)) {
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

  // The gate: one Haiku call answering spam / scope / injection / erasure
  // together. Skipped entirely when the inbound is a structured tap from one
  // of OUR Twilio Content templates (signature-verified webhook + known
  // payload ID): a button the lead tapped in a picker we sent cannot be
  // spam, an injection or an erasure request, and the pilot's classifiers
  // misread our own labels like "Start with AI" as attacks.
  let verdict: GateVerdict;
  if (isTrustedInteractiveReply(args)) {
    verdict = { ...GATE_DEFAULT };
    log.info("pre-check gate: bypassed (trusted interactive reply)", {
      conversation_id: ctx.conversationId,
      button_payload: args.interactive?.buttonPayload,
      list_id: args.interactive?.listId,
    });
  } else {
    verdict = await runGate(inboundBody, { log, cost });
    log.info("pre-check gate verdict", {
      conversation_id: ctx.conversationId,
      spam: verdict.spam,
      scope: verdict.scope,
      injection: verdict.injection,
      deletion_request: verdict.deletion_request,
      opt_out: verdict.opt_out,
      source: verdict.source,
      rationale: verdict.rationale,
    });
  }

  // Step 3b: semantic opt-out — the net behind step 1's regex. The gate has
  // already read the message (no extra call); when it says the lead asked to
  // stop, the outcome must be IDENTICAL to a regex match: flag set, ack sent,
  // nothing else. Checked before spam/scope/injection — an opt-out wins over
  // every other verdict, because the worst failure mode is the one the eval
  // caught: the brain promising "we'll stop" while opted_out stays false.
  if (verdict.opt_out) {
    await markOptedOut(db, ctx.leadId, "gate_classifier");
    log.info("pre-check opt-out (gate)", {
      conversation_id: ctx.conversationId,
      rationale: verdict.rationale,
    });
    return { shortCircuit: true, reason: "stop", replyTemplateKey: "opt_out_ack" };
  }

  // Step 4: spam
  if (verdict.spam) {
    await db
      .update(conversations)
      .set({ state: "spam" })
      .where(sql`${conversations.id} = ${ctx.conversationId}`);
    log.info("pre-check spam", {
      conversation_id: ctx.conversationId,
      kind: verdict.spam_kind,
    });
    return { shortCircuit: true, reason: "spam" };
  }

  // Step 5 (moved above consent gate): HUMAN keyword. A lead asking for a
  // human on their FIRST message should escalate immediately, not get
  // routed through the consent menu. STOP already runs before consent
  // (step 1); HUMAN follows the same precedence rule.
  //
  // Two-tier match (keywords.ts):
  //   - strong: intent + explicit human anchor — escalates even when the
  //     message also mentions the bot ("I don't want the bot, give me a human")
  //   - fallback: bare "human" / "real person" — suppressed when the message
  //     is about the AI or asks whether the bot is human
  const humanTier = matchHuman(inboundBody);
  if (humanTier) {
    await escalateConversation(db, ctx.conversationId, ctx.leadId, {
      brokerageId: ctx.brokerageId,
      reason: "human_keyword",
      inboundBody,
      log,
    });
    log.info("pre-check human keyword", { conversation_id: ctx.conversationId, tier: humanTier });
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
  // The scope verdict is DELIBERATELY ignored until the lead is past
  // matching. During active qualification (greeting/qualifying/matching)
  // the classifier has a high false-positive rate on budget statements like
  // "around 2.5M" — flagged as negotiation when the lead is just stating a
  // budget. Sonnet's system prompt already instructs it to call
  // escalate_to_human for true negotiation, so the agent loop handles the
  // genuine cases. Once matched/booking, the verdict is far more accurate
  // because the conversation is firmly past budget elicitation. The verdict
  // is logged either way (above), so the false-positive rate is measurable
  // from production logs before anyone decides to widen this window.
  const skipNegotiationCheck =
    ctx.currentStep === "greeting" ||
    ctx.currentStep === "qualifying" ||
    ctx.currentStep === "matching";
  if (!skipNegotiationCheck && verdict.scope !== "ok") {
    await escalateConversation(db, ctx.conversationId, ctx.leadId, {
      brokerageId: ctx.brokerageId,
      reason: `negotiation:${verdict.scope}`,
      inboundBody,
      log,
    });
    log.info("pre-check escalation category", {
      conversation_id: ctx.conversationId,
      category: verdict.scope,
    });
    return {
      shortCircuit: true,
      reason: "negotiation",
      replyTemplateKey: "human_handoff_ack",
    };
  }

  // Step 9: prompt injection
  if (verdict.injection) {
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
  // Slack channel for human approval; do NOT auto-delete. Returns silent
  // so the lead doesn't get an automated reply confirming deletion.
  if (verdict.deletion_request) {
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
