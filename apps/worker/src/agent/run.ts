import type Anthropic from "@anthropic-ai/sdk";
import { type Database, brokerages, conversations, leads, messages, sql } from "@whatsappos/db";
import {
  type AgentContext,
  type AgentResult,
  type Language,
  type Logger,
  getEnv,
} from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import { writeAudit } from "../lib/audit";
import { turnNow } from "../lib/clock";
import {
  checkDailyAnthropicSpendCap,
  checkPerConversationHourlyCost,
  recordAnthropicCost,
  usageFromResponse,
} from "../lib/cost";
import { loadAgentContext } from "../lib/db";
import { notifyLeadEscalation, resolveBrokerageRouting } from "../lib/notifications";
import { captureEvent } from "../lib/posthog";
import { type TurnTimer, createTurnTimer } from "../lib/turn-timer";
import { sendWhatsAppTwoPhase } from "../lib/twilio";
import { handleConsentGate } from "./consent";
import { checkEntailment, entailmentApplies } from "./entailment";
import {
  type GroundingRecord,
  groundingRecordsFromToolOutput,
  renderGroundedReply,
} from "./grounding";
import { normalizeInbound, setLeadLanguage } from "./input-normalize";
import { MAX_TRUNCATION_RETRIES, decideLanguageSwitch, maxTokensFor } from "./language-policy";
import { type PostCheckResult, runPostChecks } from "./post-checks";
import { runPreChecks } from "./pre-checks";
import { buildMessages, buildSystemPrompt } from "./prompts";
import { maybeRefreshConversationSummary, needsSummaryRefresh } from "./summary";
import { hasNewerInbound } from "./superseded";
import { dispatchTool } from "./tool-handlers";
import { TOOLS } from "./tools";
import {
  STATE_LISTING_FIRST,
  TEXT_FIRST_TOOLS,
  isFinalized,
  shouldHoldConfirmViewing,
  textBeforeTurnEndingTool,
  withTextAlreadySent,
} from "./turn-ending";

const MAX_TOOL_ITERATIONS = 6;

export interface InteractiveReplyContext {
  buttonPayload: string | null;
  buttonText: string | null;
  listId: string | null;
  repliedToMessageSid: string | null;
}

export interface RunAgentArgs {
  db: Database;
  log: Logger;
  conversationId: string;
  /** The freshly inserted inbound message id (so we can find its body + media). */
  messageId: string;
  /**
   * Set when the lead tapped a quick-reply button or selected a list item
   * (Phase 2+ Twilio interactive Content templates). Consent gate uses this
   * to short-circuit the Haiku classifier — a button press is unambiguous.
   */
  interactive?: InteractiveReplyContext | null;
}

/**
 * Main agent loop. Per CLAUDE.md operational rule 9, every Anthropic call is
 * preceded by H1 (daily cap) and H2 (per-conversation hourly cap) checks.
 *
 * Flow:
 *   1. Load AgentContext via get_conversation_context RPC (H5).
 *   2. Read the freshly inserted inbound's body and media.
 *   3. Normalize input (language detect; voice/image deferred to stage 5).
 *   4. If current_step is awaiting_consent, run the consent gate. Otherwise
 *      run the 9-step pre-check chain.
 *   5. H1 + H2 cost cap checks.
 *   6. Build the system prompt + messages, call Anthropic with tools.
 *   7. Tool-use loop (max 6 iterations). recordAnthropicCost on every call.
 *   8. Run post-checks (layer 1 regex + after-hours stamp + audit fields).
 *   9. sendWhatsAppTwoPhase (H4).
 *
 * Every path — AI reply, template short-circuit, fallback, throw — ends with
 * one "turn timing" log line (Phase 0 instrumentation) carrying per-stage
 * milliseconds plus model/tool call counts and wall time. AI replies also
 * persist the same snapshot under messages.agent_action_json.timing, so the
 * latency baseline can be computed from the DB per language and per stage.
 */
export async function runAgent(args: RunAgentArgs): Promise<AgentResult> {
  const timer = createTurnTimer();
  let outcome = "threw";
  try {
    const result = await runAgentInner(args, timer);
    outcome = "reason" in result ? `${result.kind}:${result.reason}` : result.kind;
    return result;
  } finally {
    args.log.info("turn timing", {
      conversation_id: args.conversationId,
      message_id: args.messageId,
      outcome,
      ...timer.snapshot(),
    });
  }
}

async function runAgentInner(args: RunAgentArgs, timer: TurnTimer): Promise<AgentResult> {
  const env = getEnv();
  const { db, log, conversationId, messageId } = args;
  const interactive = args.interactive ?? null;

  // 1. Load context
  const ctx = await loadAgentContext(db, conversationId);
  // Memory catch-up (Phase 5, F6): only when the thread overflows the window
  // and the post-reply refresh has not covered it yet. Decided from counts
  // loadAgentContext already fetched, so the common case costs nothing.
  if (needsSummaryRefresh(ctx.messageCount, ctx.unsummarisedCount)) {
    const memory = await maybeRefreshConversationSummary(db, log, {
      conversationId,
      brokerageId: ctx.brokerageId,
    });
    if (memory.refreshed && memory.summary && memory.through) {
      ctx.conversationSummary = { text: memory.summary, through: memory.through };
    }
  }

  // 2. Pull the inbound row's body + media
  const inboundRows = await db
    .select({
      body: messages.body,
      mediaUrls: messages.mediaUrls,
      mediaTypes: messages.mediaTypes,
    })
    .from(messages)
    .where(sql`${messages.id} = ${messageId}`)
    .limit(1);
  const inbound = inboundRows[0];
  timer.mark("load_context");
  if (!inbound) {
    log.error("inbound message not found", { message_id: messageId });
    return { kind: "silent", reason: "missing_message" };
  }

  // 3. Normalize — Whisper transcription, Sonnet vision description.
  const normalized = await normalizeInbound({
    inboundMessageId: messageId,
    inboundBody: inbound.body,
    mediaUrls: inbound.mediaUrls,
    mediaTypes: inbound.mediaTypes,
    currentLanguage: ctx.language,
    listingsSnapshot: ctx.listingsSnapshot,
    brokerageId: ctx.brokerageId,
    conversationId: ctx.conversationId,
    db,
    log,
  });
  // Sticky-language hysteresis (Phase 1, F10): the lead flips only on their
  // first message or on two consecutive inbounds with the same verdict, and
  // never on a short reply. The per-message verdict is recorded regardless.
  const previousInbound = [...ctx.recentMessages]
    .reverse()
    .find((m) => m.direction === "inbound" && m.id !== messageId);
  const languageDecision = decideLanguageSwitch({
    current: ctx.language,
    detected: normalized.detectedLanguageRaw,
    confidence: normalized.languageConfidence,
    body: normalized.effectiveBody,
    previousVerdict: previousInbound === undefined ? undefined : previousInbound.languageDetected,
  });
  if (languageDecision.switchTo) {
    await setLeadLanguage(db, ctx.leadId, languageDecision.switchTo);
    log.info("lead language switched", {
      conversation_id: ctx.conversationId,
      from: ctx.language,
      to: languageDecision.switchTo,
      reason: languageDecision.reason,
    });
    ctx.language = languageDecision.switchTo;
  } else if (normalized.detectedLanguageRaw && normalized.detectedLanguageRaw !== ctx.language) {
    log.info("lead language kept", {
      conversation_id: ctx.conversationId,
      current: ctx.language,
      detected: normalized.detectedLanguageRaw,
      reason: languageDecision.reason,
    });
  }
  // The language the lead wrote THIS message in. During the sticky-language
  // hysteresis window ctx.language lags the lead by one message by design
  // (F10) — fine for the model's reply, which mirrors the lead regardless,
  // but a TEMPLATE sent in place of a blocked reply must not arrive in the
  // stale language: the behavior-coverage eval caught a lead who had just
  // switched to Arabic getting the English human_handoff_ack.
  const replyLanguage: Language =
    normalized.detectedLanguageRaw === "en" ||
    normalized.detectedLanguageRaw === "ar" ||
    normalized.detectedLanguageRaw === "hi"
      ? normalized.detectedLanguageRaw
      : ctx.language;
  timer.mark("normalize");
  if (normalized.failed) {
    // Whisper or vision failure — escalate so a human can pick it up.
    log.warn("media handling failed; escalating", { conversation_id: ctx.conversationId });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // Patch the recent-messages copy in memory: normalizeInbound updated the
  // DB row body to the voice transcript / image description, but
  // ctx.recentMessages was loaded BEFORE Whisper ran and still holds the
  // pre-transcription empty body. Without this fix, buildMessages would
  // send empty user content to Anthropic for voice/image messages,
  // producing a 400 "user messages must have non-empty content" error
  // that falls through to the generic fallback template.
  if (normalized.effectiveBody) {
    for (let i = ctx.recentMessages.length - 1; i >= 0; i--) {
      const m = ctx.recentMessages[i];
      if (m && m.id === messageId) {
        m.body = normalized.effectiveBody;
        break;
      }
    }
  }

  // Phase 4: when the inbound is an interactive reply (list-picker tap),
  // append a "(selection_id: <listId>)" marker to the body the AI sees.
  // This lets Sonnet read the structured ID (e.g. an ISO date or time)
  // for follow-up tool calls — ask_viewing_time({date_iso}) needs the
  // exact ISO the lead tapped, not just the human-readable "Sat 13 May".
  // We patch the in-memory effectiveBody + the last ctx.recentMessages
  // entry; the DB body stays as the raw title (audit + dashboard show
  // what the lead saw).
  const selectionId = interactive?.listId ?? interactive?.buttonPayload ?? null;
  if (selectionId) {
    const marker = `\n(selection_id: ${selectionId})`;
    normalized.effectiveBody = `${normalized.effectiveBody}${marker}`;
    for (let i = ctx.recentMessages.length - 1; i >= 0; i--) {
      const m = ctx.recentMessages[i];
      if (m && m.id === messageId) {
        m.body = `${m.body ?? ""}${marker}`;
        break;
      }
    }
    log.info("interactive selection injected", {
      conversation_id: conversationId,
      selection_id: selectionId,
    });
  }

  // 4. Pre-checks ALWAYS run first — STOP regex, opted_out, ai_paused, and
  //    spam are compliance-critical and must execute regardless of consent
  //    state. The chain returns shortCircuit=true with reason='consent_pending'
  //    when the conversation is awaiting consent, at which point we route to
  //    the consent gate. (Bug previously: consent gate ran before pre-checks
  //    for new conversations, so STOP-as-first-message bypassed the STOP
  //    regex entirely.)
  const pre = await runPreChecks({
    ctx,
    inboundBody: normalized.effectiveBody,
    interactive: interactive
      ? { buttonPayload: interactive.buttonPayload, listId: interactive.listId }
      : null,
    db,
    log,
  });
  let implicitConsentDisclosure = false;
  if (pre.shortCircuit) {
    if (pre.reason === "consent_pending") {
      const route = await handleConsentGate({
        ctx,
        inboundBody: normalized.effectiveBody,
        interactive,
        db,
        log,
      });
      if (
        route.kind === "send_welcome" ||
        route.kind === "send_short_gate" ||
        route.kind === "ack_human" ||
        route.kind === "ack_opt_out"
      ) {
        return await sendTemplate(db, log, ctx, route.templateKey);
      }
      // route.kind === 'proceed_ai' — fall through into the agent loop after
      // refreshing context (consent.ts updated current_step/handler).
      implicitConsentDisclosure = route.implicit;
      const refreshed = await loadAgentContext(db, conversationId);
      Object.assign(ctx, refreshed);
    } else if (pre.replyTemplateKey) {
      return await sendTemplate(db, log, ctx, pre.replyTemplateKey);
    } else {
      return { kind: "silent", reason: pre.reason };
    }
  }
  timer.mark("prechecks");

  // 5. H1 + H2 cost caps BEFORE invoking Sonnet — and again before every
  //    further iteration of the tool loop (enforceSpendCaps).
  const capped = await enforceSpendCaps(db, log, ctx, 0);
  if (capped) return capped;
  timer.mark("caps");

  // 6. Build prompt + messages. One clock reading per turn (pinned by
  //    EVAL_FIXED_NOW under the eval harness) so prompt and post-checks agree.
  const now = turnNow();
  const prompt = buildSystemPrompt({ ctx, now });
  let turnContext = prompt.dynamic;
  if (implicitConsentDisclosure) {
    // Lead skipped the welcome menu and went straight to a substantive
    // request. Open with one short line acknowledging you're the AI
    // receptionist before answering the question they actually asked.
    turnContext += `\n\n## This turn only

The lead has not seen the welcome menu. Open your reply with one short line: identify yourself as the AI receptionist for the brokerage and note that an agent will take over once free. Then immediately address what they asked. Do not paste the menu; do not ask them to pick 1 or 2.`;
  }
  // Two system blocks (Phase 5): the static prefix carries the cache
  // breakpoint — tools + instructions + brokerage + inventory are identical
  // for every turn of every conversation in this brokerage and language, so
  // after the first call in a five-minute window they are read from cache at
  // a tenth of the price or less. The per-turn block (state, lead summary,
  // clock) follows the breakpoint and is never cached. The pilot cached one
  // block containing a timestamp with seconds: a cache write on every call.
  //
  // cache_control isn't in the SDK's TextBlockParam type yet but is
  // supported by the API. Cast through unknown to preserve runtime.
  const systemBlocks: Anthropic.Messages.TextBlockParam[] = [];
  if (prompt.static) {
    systemBlocks.push({
      type: "text",
      text: prompt.static,
      cache_control: { type: "ephemeral" },
    } as unknown as Anthropic.Messages.TextBlockParam);
  }
  systemBlocks.push({ type: "text", text: turnContext });
  const baseMessages = buildMessages({ ctx });
  timer.mark("prompt");

  // 7. Tool-use loop
  //
  // Everything a reply may reference (Phase 3): the inventory snapshot the
  // prompt already shows, then every listing/project a tool returns this
  // turn. Render resolves placeholders against these; the numeric guard
  // derives its whitelist from the same set, so the two can never disagree.
  // Snapshot rows carry no sqft — a sqft placeholder on a listing the model
  // never fetched fails with missing_value, which forces the
  // get_listing_details call. Exactly the behaviour we want.
  const groundingRecords: GroundingRecord[] = ctx.listingsSnapshot.map((l) => ({
    kind: "listing" as const,
    id: l.id,
    refNo: l.refNo,
    name: l.title,
    building: null,
    priceAed: l.priceAed,
    sqft: null,
    bedrooms: l.bedrooms,
    bathrooms: null,
  }));
  const toolListingsAccumulator: Array<{
    id: string;
    building?: string | null;
    priceAed?: number;
    sqft?: number | null;
  }> = [];
  const agentActionLog: Array<{ tool: string; input: unknown; output: unknown }> = [];

  const convMessages = [...baseMessages] as Anthropic.Messages.MessageParam[];
  let finalText = "";
  // F9: a reply cut off at max_tokens is retried once with double the budget,
  // then escalated — never sent to the lead as if it were complete.
  let truncationRetries = 0;
  // Phase 3: one shot at fixing invalid placeholders before escalating.
  let placeholderRetries = 0;
  let confirmViewingHeld = false;
  for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
    if (iter > 0) {
      // Every brain call is preceded by the caps, not just the first (F8).
      // The cost of the previous iteration is already in cost_tracking.
      const cappedMidLoop = await enforceSpendCaps(db, log, ctx, iter);
      if (cappedMidLoop) return cappedMidLoop;
    }
    let response: Awaited<ReturnType<typeof callAnthropicWithRetry>>;
    try {
      response = await timer.model(() =>
        callAnthropicWithRetry(
          {
            model: env.ANTHROPIC_MODEL_BRAIN,
            // Bot replies are typically <150 words; a tight budget speeds up
            // generation and discourages rambling. Arabic/Hindi get more
            // (denser tokenisation), and a truncation retry doubles it.
            max_tokens: maxTokensFor(ctx.language, truncationRetries),
            system: systemBlocks,
            tools: TOOLS,
            messages: convMessages,
          },
          { log, maxRetries: 3 },
        ),
      );
    } catch (err) {
      // Anthropic 3x retry exhausted — outage fallback chain (G8).
      // Full error detail logged so the cause can be diagnosed without
      // needing Sentry / Anthropic dashboard access. Common causes:
      //   - rate limit (429) — fix: H1 cap was supposed to prevent this
      //   - max_tokens exceeded — fix: tighten max_tokens or system prompt
      //   - timeout — fix: investigate latency
      //   - 5xx — Anthropic genuinely down
      //   - 400 invalid_request — usually our code (e.g. messages array shape)
      const errMsg = err instanceof Error ? err.message : String(err);
      const errStack = err instanceof Error ? err.stack : undefined;
      log.error("anthropic call failed after retries", {
        conversation_id: ctx.conversationId,
        message_count: convMessages.length,
        iteration: iter,
        err: errMsg,
        err_stack: errStack?.slice(0, 800),
      });
      return await handleAnthropicOutage(db, log, ctx);
    }

    // Track cost on each call — including the prompt-cache tokens the
    // cache_control above produces (Phase 0; previously dropped).
    if (response.usage) {
      await recordAnthropicCost(db, {
        brokerageId: ctx.brokerageId,
        conversationId: ctx.conversationId,
        model: env.ANTHROPIC_MODEL_BRAIN,
        ...usageFromResponse(response.usage),
      });
    }

    if (response.stop_reason === "max_tokens") {
      if (truncationRetries < MAX_TRUNCATION_RETRIES) {
        truncationRetries += 1;
        log.warn("agent reply truncated at max_tokens; retrying with a larger budget", {
          conversation_id: ctx.conversationId,
          language: ctx.language,
          iteration: iter,
          next_max_tokens: maxTokensFor(ctx.language, truncationRetries),
        });
        // Nothing was appended to convMessages, so the retry re-sends the same turn.
        continue;
      }
      log.error("agent reply truncated after retry; escalating", {
        conversation_id: ctx.conversationId,
        language: ctx.language,
        iteration: iter,
      });
      await escalateConversation(db, ctx.conversationId, ctx.leadId);
      return await sendTemplate(db, log, ctx, "human_handoff_ack");
    }

    if (response.stop_reason === "tool_use") {
      const toolUses = response.content.filter(
        (c): c is Anthropic.Messages.ToolUseBlock => c.type === "tool_use",
      );
      // Append assistant turn (it must include the tool_use blocks).
      convMessages.push({
        role: "assistant",
        content: response.content as Anthropic.Messages.ContentBlock[],
      });

      // Text written next to a picker or send_brochures IS the reply — the
      // tool ends the turn, so there is no later iteration for it. Guard it
      // like any reply and send it now, ahead of the buttons/brochures the
      // tool sends. The pilot dropped it (turn-ending.ts has the story).
      const rawLeadText = textBeforeTurnEndingTool(response.content);
      let leadTextSent = false;
      if (rawLeadText) {
        // Phase 3: placeholders resolve against what the tools returned in
        // PREVIOUS iterations (this iteration's tools haven't run yet). An
        // unresolved reference here escalates directly — there is no clean
        // way to regenerate half a response whose tools are about to send.
        const earlyRender = renderGroundedReply(rawLeadText, groundingRecords, ctx.language);
        if (earlyRender.unresolved.length > 0) {
          return await blockUngroundedReply(
            db,
            log,
            ctx,
            messageId,
            {
              ok: false,
              reason: "unresolved_placeholder",
              ungroundedPrices: earlyRender.unresolved.map((u) => u.raw),
              ungroundedSqft: [],
              body: rawLeadText,
              groundedListingIds: [],
              afterHoursStamped: false,
            },
            rawLeadText,
            replyLanguage,
          );
        }
        const leadText = earlyRender.body;
        const early = runPostChecks({
          ctx,
          body: leadText,
          toolListings: toolListingsAccumulator,
          extraAllowedPrices: pricesSetThisTurn(agentActionLog),
          inboundBody: normalized.effectiveBody,
          now,
          log,
        });
        if (!early.ok) {
          return await blockUngroundedReply(
            db,
            log,
            ctx,
            messageId,
            early,
            leadText,
            replyLanguage,
          );
        }
        await sendWhatsAppTwoPhase(db, {
          conversationId: ctx.conversationId,
          toPhone: await getLeadPhone(db, ctx.leadId),
          body: early.body,
          groundedListingIds: early.groundedListingIds,
          agentActionJson: {
            tool_calls: [...agentActionLog],
            timing: timer.snapshot(),
            truncation_retries: truncationRetries,
            placeholder_retries: placeholderRetries,
            sent_before_tools: toolUses
              .filter((tu) => TEXT_FIRST_TOOLS.has(tu.name))
              .map((tu) => tu.name),
          },
          log,
        });
        leadTextSent = true;
      }

      // Dispatch all tools in this turn in parallel. They're independent —
      // mark_qualified writes to leads, get_matching_listings reads listings,
      // propose_viewing_slots reads brokerages — none read each other's
      // outputs in the same turn. Sequential was costing 1-3s per extra tool.
      const toolsCalledThisTurn = agentActionLog.map((a) => a.tool);
      const dispatched = await timer.tools(toolUses.length, () =>
        Promise.all(
          toolUses.map(async (tu) => {
            if (
              shouldHoldConfirmViewing({
                toolName: tu.name,
                hasLeadText: rawLeadText !== null,
                toolsCalledThisTurn,
                alreadyFired: confirmViewingHeld,
              })
            ) {
              confirmViewingHeld = true;
              log.info("confirm_viewing held: no listing text before the buttons", {
                conversation_id: ctx.conversationId,
              });
              return { tu, out: STATE_LISTING_FIRST as unknown };
            }
            const out = await dispatchTool(tu.name, (tu.input ?? {}) as Record<string, unknown>, {
              db,
              agentContext: ctx,
              log,
            });
            return { tu, out };
          }),
        ),
      );

      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const { tu, out } of dispatched) {
        agentActionLog.push({ tool: tu.name, input: tu.input, output: out });
        // Capture every listing-like thing the tool returned for grounding.
        // Pilot bug (found by the Phase 2 price probe): only `listings[]`
        // was collected, so get_listing_details — a single row, the most
        // direct factual tool — never grounded anything, and the guard
        // blocked the bot for correctly quoting the sqft it had just read.
        // Off-plan starting prices were missed the same way.
        for (const r of groundingRecordsFromToolOutput(out)) {
          groundingRecords.push(r);
          toolListingsAccumulator.push({
            id: r.id,
            building: r.building ?? null,
            priceAed: r.priceAed ?? undefined,
            sqft: r.sqft ?? null,
          });
        }
        // A text-first tool whose turn stays open (a picker that could not
        // send, or send_brochures, which always continues into the EOI ask)
        // had its text go out above, so the model's next message must not
        // repeat it.
        const forModel =
          leadTextSent && TEXT_FIRST_TOOLS.has(tu.name) && !isFinalized(out)
            ? withTextAlreadySent(out)
            : out;
        toolResults.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: JSON.stringify(forModel),
        });
      }
      convMessages.push({ role: "user", content: toolResults });

      // Special-case: escalate_to_human is terminal — no more agent loop.
      if (toolUses.some((tu) => tu.name === "escalate_to_human")) {
        return await sendTemplate(db, log, ctx, "human_handoff_ack");
      }

      // Phase 5 picker tools: handlers send the interactive Content
      // template to the lead directly and return { _finalized: true,
      // _messageId }. When that happens, end the turn — the picker IS
      // the final reply; no AI text follow-up. This avoids the awkward
      // "buttons + then a redundant text message" double-send.
      const finalizing = dispatched.find((d) => isFinalized(d.out));
      if (finalizing) {
        const msgId = (finalizing.out as { _messageId?: string })._messageId ?? "";
        log.info("agent loop finalized by picker tool", {
          conversation_id: ctx.conversationId,
          tool: finalizing.tu.name,
          message_id: msgId,
        });
        return { kind: "replied", messageId: msgId, twilioSid: "interactive" };
      }
      continue;
    }

    if (response.stop_reason === "end_turn") {
      const textBlock = response.content.find(
        (c): c is Anthropic.Messages.TextBlock => c.type === "text",
      );
      finalText = textBlock?.text ?? "";
      // Phase 3: a reply whose placeholders don't resolve is NOT sent. The
      // model gets the renderer's hints once - the usual failure is a key it
      // half-remembered - then the post-loop render escalates for real.
      const attempt = renderGroundedReply(finalText, groundingRecords, ctx.language);
      if (attempt.unresolved.length > 0 && placeholderRetries < 1) {
        placeholderRetries += 1;
        log.warn("reply had unresolved placeholders; regenerating once", {
          conversation_id: ctx.conversationId,
          iteration: iter,
          unresolved: attempt.unresolved.map((u) => u.raw),
        });
        const hints = attempt.unresolved.map((u) => `- ${u.hint}`).join("\n");
        convMessages.push({ role: "assistant", content: finalText });
        convMessages.push({
          role: "user",
          content: `SYSTEM VALIDATION - your reply was NOT sent. It contained placeholders that do not resolve:\n${hints}\nRewrite the complete reply now. Reference only ids/refs that appear in this conversation's tool results; if you need a fact you don't have, call the tool for it first.`,
        });
        continue;
      }
      break;
    }

    log.warn("unexpected stop_reason; ending loop", {
      stop_reason: response.stop_reason,
      conversation_id: ctx.conversationId,
    });
    break;
  }
  timer.mark("agent_loop");

  if (!finalText) {
    log.warn("agent loop produced no text; escalating", {
      conversation_id: ctx.conversationId,
    });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // 8. Phase 3 render: substitute placeholders from this turn's records.
  // Runs in BOTH grounding modes — in guard mode a well-behaved model wrote
  // no placeholders and this is a pass-through, which is also what makes
  // flipping the flag back a safe rollback. An unresolved reference was
  // already retried inside the loop; reaching here unresolved escalates.
  const rendered = renderGroundedReply(finalText, groundingRecords, ctx.language);
  if (rendered.unresolved.length > 0) {
    return await blockUngroundedReply(
      db,
      log,
      ctx,
      messageId,
      {
        ok: false,
        reason: "unresolved_placeholder",
        ungroundedPrices: rendered.unresolved.map((u) => u.raw),
        ungroundedSqft: [],
        body: finalText,
        groundedListingIds: [],
        afterHoursStamped: false,
      },
      finalText,
      replyLanguage,
    );
  }
  finalText = rendered.body;

  // 9. Layer 2 (Phase 3): qualitative entailment. Only when this turn's
  // records carry evidence to check against; fail-open inside, so an outage
  // or a missing cassette reads as "supported". A flagged claim escalates —
  // no regeneration: a model that invented an amenity once gets a human.
  if (entailmentApplies(groundingRecords, finalText)) {
    const verdict = await checkEntailment(finalText, groundingRecords, {
      log,
      cost: { db, brokerageId: ctx.brokerageId, conversationId: ctx.conversationId },
    });
    if (!verdict.supported) {
      return await blockUngroundedReply(
        db,
        log,
        ctx,
        messageId,
        {
          ok: false,
          reason: "unsupported_claim",
          ungroundedPrices: verdict.unsupportedClaims,
          ungroundedSqft: [],
          body: finalText,
          groundedListingIds: [],
          afterHoursStamped: false,
        },
        finalText,
        replyLanguage,
      );
    }
  }

  // 10. Post-checks (layer 1 numeric guard + audit fields) — the backstop
  // behind rendering: every substituted value came from the same records
  // the whitelist is built from, so a grounded render always passes.
  const post = runPostChecks({
    ctx,
    body: finalText,
    toolListings: toolListingsAccumulator,
    extraAllowedPrices: pricesSetThisTurn(agentActionLog),
    inboundBody: normalized.effectiveBody,
    now,
    log,
  });
  timer.mark("postchecks");
  if (!post.ok) {
    return await blockUngroundedReply(db, log, ctx, messageId, post, finalText, replyLanguage);
  }

  // Phase 8: the lead wrote again while this draft was being produced. Drop
  // it; the newer message's job replies with both messages in context.
  if (await hasNewerInbound(db, ctx.conversationId, messageId)) {
    log.info("reply superseded by a newer inbound; draft dropped", {
      conversation_id: ctx.conversationId,
      message_id: messageId,
    });
    return { kind: "silent", reason: "superseded" };
  }

  // 9. Two-phase outbound (H4)
  const sendResult = await sendWhatsAppTwoPhase(db, {
    conversationId: ctx.conversationId,
    toPhone: await getLeadPhone(db, ctx.leadId),
    body: post.body,
    groundedListingIds: [...new Set([...post.groundedListingIds, ...rendered.usedRecordIds])],
    agentActionJson: {
      tool_calls: agentActionLog,
      timing: timer.snapshot(),
      truncation_retries: truncationRetries,
      placeholder_retries: placeholderRetries,
    },
    log,
  });
  timer.mark("send");
  return { kind: "replied", messageId: sendResult.messageId, twilioSid: sendResult.twilioSid };
}

/**
 * Budget figures the model recorded THIS turn via mark_qualified. The bot
 * legitimately echoes them ("got it, AED 2M"), but ctx.leadSummary was loaded
 * before the loop ran, so the guard would not see them otherwise.
 */
function pricesSetThisTurn(actions: ReadonlyArray<{ tool: string; input: unknown }>): number[] {
  const out: number[] = [];
  for (const entry of actions) {
    if (entry.tool !== "mark_qualified" || !entry.input || typeof entry.input !== "object") {
      continue;
    }
    const inp = entry.input as { budget_max?: unknown; budget_min?: unknown };
    const max = typeof inp.budget_max === "number" ? inp.budget_max : Number(inp.budget_max);
    const min = typeof inp.budget_min === "number" ? inp.budget_min : Number(inp.budget_min);
    if (Number.isFinite(max)) out.push(max);
    if (Number.isFinite(min)) out.push(min);
  }
  return out;
}

/**
 * The guard blocked a draft (the final reply, or text written next to a
 * turn-ending tool): record why, hand the conversation to a human, alert
 * the brokerage, and send the lead the handoff template instead.
 */
async function blockUngroundedReply(
  db: Database,
  log: Logger,
  ctx: AgentContext,
  inboundMessageId: string,
  post: PostCheckResult,
  draft: string,
  replyLanguage: Language = ctx.language,
): Promise<AgentResult> {
  log.warn("post-check failed; escalating", {
    conversation_id: ctx.conversationId,
    reason: post.reason,
    ungrounded_prices: post.ungroundedPrices,
    ungrounded_sqft: post.ungroundedSqft,
  });
  // Keep the blocked draft and what tripped the guard on the inbound row
  // (messages.hallucination_check_result existed in the schema since day
  // one and was never written). Without it a block is invisible after the
  // fact: the lead gets the handoff template and nobody can see what the
  // bot wanted to say or which number was unsupported.
  await db
    .update(messages)
    .set({
      hallucinationCheckResult: JSON.stringify({
        layer: 1,
        reason: post.reason ?? "ungrounded_claim",
        ungrounded_prices: post.ungroundedPrices ?? [],
        ungrounded_sqft: post.ungroundedSqft ?? [],
        draft: draft.slice(0, 2000),
      }),
    })
    .where(sql`${messages.id} = ${inboundMessageId}`);
  await escalateConversation(db, ctx.conversationId, ctx.leadId);
  // Alert the brokerage's leads channel so a human can pick up. Without
  // this, post-check escalations were silent — the lead got the handoff
  // template but no one knew they had to act.
  await postPostCheckEscalationAlert({
    db,
    log,
    ctx,
    reason: post.reason ?? "ungrounded_claim",
    blockedDraft: draft,
  });
  // The blocked draft was written in the lead's language; the template that
  // replaces it must be too, even when the sticky ctx.language still lags.
  return await sendTemplate(db, log, { ...ctx, language: replyLanguage }, "human_handoff_ack");
}

/**
 * Anthropic outage fallback (product-design.md §2 G8).
 *
 *   1. Static template "ai_outage_fallback" via two-phase send.
 *   2. Mark conversation.current_step = 'ai_pending_recovery' and
 *      conversation.ai_outage_started_at if not already set.
 *   3. If outage has been running >5 min, escalate: set brokerages.ai_paused
 *      = true with reason='anthropic_outage', write audit_log(ai_paused),
 *      emit posthog outage_started. The ai-health cron will then probe
 *      Haiku on its 60s tick and auto-recover.
 */
async function handleAnthropicOutage(
  db: Database,
  log: Logger,
  ctx: AgentContext,
): Promise<AgentResult> {
  // Step 1: send the static template (also updates conversation state below).
  const templateResult = await sendTemplate(db, log, ctx, "ai_outage_fallback", {
    kind: "fallback",
    reason: "outage",
  });

  // Step 2: mark the conversation pending recovery.
  await db
    .update(conversations)
    .set({
      currentStep: "ai_pending_recovery",
      aiOutageStartedAt: sql`COALESCE(${conversations.aiOutageStartedAt}, now())`,
    })
    .where(sql`${conversations.id} = ${ctx.conversationId}`);

  // Step 3: if outage > 5 min old, pause the brokerage's AI.
  const startedRows = await db
    .select({ aiOutageStartedAt: conversations.aiOutageStartedAt })
    .from(conversations)
    .where(sql`${conversations.id} = ${ctx.conversationId}`)
    .limit(1);
  const startedAt = startedRows[0]?.aiOutageStartedAt;
  if (startedAt && Date.now() - startedAt.getTime() > 5 * 60 * 1000) {
    await markAiPaused(db, ctx.brokerageId, "anthropic_outage");
    await writeAudit(db, {
      brokerageId: ctx.brokerageId,
      eventType: "ai_paused",
      actor: "system",
      targetConversationId: ctx.conversationId,
      metadata: { reason: "anthropic_outage_5m" },
    });
    captureEvent({
      brokerageId: ctx.brokerageId,
      event: "outage_started",
      properties: { conversation_id: ctx.conversationId },
      log,
    });
    log.warn("anthropic outage >5 min — brokerage paused", {
      brokerage_id: ctx.brokerageId,
    });
  }
  return templateResult;
}

async function getLeadPhone(db: Database, leadId: string): Promise<string> {
  const rows = (await db.execute<{ phone: string }>(
    sql`SELECT phone FROM leads WHERE id = ${leadId}::uuid`,
  )) as unknown as Array<{ phone: string }>;
  const phone = rows[0]?.phone;
  if (!phone) throw new Error(`lead ${leadId} has no phone`);
  return phone;
}

/**
 * H1 (brokerage daily) and H2 (per-conversation hourly) spend caps. Returns
 * the result to send when a cap is hit, null when the call may proceed.
 * Called before the first brain call AND before every further loop
 * iteration (Phase 5, F8): the pilot checked once per turn and then made up
 * to six Sonnet calls past a cap that was already at $0.99 of $1.00.
 */
async function enforceSpendCaps(
  db: Database,
  log: Logger,
  ctx: AgentContext,
  iteration: number,
): Promise<AgentResult | null> {
  const daily = await checkDailyAnthropicSpendCap(db, ctx.brokerageId);
  if (daily.exceeded) {
    log.warn("H1 daily cap exceeded", {
      brokerage_id: ctx.brokerageId,
      iteration,
      today_usd: daily.today_usd,
      cap_usd: daily.cap_usd,
    });
    await markAiPaused(db, ctx.brokerageId, "daily_spend_cap_hit");
    await writeAudit(db, {
      brokerageId: ctx.brokerageId,
      eventType: "daily_spend_cap_hit",
      actor: "system",
      targetConversationId: ctx.conversationId,
      metadata: { today_usd: daily.today_usd, cap_usd: daily.cap_usd },
    });
    captureEvent({
      brokerageId: ctx.brokerageId,
      event: "cap_hit",
      properties: {
        kind: "daily_spend",
        today_usd: daily.today_usd,
        cap_usd: daily.cap_usd,
      },
      log,
    });
    return await sendTemplate(db, log, ctx, "ai_outage_fallback", {
      kind: "fallback",
      reason: "cap_hit",
    });
  }
  const hourly = await checkPerConversationHourlyCost(db, ctx.conversationId);
  if (hourly.exceeded) {
    log.warn("H2 per-conv hourly cap exceeded", {
      conversation_id: ctx.conversationId,
      iteration,
      last_hour_usd: hourly.last_hour_usd,
      cap_usd: hourly.cap_usd,
    });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    await writeAudit(db, {
      brokerageId: ctx.brokerageId,
      eventType: "per_conversation_cap_hit",
      actor: "system",
      targetConversationId: ctx.conversationId,
      targetLeadId: ctx.leadId,
      metadata: { last_hour_usd: hourly.last_hour_usd, cap_usd: hourly.cap_usd },
    });
    captureEvent({
      brokerageId: ctx.brokerageId,
      event: "cap_hit",
      properties: {
        kind: "per_conversation",
        last_hour_usd: hourly.last_hour_usd,
        cap_usd: hourly.cap_usd,
      },
      log,
    });
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }
  return null;
}

async function markAiPaused(db: Database, brokerageId: string, reason: string): Promise<void> {
  await db
    .update(brokerages)
    .set({ aiPaused: true, aiPausedReason: reason, aiPausedAt: new Date() })
    .where(sql`${brokerages.id} = ${brokerageId}`);
}

async function escalateConversation(
  db: Database,
  conversationId: string,
  leadId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`UPDATE conversations
          SET current_handler = 'escalated', state = 'escalated', updated_at = now()
          WHERE id = ${conversationId}::uuid`,
    );
    await tx.execute(sql`UPDATE leads SET escalated = true WHERE id = ${leadId}::uuid`);
  });
}

interface AgentContextLite {
  conversationId: string;
  brokerageId: string;
  leadId: string;
  language: "en" | "ar" | "hi";
}

/**
 * Look up a templated body in message_templates and send it via the two-phase
 * sender. Falls back to a hardcoded English placeholder if no row exists yet
 * (the templates seed in stage 2 fills these with placeholders, real copy
 * comes from Sai later).
 */
/**
 * Mapping of certain template keys to the Twilio Content template SID we
 * should use for an INTERACTIVE send (quick-reply buttons / list picker).
 * If the SID env var is unset for a key, we fall back to plain-text so the
 * flow still works in dev or with the SID temporarily missing.
 *
 * Phase 2 wires up just welcome_consent_gate. Phase 5 will add the
 * qualification pickers (bedrooms/financing/timeline) once they're wired
 * into a tool call. The viewing_confirm template is here so it auto-uses
 * buttons when the AI happens to invoke that template (Phase 5).
 */
interface InteractiveTemplateDescriptor {
  sid: string;
  sendVariablesFromBrokerage: boolean;
  actions: Array<{ id: string; title: string; description?: string }>;
}

function interactiveSidForTemplate(templateKey: string): InteractiveTemplateDescriptor | null {
  const env = getEnv();
  switch (templateKey) {
    case "welcome_consent_gate":
      return env.TWILIO_CONTENT_SID_WELCOME_MENU_V2
        ? {
            sid: env.TWILIO_CONTENT_SID_WELCOME_MENU_V2,
            sendVariablesFromBrokerage: true,
            actions: [
              { id: "start_ai", title: "Chat with AI now" },
              { id: "wait_human", title: "Wait for an agent" },
              { id: "opt_out", title: "Stop messaging" },
            ],
          }
        : null;
    default:
      return null;
  }
}

async function sendTemplate(
  db: Database,
  log: Logger,
  ctx: AgentContextLite,
  templateKey: string,
  override?: AgentResult,
): Promise<AgentResult> {
  const rows = (await db.execute<{ body: string }>(
    sql`SELECT body FROM message_templates
        WHERE template_key = ${templateKey}
          AND brokerage_id = ${ctx.brokerageId}::uuid
          AND (language = ${ctx.language} OR language = 'en')
        ORDER BY (language = ${ctx.language}) DESC
        LIMIT 1`,
  )) as unknown as Array<{ body: string }>;
  const rawBody =
    rows[0]?.body ??
    PLACEHOLDER_TEMPLATES[templateKey] ??
    PLACEHOLDER_TEMPLATES.fallback ??
    "Sorry, something went wrong.";
  const body = await substituteTemplate(db, ctx.brokerageId, rawBody);
  const phone = await getLeadPhone(db, ctx.leadId);

  // If this template has an interactive Content template configured, send
  // the buttons + list version. Lead sees the same body text but with
  // tappable buttons appended. The body text we pass in `bodySnapshot`
  // gets stored in messages.body so the AI loop's recentMessages context
  // sees what was sent (the buttons themselves are presentational).
  const interactive = interactiveSidForTemplate(templateKey);
  if (interactive) {
    const variables: Record<string, string> | undefined = interactive.sendVariablesFromBrokerage
      ? await loadBrokerageVariables(db, ctx.brokerageId)
      : undefined;
    const result = await sendWhatsAppTwoPhase(db, {
      conversationId: ctx.conversationId,
      toPhone: phone,
      content: {
        kind: "interactive",
        contentSid: interactive.sid,
        contentVariables: variables,
        bodySnapshot: body,
        actions: interactive.actions,
      },
      log,
    });
    if (override) return override;
    return { kind: "replied", messageId: result.messageId, twilioSid: result.twilioSid };
  }

  // Plain text fallback — original code path.
  const result = await sendWhatsAppTwoPhase(db, {
    conversationId: ctx.conversationId,
    toPhone: phone,
    body,
    log,
  });
  if (override) return override;
  return { kind: "replied", messageId: result.messageId, twilioSid: result.twilioSid };
}

/**
 * Loads the brokerage name + RERA permit as Twilio Content template
 * variables. The welcome_menu Content uses {{1}} = name, {{2}} = RERA.
 */
async function loadBrokerageVariables(
  db: Database,
  brokerageId: string,
): Promise<Record<string, string>> {
  const rows = (await db.execute<{ name: string; rera_permit: string | null }>(
    sql`SELECT name, rera_permit FROM brokerages WHERE id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<{ name: string; rera_permit: string | null }>;
  const b = rows[0];
  return {
    "1": b?.name ?? "Our brokerage",
    "2": b?.rera_permit ?? "",
  };
}

/**
 * Substitutes the {{brokerage_name}} and {{rera_permit}} placeholders that
 * appear in the welcome_consent_gate template. Other templates (viewing_*,
 * listing_status_changed, etc.) use placeholders the agent fills in directly
 * via tool calls; this helper only handles brokerage-level fields.
 */
async function substituteTemplate(
  db: Database,
  brokerageId: string,
  body: string,
): Promise<string> {
  if (!body.includes("{{")) return body;
  const rows = (await db.execute<{ name: string; rera_permit: string | null }>(
    sql`SELECT name, rera_permit FROM brokerages WHERE id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<{ name: string; rera_permit: string | null }>;
  const b = rows[0];
  if (!b) return body;
  return body
    .replaceAll("{{brokerage_name}}", b.name)
    .replaceAll("{{rera_permit}}", b.rera_permit ?? "");
}

/**
 * Posts a Slack alert when the post-check guard escalates a Sonnet reply
 * (e.g. ungrounded price, sqft, or building name). The lead receives the
 * human_handoff_ack template, but without this Slack alert no human knows
 * to pick up the conversation. Errors are logged and swallowed — Slack
 * outages must not block the outbound to the lead.
 */
async function postPostCheckEscalationAlert(args: {
  db: Database;
  log: Logger;
  ctx: AgentContext;
  reason: string;
  blockedDraft: string;
}): Promise<void> {
  const { db, log, ctx, reason, blockedDraft } = args;
  try {
    const routing = await resolveBrokerageRouting(db, ctx.brokerageId);
    if (!routing) {
      log.warn("post-check alert: brokerage not found", {
        conversation_id: ctx.conversationId,
      });
      return;
    }

    const leadRows = await db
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
      .where(sql`${leads.id} = ${ctx.leadId}`)
      .limit(1);
    const lead = leadRows[0];

    const recentTurns = ctx.recentMessages
      .slice(-6)
      .map((m) => {
        const who = m.direction === "inbound" ? "Lead" : m.direction === "outbound" ? "Bot" : "•";
        const text = m.bodyAnonymized ? "(deleted)" : m.body;
        return `*${who}:* ${text.length > 220 ? `${text.slice(0, 220)}…` : text}`;
      })
      .join("\n");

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
    const truncatedDraft =
      blockedDraft.length > 280 ? `${blockedDraft.slice(0, 280)}…` : blockedDraft;

    await notifyLeadEscalation({
      db,
      log,
      routing,
      reason: `post_check:${reason}`,
      text: `Lead needs a human (post-check blocked: ${reason})`,
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "Lead needs a human (auto-blocked)" },
        },
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*Lead*\n${lead?.name ?? "Anonymous"}\n${lead?.phone ?? "(unknown)"}`,
            },
            { type: "mrkdwn", text: `*Reason*\npost-check: ${reason}` },
          ],
        },
        { type: "section", text: { type: "mrkdwn", text: `*Profile so far*\n${profile}` } },
        {
          type: "section",
          text: { type: "mrkdwn", text: `*Bot draft (blocked)*\n${truncatedDraft}` },
        },
        { type: "divider" },
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Last ${ctx.recentMessages.slice(-6).length} turns*\n${recentTurns || "_(none)_"}`,
          },
        },
        {
          type: "actions",
          elements: [
            {
              type: "button",
              text: { type: "plain_text", text: "Open full thread" },
              url: threadUrl,
              action_id: `open_thread:${ctx.conversationId}`,
            },
          ],
        },
      ],
    });
  } catch (err) {
    log.error("post-check escalation alert failed", {
      conversation_id: ctx.conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

const PLACEHOLDER_TEMPLATES: Record<string, string> = {
  welcome_consent_gate:
    "[PLACEHOLDER welcome_consent_gate] Hi! This is Dubai Sky Realty. Reply 1 for our AI receptionist or 2 to wait for a human agent.",
  welcome_consent_gate_short:
    "[PLACEHOLDER welcome_consent_gate_short] Quick check — reply 1 for AI or 2 for HUMAN.",
  opt_out_ack: "[PLACEHOLDER opt_out_ack] You're opted out. We won't message you again.",
  human_handoff_ack:
    "[PLACEHOLDER human_handoff_ack] Got it — a human agent will be in touch shortly.",
  ai_outage_fallback:
    "[PLACEHOLDER ai_outage_fallback] Thanks for reaching out. We're catching up and will respond shortly.",
  fallback: "[PLACEHOLDER] Sorry, something went wrong on our side. We'll follow up.",
};
