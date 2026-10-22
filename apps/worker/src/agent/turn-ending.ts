import type Anthropic from "@anthropic-ai/sdk";

/**
 * Tools whose handler sends something to the lead itself and ends the turn
 * by returning `{ _finalized: true }`: the interactive pickers and
 * send_brochures. The agent loop needs to know them BEFORE dispatch — see
 * textBeforeTurnEndingTool. test/turn-ending.test.ts fails if a handler that
 * can finalize the turn is missing from this list.
 */
export const TURN_ENDING_TOOLS: ReadonlySet<string> = new Set([
  "send_brochures",
  "ask_transaction_type",
  "ask_intent",
  "ask_bedrooms",
  "ask_financing",
  "ask_budget_range",
  "ask_timeline",
  "ask_viewing_date",
  "ask_viewing_time",
  "confirm_viewing",
  "ask_eoi_interest",
]);

/**
 * The lead-facing text of an assistant response that also calls a
 * turn-ending tool, or null.
 *
 * Text written next to a turn-ending tool IS the model's reply: the tool
 * ends the turn, so there is no later iteration for that text to land in.
 * The pilot discarded it. Found by the Phase 2 price probe: a lead asked for
 * the exact price and size of a listing, the model wrote "AED 2,700,000,
 * 1,410 sqft" and called confirm_viewing, and the lead received only the
 * "Want me to set up a viewing?" buttons. The loop now sends this text first
 * (through the same guard as any reply), then lets the tool send its
 * buttons or brochures.
 *
 * Text next to an ordinary tool (get_matching_listings, mark_qualified) is
 * still not sent: the model wrote it before it had the data, and the loop
 * continues so the reply is written once the tool returns.
 */
export function textBeforeTurnEndingTool(
  content: ReadonlyArray<Anthropic.Messages.ContentBlock>,
): string | null {
  const endsTurn = content.some((c) => c.type === "tool_use" && TURN_ENDING_TOOLS.has(c.name));
  if (!endsTurn) return null;
  const text = content
    .filter((c): c is Anthropic.Messages.TextBlock => c.type === "text")
    .map((c) => c.text.trim())
    .filter((t) => t.length > 0)
    .join("\n\n");
  return text.length > 0 ? text : null;
}

/** True when a tool result ended the turn (the handler already sent the lead something). */
export function isFinalized(out: unknown): boolean {
  return (
    typeof out === "object" && out !== null && (out as { _finalized?: unknown })._finalized === true
  );
}

/**
 * What the model sees as the result of a turn-ending tool that could NOT
 * send (interactive messaging disabled, no calendar slots, bad input) after
 * its text already went out: the original result plus `text_already_sent`,
 * so the fallback it writes next is the one missing line, not a repeat.
 */
export function withTextAlreadySent(out: unknown): unknown {
  if (typeof out !== "object" || out === null || Array.isArray(out)) return out;
  return { ...(out as Record<string, unknown>), text_already_sent: true };
}
