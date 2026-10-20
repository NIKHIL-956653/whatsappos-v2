import { type Database, costTracking, sql } from "@whatsappos/db";

/**
 * Per-million-token prices in USD. These are reasonable defaults as of
 * mid-2026; if Anthropic changes pricing, override via env or a settings
 * row before pilot 1 go-live.
 *
 * Sonnet 4.6 brain. Haiku 4.5 classifier. Caching is not used in pilot 1.
 */
const PRICING = {
  "claude-sonnet-4-6": { input: 3.0, output: 15.0 },
  "claude-haiku-4-5": { input: 1.0, output: 5.0 },
} as const;

export type CostModel = keyof typeof PRICING;

export function estimateAnthropicCostUsd(args: {
  model: string;
  inputTokens: number;
  outputTokens: number;
}): number {
  const price = (PRICING as Record<string, { input: number; output: number } | undefined>)[
    args.model
  ];
  if (!price) {
    // Unknown model — estimate as Sonnet to err on the side of overspend.
    return (
      (args.inputTokens / 1_000_000) * PRICING["claude-sonnet-4-6"].input +
      (args.outputTokens / 1_000_000) * PRICING["claude-sonnet-4-6"].output
    );
  }
  return (
    (args.inputTokens / 1_000_000) * price.input + (args.outputTokens / 1_000_000) * price.output
  );
}

export interface RecordAnthropicCostArgs {
  brokerageId: string;
  conversationId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Inserts a cost_tracking row for one Anthropic call. H2 relies on
 * (conversation_id, recorded_at) being indexed for hourly per-conversation
 * cap checks.
 */
export async function recordAnthropicCost(
  db: Database,
  args: RecordAnthropicCostArgs,
): Promise<void> {
  const usd = estimateAnthropicCostUsd({
    model: args.model,
    inputTokens: args.inputTokens,
    outputTokens: args.outputTokens,
  });
  const now = new Date();
  await db.insert(costTracking).values({
    brokerageId: args.brokerageId,
    conversationId: args.conversationId,
    date: now.toISOString().slice(0, 10),
    hour: now.getUTCHours(),
    anthropicInputTokens: args.inputTokens,
    anthropicOutputTokens: args.outputTokens,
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
