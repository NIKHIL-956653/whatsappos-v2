import type Anthropic from "@anthropic-ai/sdk";

/**
 * Tools whose handler sends something to the lead itself and ends the turn
 * by returning `{ _finalized: true }`: the interactive pickers. The agent
 * loop needs to know them BEFORE dispatch — see textBeforeTurnEndingTool.
 * test/turn-ending.test.ts fails if a handler that can finalize the turn is
 * missing from this list.
 *
 * send_brochures is deliberately NOT here any more: it used to finalize,
 * which made the prompt's off-plan Step 7 ("after send_brochures returns,
 * ALWAYS call ask_eoi_interest") structurally unreachable — the loop ended
 * before the model ever saw the return. It now sends its media mid-turn and
 * the loop continues into the EOI picker.
 */
export const TURN_ENDING_TOOLS: ReadonlySet<string> = new Set([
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
 * Tools whose preceding text must reach the lead BEFORE the tool's own send:
 * every turn-ending picker, plus send_brochures (which sends media mid-turn
 * and then lets the loop continue). The system prompt promises this order —
 * "text you write in the same reply as a picker or send_brochures is sent
 * to the lead first".
 */
export const TEXT_FIRST_TOOLS: ReadonlySet<string> = new Set([
  ...TURN_ENDING_TOOLS,
  "send_brochures",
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
 *
 * send_brochures is the in-between case: it does not end the turn, but it
 * sends media to the lead during it, so its intro text ("sending you the
 * brochures 👇") must go out first all the same.
 */
export function textBeforeTurnEndingTool(
  content: ReadonlyArray<Anthropic.Messages.ContentBlock>,
): string | null {
  const endsTurn = content.some((c) => c.type === "tool_use" && TEXT_FIRST_TOOLS.has(c.name));
  if (!endsTurn) return null;
  const text = content
    .filter((c): c is Anthropic.Messages.TextBlock => c.type === "text")
    .map((c) => c.text.trim())
    .filter((t) => t.length > 0)
    .join("\n\n");
  return text.length > 0 ? text : null;
}

/** Tools that put listing facts (name, price, size) in front of the model. */
export const LISTING_LOOKUP_TOOLS: ReadonlySet<string> = new Set([
  "get_matching_listings",
  "search_listings_semantic",
  "get_listing_details",
]);

/** What confirm_viewing returns, unsent, when the guard below holds it back. */
export const STATE_LISTING_FIRST = {
  error: "state_listing_first",
  message:
    "Not sent. The buttons show only the listing name, never its price or size. Write the listing's name, price and size exactly as the search returned them, in the text of your reply, and call confirm_viewing again in that same reply.",
} as const;

/**
 * True when confirm_viewing must be held back: the model looked listings up
 * this turn and is about to send the viewing buttons with no text at all, so
 * the lead would get "Want a viewing?" without ever seeing the price or size.
 * Found in the Sonnet 5.5 Arabic run (JBR case: search → buttons, no text).
 * A prompt rule made it rarer, not impossible; this makes it impossible.
 * Fires at most once per turn — `alreadyFired` stops a retry loop.
 */
export function shouldHoldConfirmViewing(args: {
  toolName: string;
  hasLeadText: boolean;
  toolsCalledThisTurn: ReadonlyArray<string>;
  alreadyFired: boolean;
}): boolean {
  return (
    args.toolName === "confirm_viewing" &&
    !args.hasLeadText &&
    !args.alreadyFired &&
    args.toolsCalledThisTurn.some((t) => LISTING_LOOKUP_TOOLS.has(t))
  );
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
