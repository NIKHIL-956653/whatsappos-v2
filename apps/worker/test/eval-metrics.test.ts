import { describe, expect, it } from "vitest";
import { type CaseSummary, cacheReadPct, computeMetrics, percentile } from "../src/eval/metrics";

function turn(partial: Partial<CaseSummary["turns"][number]>): CaseSummary["turns"][number] {
  return {
    turnIndex: 0,
    inbound: "hi",
    outcome: "replied",
    replyBody: "hello",
    replyScript: "en",
    passed: true,
    latencyMs: 1000,
    modelCalls: 1,
    inputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0.01,
    checks: [],
    guard: null,
    ...partial,
  };
}

describe("percentile", () => {
  it("nearest-rank over a sorted array", () => {
    expect(percentile([], 50)).toBe(0);
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 50)).toBe(50);
  });
});

describe("computeMetrics", () => {
  it("aggregates per language, latency percentiles, cost and brain calls", () => {
    const cases: CaseSummary[] = [
      {
        key: "en/a",
        language: "en",
        passed: true,
        turns: [
          turn({ latencyMs: 800, costUsd: 0.012 }),
          turn({ latencyMs: 1200, costUsd: 0.02, modelCalls: 2 }),
        ],
      },
      {
        key: "ar/a",
        language: "ar",
        passed: false,
        turns: [turn({ latencyMs: 3000, passed: false, costUsd: 0.03 })],
      },
    ];
    const m = computeMetrics(cases);
    expect(m.by_language).toEqual({
      en: { turns: 2, passed: 2, pass_rate: 1 },
      ar: { turns: 1, passed: 0, pass_rate: 0 },
    });
    expect(m.latency_ms).toEqual({ p50: 1200, p95: 3000, max: 3000 });
    expect(m.cost_usd_total).toBe(0.062);
    expect(m.model_calls_total).toBe(4);
  });

  it("handles an empty run", () => {
    expect(computeMetrics([])).toEqual({
      by_language: {},
      latency_ms: { p50: 0, p95: 0, max: 0 },
      cost_usd_total: 0,
      cache: { input_tokens: 0, write_tokens: 0, read_tokens: 0, read_pct: 0 },
      model_calls_total: 0,
    });
  });
});

describe("cacheReadPct", () => {
  it("is reads over all input tokens, rounded, and 0 with no tokens", () => {
    expect(cacheReadPct(0, 0, 0)).toBe(0);
    expect(cacheReadPct(100, 900, 0)).toBe(0);
    expect(cacheReadPct(100, 100, 800)).toBe(80);
    expect(cacheReadPct(1, 1, 1)).toBe(33);
  });
});
