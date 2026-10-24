import type { AgentContext, Logger } from "@whatsappos/shared";
import { extractAreaMentions, extractPriceMentions, matchAllowed } from "./numeric";

/**
 * 4-layer post-check chain per product-design.md §5.
 *
 *   Layer 1 — Anti-hallucination numeric guard (prices, sqft) — multi-script
 *   Layer 2 — Anti-hallucination Haiku (cross-checks against listings_snapshot)
 *   Layer 3 — Anti-generic Haiku (no platitudes / market chatter)
 *   Layer 4 — Audit fields populated (grounded_listing_ids, agent_action_json)
 *
 * Layers 2 and 3 are not implemented (Phase 3). Layer 1 is therefore the
 * whole factual defence, which is why Phase 1 made it language-independent:
 * the pilot's regex needed the literal ASCII token "AED" before ASCII digits,
 * so it matched nothing in an Arabic or Hindi reply and passed everything.
 * Numeric extraction now lives in ./numeric.ts and handles Arabic-Indic and
 * Devanagari digits, currency before or after the number in any supported
 * language, and مليون / लाख / crore multipliers.
 *
 * Grounding is tolerant of honest rounding ("about AED 2.7M" for a 2,690,000
 * listing) — the pilot's exact-match rule escalated those conversations.
 */

export interface PostCheckResult {
  ok: boolean;
  reason?: string;
  ungroundedPrices?: string[];
  ungroundedSqft?: string[];
  ungroundedBuildings?: string[];
  /** Final body to send. */
  body: string;
  /** Listing ids the model called out via tool results in this turn. */
  groundedListingIds: string[];
  /** Kept for the audit row shape; the after-hours stamp is disabled. */
  afterHoursStamped: boolean;
}

export interface PostCheckArgs {
  ctx: AgentContext;
  body: string;
  /** Listings the model fetched via tools in this turn. */
  toolListings: Array<{
    id: string;
    building?: string | null;
    priceAed?: number;
    sqft?: number | null;
  }>;
  /**
   * Extra AED price values the bot is allowed to echo, on top of tool/snapshot
   * listings + leadSummary budgets. Run loop populates these from this turn's
   * agent_action_log (e.g. mark_qualified.budget_max set this turn — too fresh
   * to have made it back into ctx.leadSummary by the time post-check runs).
   */
  extraAllowedPrices?: number[];
  /**
   * The lead's message this turn. A figure the lead themselves stated is a
   * grounded echo, not a claim — "الميزانية حوالي 2.5 مليون" read back as
   * "2.5 مليون درهم" must not block the reply (behavior-coverage eval,
   * ar/language-switch-to-arabic: a correct Arabic recap was blocked and the
   * conversation escalated). ctx.leadSummary only covers budgets already
   * persisted BEFORE the turn, and extraAllowedPrices only mark_qualified
   * calls made DURING it — a just-stated figure was in neither. Trade-off
   * accepted: the model may restate any figure the lead quoted this turn;
   * it still cannot invent one.
   */
  inboundBody?: string;
  log: Logger;
  /** Override "now" for tests (unused while the after-hours stamp is disabled). */
  now?: Date;
}

export function runPostChecks(args: PostCheckArgs): PostCheckResult {
  const { ctx, body, toolListings, log } = args;

  const groundedListingIds = new Set<string>(toolListings.map((l) => l.id));

  // Allowed price values (whole AED) and which listing each came from. The
  // bot may quote a price when it matches any of:
  //   - A listing fetched via a tool call this turn (toolListings)
  //   - A listing in the snapshot already in the system prompt context
  //   - The lead's own stated budget (echoed back, e.g. "got it, AED 2M")
  //   - A budget the model just recorded via mark_qualified (extraAllowedPrices)
  const allowedPriceValues = new Set<number>();
  const priceToListingId = new Map<number, string>();
  const allowedSqft = new Set<number>();
  const sqftToListingId = new Map<number, string>();
  for (const l of toolListings) {
    if (typeof l.priceAed === "number") {
      const v = Math.round(l.priceAed);
      allowedPriceValues.add(v);
      priceToListingId.set(v, l.id);
    }
    if (typeof l.sqft === "number" && Number.isFinite(l.sqft)) {
      const v = Math.round(l.sqft);
      allowedSqft.add(v);
      sqftToListingId.set(v, l.id);
    }
  }
  for (const l of ctx.listingsSnapshot) {
    if (typeof l.priceAed === "number") {
      const v = Math.round(l.priceAed);
      allowedPriceValues.add(v);
      if (!priceToListingId.has(v)) priceToListingId.set(v, l.id);
    }
  }
  if (typeof ctx.leadSummary.budgetMax === "number") {
    allowedPriceValues.add(Math.round(ctx.leadSummary.budgetMax));
  }
  if (typeof ctx.leadSummary.budgetMin === "number") {
    allowedPriceValues.add(Math.round(ctx.leadSummary.budgetMin));
  }
  for (const v of args.extraAllowedPrices ?? []) {
    if (Number.isFinite(v)) allowedPriceValues.add(Math.round(v));
  }
  // Figures the lead stated in the message being answered (see inboundBody).
  if (args.inboundBody) {
    for (const mention of extractPriceMentions(args.inboundBody)) {
      allowedPriceValues.add(Math.round(mention.valueAed));
    }
    for (const mention of extractAreaMentions(args.inboundBody)) {
      allowedSqft.add(Math.round(mention.valueSqft));
    }
  }

  const ungroundedPrices: string[] = [];
  for (const mention of extractPriceMentions(body)) {
    const matched = matchAllowed(mention.valueAed, allowedPriceValues);
    if (matched === null) {
      ungroundedPrices.push(mention.raw);
    } else {
      // Snapshot grounding: mark the corresponding listing as grounded so the
      // audit trail reflects what the bot actually based its answer on.
      const lid = priceToListingId.get(matched);
      if (lid) groundedListingIds.add(lid);
    }
  }

  const ungroundedSqft: string[] = [];
  for (const mention of extractAreaMentions(body)) {
    const matched = matchAllowed(mention.valueSqft, allowedSqft);
    if (matched === null) {
      ungroundedSqft.push(mention.raw);
    } else {
      const lid = sqftToListingId.get(matched);
      if (lid) groundedListingIds.add(lid);
    }
  }

  // Building-name grounding is not implemented (never was); kept in the
  // result shape so the audit row and dashboard contract stay stable.
  const ungroundedBuildings: string[] = [];

  if (ungroundedPrices.length > 0 || ungroundedSqft.length > 0) {
    log.warn("post-check layer 1 blocked", {
      conversation_id: ctx.conversationId,
      language: ctx.language,
      ungrounded_prices: ungroundedPrices,
      ungrounded_sqft: ungroundedSqft,
    });
    return {
      ok: false,
      reason: "ungrounded_claim",
      ungroundedPrices,
      ungroundedSqft,
      ungroundedBuildings,
      body,
      groundedListingIds: Array.from(groundedListingIds),
      afterHoursStamped: false,
    };
  }

  return {
    ok: true,
    body,
    groundedListingIds: Array.from(groundedListingIds),
    afterHoursStamped: false,
  };
}
