import { type Database, costTracking, sql } from "@whatsappos/db";

/**
 * Per-million-token prices in USD from the Anthropic pricing page, read
 * 2026-10-21 (platform.claude.com/docs/en/about-claude/pricing). Cache rates
 * are listed per model rather than derived: the 4.x generation bills a
 * cache WRITE at 1.25× input and a READ at 0.1×, but the 5.5 generation
 * reads cheaper than that (Sonnet 5.5 $0.10 on $2 input, Fable 5.1 $0.25 on
 * $10), so a multiplier would over-count exactly the models the Phase 5
 * caching work is meant to make cheap. `cacheWrite` is the 5-minute rate,
 * which is what run.ts's cache_control uses.
 *
 * run.ts has sent cache_control on the system prompt since the pilot, so
 * both kinds of cache token show up on every brain call and must be priced
 * — before Phase 0 they were silently dropped and the H1/H2 caps
 * under-counted. If Anthropic changes pricing, override via a settings row
 * before go-live.
 *
 * Haiku 5.5 has a second, 5× tier for prompts over 100K tokens; nothing in
 * this product sends a prompt that long, so only the base tier is listed.
 */
const PRICING = {
  "claude-sonnet-4-6": { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0, cacheWrite: 1.25, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0, cacheWrite: 2.5, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4.0, output: 20.0, cacheWrite: 5.0, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10.0, output: 50.0, cacheWrite: 12.5, cacheRead: 0.25 },
} as const;

type Price = { input: number; output: number; cacheWrite: number; cacheRead: number };

/**
 * Unknown model → the most expensive listed price, so a typo or an
 * unlisted model trips the spend caps early rather than quietly
 * under-counting (the safe direction for a cap).
 */
const FALLBACK_PRICE: Price = Object.values(PRICING as Record<string, Price>).reduce((a, b) =>
  b.output > a.output ? b : a,
);

export type CostModel = keyof typeof PRICING;

/** Token counts for one model call. Cache fields default to 0 when absent. */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  /** Tokens written to the prompt cache on this call (per-model cache-write rate). */
  cacheCreationTokens?: number;
  /** Tokens served from the prompt cache on this call (per-model cache-read rate). */
  cacheReadTokens?: number;
}

export function estimateAnthropicCostUsd(args: { model: string } & TokenUsage): number {
  const price = (PRICING as Record<string, Price | undefined>)[args.model] ?? FALLBACK_PRICE;
  const perTok = 1 / 1_000_000;
  return (
    args.inputTokens * perTok * price.input +
    args.outputTokens * perTok * price.output +
    (args.cacheCreationTokens ?? 0) * perTok * price.cacheWrite +
    (args.cacheReadTokens ?? 0) * perTok * price.cacheRead
  );
}

/** Models the cost table knows; the eval runner refuses to record against any other. */
export function isPricedModel(model: string): model is CostModel {
  return model in PRICING;
}

/**
 * Reads token counts off an Anthropic response's `usage`. The API returns
 * cache_creation_input_tokens / cache_read_input_tokens whenever
 * cache_control is in play, but SDK 0.32's non-beta `Usage` type does not
 * declare them (same situation as cache_control itself in run.ts) — so read
 * the object defensively rather than trusting the type.
 */
export function usageFromResponse(usage: unknown): TokenUsage {
  const u = (usage ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheCreationTokens: num(u.cache_creation_input_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
  };
}

export interface RecordAnthropicCostArgs extends TokenUsage {
  brokerageId: string;
  /**
   * Null for operator-triggered calls with no lead conversation (analyse-lead).
   * The H1 daily cap still sees the spend; the H2 per-conversation cap doesn't.
   */
  conversationId: string | null;
  model: string;
}

/**
 * Inserts a cost_tracking row for one Anthropic call. H2 relies on
 * (conversation_id, recorded_at) being indexed for hourly per-conversation
 * cap checks. Cache tokens are stored separately (Phase 5 asserts cache
 * reads > 0) and folded into the USD the H1/H2 RPCs sum.
 */
export async function recordAnthropicCost(
  db: Database,
  args: RecordAnthropicCostArgs,
): Promise<void> {
  const usd = estimateAnthropicCostUsd(args);
  const now = new Date();
  await db.insert(costTracking).values({
    brokerageId: args.brokerageId,
    conversationId: args.conversationId,
    date: now.toISOString().slice(0, 10),
    hour: now.getUTCHours(),
    anthropicInputTokens: args.inputTokens,
    anthropicOutputTokens: args.outputTokens,
    anthropicCacheCreationTokens: args.cacheCreationTokens ?? 0,
    anthropicCacheReadTokens: args.cacheReadTokens ?? 0,
    anthropicEstimatedUsd: usd.toFixed(4),
    totalEstimatedUsd: usd.toFixed(4),
  });
}

/** OpenAI Whisper standard pricing as of mid-2026 (USD per audio minute). */
const WHISPER_USD_PER_MINUTE = 0.006;

export interface RecordWhisperCostArgs {
  brokerageId: string;
  conversationId: string;
  durationSeconds: number;
}

/**
 * Inserts a cost_tracking row for one Whisper transcription. Counts toward
 * the same conversation totals as Anthropic so H2 can see spam-by-voice-note.
 * Writes to whisper_* columns (separate from anthropic_*) and folds the
 * USD into total_estimated_usd so H1 picks it up.
 */
export async function recordWhisperCost(db: Database, args: RecordWhisperCostArgs): Promise<void> {
  const minutes = args.durationSeconds / 60;
  const usd = minutes * WHISPER_USD_PER_MINUTE;
  const now = new Date();
  await db.insert(costTracking).values({
    brokerageId: args.brokerageId,
    conversationId: args.conversationId,
    date: now.toISOString().slice(0, 10),
    hour: now.getUTCHours(),
    whisperMinutes: minutes.toFixed(2),
    whisperEstimatedUsd: usd.toFixed(4),
    totalEstimatedUsd: usd.toFixed(4),
  });
}

/**
 * H1 wrapper: returns the result of check_daily_anthropic_spend_cap for the
 * brokerage. Call before every Anthropic invocation in the agent loop.
 */
export async function checkDailyAnthropicSpendCap(
  db: Database,
  brokerageId: string,
): Promise<{ exceeded: boolean; today_usd: number; cap_usd: number }> {
  const result = await db.execute<{ check_daily_anthropic_spend_cap: unknown }>(
    sql`SELECT check_daily_anthropic_spend_cap(${brokerageId}::uuid) AS check_daily_anthropic_spend_cap`,
  );
  const raw = (result as Array<{ check_daily_anthropic_spend_cap: unknown }>)[0]
    ?.check_daily_anthropic_spend_cap;
  return parseCapResult(raw, ["today_usd", "cap_usd"]);
}

/**
 * H2 wrapper: returns the result of check_per_conversation_hourly_cost.
 */
export async function checkPerConversationHourlyCost(
  db: Database,
  conversationId: string,
  capUsd?: number,
): Promise<{ exceeded: boolean; last_hour_usd: number; cap_usd: number }> {
  const result = await db.execute<{ check_per_conversation_hourly_cost: unknown }>(
    capUsd === undefined
      ? sql`SELECT check_per_conversation_hourly_cost(${conversationId}::uuid) AS check_per_conversation_hourly_cost`
      : sql`SELECT check_per_conversation_hourly_cost(${conversationId}::uuid, ${capUsd}) AS check_per_conversation_hourly_cost`,
  );
  const raw = (result as Array<{ check_per_conversation_hourly_cost: unknown }>)[0]
    ?.check_per_conversation_hourly_cost;
  return parseCapResult(raw, ["last_hour_usd", "cap_usd"]);
}

function parseCapResult<K extends string>(
  raw: unknown,
  numericKeys: K[],
): { exceeded: boolean; cap_usd: number } & Record<K, number> {
  if (raw == null || typeof raw !== "object") {
    return { exceeded: false, cap_usd: 0 } as never;
  }
  const obj = raw as Record<string, unknown>;
  const exceeded = obj.exceeded === true;
  const out: Record<string, unknown> = { exceeded };
  for (const key of numericKeys) {
    out[key] = Number(obj[key] ?? 0);
  }
  out.cap_usd = Number(obj.cap_usd ?? 0);
  return out as never;
}
