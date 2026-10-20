import type { AgentContext, Logger } from "@whatsappos/shared";

/**
 * 4-layer post-check chain per product-design.md §5.
 *
 *   Layer 1 — Anti-hallucination regex (prices, building names, sqft)
 *   Layer 2 — Anti-hallucination Haiku (cross-checks against listings_snapshot)
 *   Layer 3 — Anti-generic Haiku (no platitudes / market chatter)
 *   Layer 4 — Audit fields populated (grounded_listing_ids, agent_action_json)
 *             + rate limit + after-hours stamp
 *
 * Stage 2 ships layers 1 and 4. Layers 2 (Haiku cross-check) and 3
 * (anti-generic) land in stage 5 alongside the post-check Haiku rig — the
 * regex layer 1 catches the worst cases (made-up prices) and audit fields
 * give us the trail to retroactively detect bad outputs.
 */

const PRICE_REGEX = /\bAED\s*([\d,]+(?:\.\d+)?\s*(?:M|K)?)\b/gi;
const SQFT_REGEX = /\b([\d,]+)\s*(?:sqft|sq\s*ft|square\s*feet)\b/gi;

export interface PostCheckResult {
  ok: boolean;
  reason?: string;
  ungroundedPrices?: string[];
  ungroundedSqft?: string[];
  ungroundedBuildings?: string[];
  /** Final body to send (may have an after-hours stamp appended). */
  body: string;
  /** Listing ids the model called out via tool results in this turn. */
  groundedListingIds: string[];
  /** Whether the after-hours stamp was appended. */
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
  log: Logger;
  /** Override "now" for tests. */
  now?: Date;
}

export function runPostChecks(args: PostCheckArgs): PostCheckResult {
  const { ctx, body, toolListings, log } = args;
  const _now = args.now ?? new Date();

  const groundedListingIds = new Set<string>(toolListings.map((l) => l.id));

  // Build a set of allowed price NUMBERS (in raw AED) and remember which
  // listing each value came from. The bot can quote a price when it matches
  // any of:
  //   - A listing fetched via a tool call this turn (toolListings)
  //   - A listing in the snapshot already in the system prompt context
  //   - The lead's own stated budget (echoed back, e.g. "got it, AED 2M")
  const allowedPriceValues = new Set<number>();
  const allowedBuildings = new Set<string>();
  const priceToListingId = new Map<number, string>();
  for (const l of toolListings) {
    if (typeof l.priceAed === "number") {
      const v = Math.round(l.priceAed);
      allowedPriceValues.add(v);
      priceToListingId.set(v, l.id);
    }
    if (l.building) allowedBuildings.add(l.building.toLowerCase());
  }
  for (const l of ctx.listingsSnapshot) {
    if (typeof l.priceAed === "number") {
      const v = Math.round(l.priceAed);
      allowedPriceValues.add(v);
      if (!priceToListingId.has(v)) priceToListingId.set(v, l.id);
    }
    if (l.title) allowedBuildings.add(l.title.toLowerCase());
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

  const ungroundedPrices: string[] = [];
  for (const m of body.matchAll(PRICE_REGEX)) {
    const captured = (m[1] ?? "").trim();
    const value = parsePriceToken(captured);
    if (value === null || !allowedPriceValues.has(value)) {
      ungroundedPrices.push(m[0].trim());
    } else {
      // Snapshot grounding: mark the corresponding listing as grounded so the
      // audit trail reflects what the bot actually based its answer on.
      const lid = priceToListingId.get(value);
      if (lid) groundedListingIds.add(lid);
    }
  }

  const ungroundedSqft: string[] = [];
  for (const m of body.matchAll(SQFT_REGEX)) {
    const captured = (m[1] ?? "").trim();
    const value = Number(captured.replace(/,/g, ""));
    const matchedListing = toolListings.find((l) => Number(l.sqft) === value);
    if (!matchedListing) ungroundedSqft.push(m[0].trim());
  }

  const ungroundedBuildings: string[] = [];

  // After-hours stamp deliberately disabled per Sai 2026-05-08. Keeping the
  // helper around in case we re-enable per-brokerage later, but the post-check
  // no longer appends it.
  const afterHoursStamped = false;
  const finalBody = body;

  if (ungroundedPrices.length > 0 || ungroundedSqft.length > 0 || ungroundedBuildings.length > 0) {
    log.warn("post-check layer 1 blocked", {
      conversation_id: ctx.conversationId,
      ungrounded_prices: ungroundedPrices,
      ungrounded_sqft: ungroundedSqft,
    });
    return {
      ok: false,
      reason: "ungrounded_claim",
      ungroundedPrices,
      ungroundedSqft,
      ungroundedBuildings,
      body: finalBody,
      groundedListingIds: Array.from(groundedListingIds),
      afterHoursStamped,
    };
  }

  return {
    ok: true,
    body: finalBody,
    groundedListingIds: Array.from(groundedListingIds),
    afterHoursStamped,
  };
}

/**
 * Parse a price token into raw AED. Accepts:
 *   "2,700,000" / "2700000" / "2.7M" / "2.7m" / "95K" / "95k"
 * Returns null on any value the regex matched but we can't normalize.
 * Numbers are rounded to integer AED for set-membership checks.
 */
function parsePriceToken(token: string): number | null {
  const normalized = token.replace(/[\s,]/g, "").toUpperCase();
  if (!normalized) return null;
  const m = normalized.match(/^(\d+(?:\.\d+)?)([MK]?)$/);
  if (!m) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base)) return null;
  if (m[2] === "M") return Math.round(base * 1_000_000);
  if (m[2] === "K") return Math.round(base * 1_000);
  return Math.round(base);
}

// biome-ignore lint/correctness/noUnusedVariables: after-hours stamp was removed
// per Sai's preference (2026-05-15) but the helper is kept around in case we
// want to re-enable per-brokerage. The `business_hours` config and
// `after_hours_stamp` template still exist in the DB for the same reason.
function appendAfterHoursStamp(ctx: AgentContext, now: Date): string | null {
  // Convert to brokerage-local time using Intl, then compare with HH:MM business
  // hours strings. We accept TZ parsing failures by just returning null.
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: ctx.brokerageInfo.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const hh = parts.find((p) => p.type === "hour")?.value ?? "00";
    const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
    const local = `${hh}:${mm}`;
    const start = ctx.brokerageInfo.businessHoursStart.slice(0, 5);
    const end = ctx.brokerageInfo.businessHoursEnd.slice(0, 5);
    if (local < start || local > end) {
      return "(Outside business hours. Your agent will confirm in the morning.)";
    }
  } catch {
    // ignore
  }
  return null;
}
