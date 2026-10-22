import { type Database, conversations, messages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import { recordAnthropicCost, usageFromResponse } from "../lib/cost";

/**
 * Rolling conversation memory (Phase 5, F6).
 *
 * get_conversation_context hands the brain the last CONTEXT_WINDOW messages
 * and nothing else, so past message 20 the pilot silently forgot the budget,
 * the objection, the viewing that fell through. conversations.context_summary
 * existed in the schema from day one and was never written.
 *
 * Now: once enough messages have accumulated past what the summary covers,
 * everything older than the most recent KEEP_RECENT is folded into the
 * summary (previous summary + the messages since, one cheap Haiku call) and
 * the prompt's per-turn block carries it. The refresh runs AFTER the reply
 * is sent, so it never adds to reply latency; a conversation that predates
 * the feature (or an eval case seeded with a long history) is caught up
 * once, before its next reply, by the same function called pre-prompt.
 */

/** Messages the RPC returns; the summary only has to cover what falls out of it. */
export const CONTEXT_WINDOW = 20;
/** The most recent messages stay verbatim and out of the summary. */
export const KEEP_RECENT = 10;

/**
 * Refresh when the unsummarised tail is about to outgrow the window — i.e.
 * the oldest unsummarised message would be the next to fall out of the
 * brain's view. Pure, so the rule is a unit test.
 */
export function needsSummaryRefresh(messageCount: number, unsummarisedCount: number): boolean {
  if (messageCount <= CONTEXT_WINDOW) return false;
  return unsummarisedCount >= CONTEXT_WINDOW;
}

const SUMMARY_PROMPT = `You maintain the working memory of an AI receptionist for a Dubai real-estate brokerage, over a WhatsApp conversation with a lead that has grown too long to keep in full.

You are given the previous memory (may be empty) and the messages that happened after it. Write the new memory: merge, do not append — the result replaces the previous memory entirely.

Keep, in this order, only what is still useful for continuing the conversation:
- the lead's requirements as stated: budget, area, bedrooms, transaction type, timeline, financing, must-haves and deal-breakers (parking, pets, view, floor…)
- listings or projects discussed and the lead's reaction to each
- anything agreed or promised by either side: viewings proposed or confirmed, documents to send, follow-ups
- objections, concerns, open questions still unanswered
- facts about the lead they volunteered (name, who they are buying for, where they live now)

Drop greetings, pleasantries, repeated menus and anything already superseded by a later message. Keep numbers exactly as the lead stated them. Write in English regardless of the conversation's language, as terse bullet points, at most 150 words. Output only the memory text.`;

const MAX_TOKENS = 400;

export interface SummaryRefreshResult {
  refreshed: boolean;
  summary: string | null;
  /** sent_at of the last message the summary covers, ISO; null when there is no summary. */
  through: string | null;
  /** Why no refresh happened (for logs). */
  reason?: "not_needed" | "nothing_to_fold" | "model_failed";
}

/**
 * Refresh the summary if the rule says so. One COUNT query when nothing is
 * due, so it is called twice per turn: after the reply is sent (the normal
 * path, off the latency budget) and before the prompt is built (a catch-up
 * that only fires when the post-reply refresh did not run — a thread that
 * predates the feature, a failed model call, an eval case seeded with a
 * long history).
 */
export async function maybeRefreshConversationSummary(
  db: Database,
  log: Logger,
  args: { conversationId: string; brokerageId: string },
): Promise<SummaryRefreshResult> {
  const state = await loadSummaryState(db, args.conversationId);
  if (!needsSummaryRefresh(state.messageCount, state.unsummarisedCount)) {
    return {
      refreshed: false,
      summary: state.summary,
      through: state.through?.toISOString() ?? null,
      reason: "not_needed",
    };
  }
  return refreshConversationSummary(db, log, args, state);
}

interface SummaryState {
  summary: string | null;
  through: Date | null;
  messageCount: number;
  unsummarisedCount: number;
}

async function loadSummaryState(db: Database, conversationId: string): Promise<SummaryState> {
  const rows = (await db.execute(
    sql`SELECT c.context_summary AS summary,
               c.context_summary_through AS through,
               (SELECT COUNT(*)::int FROM messages m WHERE m.conversation_id = c.id) AS message_count,
               (SELECT COUNT(*)::int FROM messages m
                 WHERE m.conversation_id = c.id
                   AND (c.context_summary_through IS NULL OR m.sent_at > c.context_summary_through)) AS unsummarised
          FROM conversations c
         WHERE c.id = ${conversationId}::uuid`,
  )) as unknown as Array<{
    summary: string | null;
    through: string | Date | null;
    message_count: number;
    unsummarised: number;
  }>;
  const r = rows[0];
  return {
    summary: r?.summary ?? null,
    through: r?.through ? new Date(r.through) : null,
    messageCount: Number(r?.message_count ?? 0),
    unsummarisedCount: Number(r?.unsummarised ?? 0),
  };
}

async function refreshConversationSummary(
  db: Database,
  log: Logger,
  args: { conversationId: string; brokerageId: string },
  state: SummaryState,
): Promise<SummaryRefreshResult> {
  // Everything after the previous summary, except the most recent KEEP_RECENT.
  const rows = await db
    .select({ direction: messages.direction, body: messages.body, sentAt: messages.sentAt })
    .from(messages)
    .where(
      state.through
        ? sql`${messages.conversationId} = ${args.conversationId}::uuid AND ${messages.sentAt} > ${state.through.toISOString()}::timestamptz AND ${messages.bodyAnonymized} IS NOT TRUE`
        : sql`${messages.conversationId} = ${args.conversationId}::uuid AND ${messages.bodyAnonymized} IS NOT TRUE`,
    )
    .orderBy(messages.sentAt);
  const toFold = rows.slice(0, Math.max(0, rows.length - KEEP_RECENT));
  if (toFold.length === 0) {
    return {
      refreshed: false,
      summary: state.summary,
      through: state.through?.toISOString() ?? null,
      reason: "nothing_to_fold",
    };
  }
  const transcript = toFold
    .filter((m) => m.direction !== "system" && m.body?.trim())
    .map((m) => `${m.direction === "outbound" ? "assistant" : "lead"}: ${m.body}`)
    .join("\n");
  const userText = `Previous memory:\n${state.summary ?? "(none)"}\n\nMessages since:\n${transcript}`;

  const env = getEnv();
  let text: string;
  try {
    const result = await callAnthropicWithRetry(
      {
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        max_tokens: MAX_TOKENS,
        system: SUMMARY_PROMPT,
        messages: [{ role: "user", content: userText }],
      },
      { log, maxRetries: 1, baseDelayMs: 200 },
    );
    try {
      await recordAnthropicCost(db, {
        brokerageId: args.brokerageId,
        conversationId: args.conversationId,
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        ...usageFromResponse(result.usage),
      });
    } catch (err) {
      log.warn("summary cost record failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    const block = result.content.find((c) => c.type === "text");
    text = block && block.type === "text" ? block.text.trim() : "";
  } catch (err) {
    // Memory is best-effort: the brain still sees the last CONTEXT_WINDOW
    // messages, and the next turn will try again.
    log.warn("conversation summary refresh failed", {
      conversation_id: args.conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
    return {
      refreshed: false,
      summary: state.summary,
      through: state.through?.toISOString() ?? null,
      reason: "model_failed",
    };
  }
  if (!text) {
    return {
      refreshed: false,
      summary: state.summary,
      through: state.through?.toISOString() ?? null,
      reason: "model_failed",
    };
  }

  const last = toFold[toFold.length - 1];
  const through = last?.sentAt ?? null;
  await db
    .update(conversations)
    .set({
      contextSummary: text,
      contextSummaryThrough: through,
      contextSummaryUpdatedAt: new Date(),
    })
    .where(sql`${conversations.id} = ${args.conversationId}::uuid`);
  log.info("conversation summary refreshed", {
    conversation_id: args.conversationId,
    folded_messages: toFold.length,
    summary_chars: text.length,
  });
  return { refreshed: true, summary: text, through: through ? through.toISOString() : null };
}
