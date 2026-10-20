import { type Database, conversations, sql } from "@whatsappos/db";
import type { AgentContext, Logger } from "@whatsappos/shared";
import { classifyConsent } from "./classifiers";

/**
 * Consent gate state machine per product-design.md §2.
 *
 * For new conversations (current_step='awaiting_consent') we either:
 *   - send the welcome menu (first inbound that isn't a STOP keyword), or
 *   - classify the lead's reply with Haiku and route accordingly.
 *
 * The orchestrator calls handleConsentGate BEFORE the regular pre-check
 * chain when current_step is awaiting_consent. The return value tells the
 * orchestrator whether to short-circuit (and with which template) or to
 * proceed into the agent loop with the implicit-consent disclosure prepended.
 */

export type ConsentRouteAction =
  | { kind: "send_welcome"; templateKey: "welcome_consent_gate" }
  | { kind: "ack_human"; templateKey: "human_handoff_ack" }
  | { kind: "ack_opt_out"; templateKey: "opt_out_ack" }
  | { kind: "send_short_gate"; templateKey: "welcome_consent_gate_short" }
  | { kind: "proceed_ai"; implicit: boolean };

/**
 * Optional interactive-reply context — set when the lead tapped a quick-
 * reply button on the welcome menu. The Twilio Content template assigns
 * stable IDs to each button (start_ai / wait_human / opt_out) which we
 * map directly here, skipping the Haiku classifier entirely. A button
 * tap is unambiguous so it's both faster (no LLM call) AND more reliable.
 */
export interface InteractiveReplyContext {
  buttonPayload: string | null;
  buttonText: string | null;
  listId: string | null;
  repliedToMessageSid: string | null;
}

export interface HandleConsentGateArgs {
  ctx: AgentContext;
  inboundBody: string;
  interactive?: InteractiveReplyContext | null;
  db: Database;
  log: Logger;
}

/**
 * Maps a welcome_menu button payload to the consent classifier's
 * outcome. IDs come from tools/setup-twilio-content.ts.
 */
function consentChoiceFromButton(payload: string | null): "ai" | "human" | "stop" | null {
  switch (payload) {
    case "start_ai":
      return "ai";
    case "wait_human":
      return "human";
    case "opt_out":
      return "stop";
    default:
      return null;
  }
}

export async function handleConsentGate(args: HandleConsentGateArgs): Promise<ConsentRouteAction> {
  const { ctx, inboundBody, interactive, db, log } = args;
  const cost = { db, brokerageId: ctx.brokerageId, conversationId: ctx.conversationId };

  // First inbound on a brand-new conversation: no AI reply yet, no consent_choice.
  // Classify it: if the lead skipped pleasantries and went straight into a
  // substantive request, proceed with implicit consent + a brief disclosure.
  // Otherwise send the welcome menu and stay in awaiting_consent.
  if (!ctx.consentChoice) {
    const { choice } = await classifyConsent(inboundBody, { log, cost });
    log.info("consent gate: first-message classified", {
      conversation_id: ctx.conversationId,
      choice,
    });
    if (choice === "substantive") {
      await applyConsent(db, ctx.conversationId, "ai_implicit", "ai");
      return { kind: "proceed_ai", implicit: true };
    }
    log.info("consent gate: sending welcome", { conversation_id: ctx.conversationId });
    await db
      .update(conversations)
      .set({
        consentChoice: "pending",
        currentStep: "awaiting_consent",
      })
      .where(sql`${conversations.id} = ${ctx.conversationId}`);
    return { kind: "send_welcome", templateKey: "welcome_consent_gate" };
  }

  // Pending consent: this inbound is the lead's response.
  if (ctx.consentChoice === "pending") {
    // Phase 2: if the lead TAPPED a quick-reply button on the welcome menu,
    // skip the Haiku classifier and route directly. Buttons are unambiguous.
    const buttonChoice = consentChoiceFromButton(interactive?.buttonPayload ?? null);
    const choice = buttonChoice ?? (await classifyConsent(inboundBody, { log, cost })).choice;
    log.info("consent gate: classified", {
      conversation_id: ctx.conversationId,
      choice,
      via: buttonChoice ? "button" : "classifier",
    });

    switch (choice) {
      case "ai":
        await applyConsent(db, ctx.conversationId, "ai", "ai");
        return { kind: "proceed_ai", implicit: false };

      case "substantive":
        // Lead skipped the menu and asked something concrete; proceed with a
        // disclosure prepended.
        await applyConsent(db, ctx.conversationId, "ai_implicit", "ai");
        return { kind: "proceed_ai", implicit: true };

      case "human":
        await applyConsent(db, ctx.conversationId, "human", "human");
        return { kind: "ack_human", templateKey: "human_handoff_ack" };

      case "stop":
        // Pre-checks STOP regex usually catches this, but Haiku may pick up a
        // phrasing the regex missed. Mirror the same outcome.
        await applyConsent(db, ctx.conversationId, "none", "none");
        return { kind: "ack_opt_out", templateKey: "opt_out_ack" };

      default:
        // ambiguous, emoji-only, or any unrecognized response
        return {
          kind: "send_short_gate",
          templateKey: "welcome_consent_gate_short",
        };
    }
  }

  // current_step says awaiting_consent but consent_choice is something other
  // than 'pending' (the orchestrator should have transitioned the step out).
  // Heal by treating consent as already given.
  if (ctx.consentChoice === "ai" || ctx.consentChoice === "ai_implicit") {
    return { kind: "proceed_ai", implicit: ctx.consentChoice === "ai_implicit" };
  }
  if (ctx.consentChoice === "human") {
    return { kind: "ack_human", templateKey: "human_handoff_ack" };
  }
  if (ctx.consentChoice === "none") {
    return { kind: "ack_opt_out", templateKey: "opt_out_ack" };
  }
  // Should be unreachable.
  return { kind: "send_short_gate", templateKey: "welcome_consent_gate_short" };
}

async function applyConsent(
  db: Database,
  conversationId: string,
  consentChoice: "ai" | "ai_implicit" | "human" | "none",
  currentHandler: "ai" | "human" | "none",
): Promise<void> {
  await db
    .update(conversations)
    .set({
      consentChoice,
      consentGivenAt: new Date(),
      currentHandler,
      currentStep:
        consentChoice === "ai" || consentChoice === "ai_implicit" ? "qualifying" : "awaiting_human",
    })
    .where(sql`${conversations.id} = ${conversationId}`);
}
