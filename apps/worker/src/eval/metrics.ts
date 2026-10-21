import type { CheckResult, EvalCase, ReplyScript } from "./types";

/** What the production guard blocked, when it did (messages.hallucination_check_result). */
export interface GuardBlock {
  reason: string;
  ungrounded_prices: string[];
  ungrounded_sqft: string[];
  draft: string;
}

export interface TurnSummary {
  turnIndex: number;
  inbound: string;
  outcome: string;
  replyBody: string | null;
  replyScript: ReplyScript;
  passed: boolean;
  latencyMs: number;
  modelCalls: number;
  costUsd: number;
  /** Uncached input tokens billed this turn (all model calls). */
  inputTokens: number;
  /** Tokens written to the prompt cache this turn (1.25× input). */
  cacheWriteTokens: number;
  /** Tokens served from the prompt cache this turn (≤0.1× input). */
  cacheReadTokens: number;
  checks: CheckResult[];
  /** Set when the post-check blocked the bot's draft this turn. */
  guard: GuardBlock | null;
}

export interface CaseSummary {
  key: string;
  language: EvalCase["language"];
  passed: boolean;
  turns: TurnSummary[];
}

export interface EvalMetrics {
  by_language: Record<string, { turns: number; passed: number; pass_rate: number }>;
  latency_ms: { p50: number; p95: number; max: number };
  cost_usd_total: number;
  model_calls_total: number;
  /**
   * Prompt-cache effectiveness over the whole run. read_pct is cache reads
   * as a share of all input tokens (uncached + written + read): 0 means the
   * cache never hit; the Phase 5 target is "most of the prompt, most of the
   * time". Replayed runs carry the recorded usage, so CI can gate on it.
   */
  cache: { input_tokens: number; write_tokens: number; read_tokens: number; read_pct: number };
}

export function computeMetrics(cases: CaseSummary[]): EvalMetrics {
  const byLanguage: EvalMetrics["by_language"] = {};
  const latencies: number[] = [];
  let cost = 0;
  let modelCalls = 0;
  let inputTokens = 0;
  let writeTokens = 0;
  let readTokens = 0;
  for (const c of cases) {
    const bucket = byLanguage[c.language] ?? { turns: 0, passed: 0, pass_rate: 0 };
    for (const t of c.turns) {
      bucket.turns += 1;
      if (t.passed) bucket.passed += 1;
      latencies.push(t.latencyMs);
      cost += t.costUsd;
      modelCalls += t.modelCalls;
      inputTokens += t.inputTokens;
      writeTokens += t.cacheWriteTokens;
      readTokens += t.cacheReadTokens;
    }
    bucket.pass_rate = bucket.turns ? round4(bucket.passed / bucket.turns) : 0;
    byLanguage[c.language] = bucket;
  }
  latencies.sort((a, b) => a - b);
  return {
    by_language: byLanguage,
    latency_ms: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      max: latencies[latencies.length - 1] ?? 0,
    },
    cost_usd_total: round4(cost),
    model_calls_total: modelCalls,
    cache: {
      input_tokens: inputTokens,
      write_tokens: writeTokens,
      read_tokens: readTokens,
      read_pct: cacheReadPct(inputTokens, writeTokens, readTokens),
    },
  };
}

/** Cache reads as a whole-number share of all input tokens; 0 when there were none. */
export function cacheReadPct(input: number, write: number, read: number): number {
  const all = input + write + read;
  return all > 0 ? Math.round((100 * read) / all) : 0;
}

/** Nearest-rank percentile over an ascending-sorted array. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx] ?? 0;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
