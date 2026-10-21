import { describe, expect, it } from "vitest";
import { estimateAnthropicCostUsd, isPricedModel, usageFromResponse } from "../src/lib/cost";

describe("estimateAnthropicCostUsd", () => {
  it("prices Sonnet 4.6 at $3/MTok input + $15/MTok output", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-sonnet-4-6",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(usd).toBeCloseTo(18, 5);
  });

  it("prices Haiku 4.5 at $1/MTok input + $5/MTok output", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-haiku-4-5",
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    expect(usd).toBeCloseTo(6, 5);
  });

  it("falls back to the most expensive listed price for unknown models (overestimate is safer)", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-opus-future",
      inputTokens: 1_000,
      outputTokens: 1_000,
    });
    // Fable 5.1: $10 + $50 per MTok.
    expect(usd).toBeCloseTo(0.06, 5);
  });

  it("prices the 5.5 generation from the table, not from 4.x multipliers", () => {
    // Sonnet 5.5: cache read is $0.10/MTok = 5% of input, not the 4.x 10%.
    expect(
      estimateAnthropicCostUsd({
        model: "claude-sonnet-5-5",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
      }),
    ).toBeCloseTo(0.1, 5);
    // Haiku 5.5: $0.10 in, $0.50 out, cache write $0.125, cache read $0.01.
    expect(
      estimateAnthropicCostUsd({
        model: "claude-haiku-5-5",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cacheCreationTokens: 1_000_000,
        cacheReadTokens: 1_000_000,
      }),
    ).toBeCloseTo(0.735, 5);
    // Fable 5.1: cache read $0.25 on $10 input — 2.5%.
    expect(
      estimateAnthropicCostUsd({
        model: "claude-fable-5-1",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 1_000_000,
      }),
    ).toBeCloseTo(10.25, 5);
    expect(
      estimateAnthropicCostUsd({
        model: "claude-opus-5-5",
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
      }),
    ).toBeCloseTo(24, 5);
  });

  it("knows which models are priced", () => {
    expect(isPricedModel("claude-sonnet-4-6")).toBe(true);
    expect(isPricedModel("claude-haiku-5-5")).toBe(true);
    expect(isPricedModel("claude-opus-future")).toBe(false);
  });

  it("returns 0 for zero tokens", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
    });
    expect(usd).toBe(0);
  });

  // Phase 0: prompt-cache tokens were previously dropped from the estimate,
  // so H1/H2 under-counted every brain call made with cache_control.
  it("prices Sonnet 4.6 cache reads at $0.30/MTok (0.1× input)", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
    });
    expect(usd).toBeCloseTo(0.3, 5);
  });

  it("prices Sonnet 4.6 cache writes at $3.75/MTok (1.25× input)", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 1_000_000,
    });
    expect(usd).toBeCloseTo(3.75, 5);
  });

  it("sums all four token kinds", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-haiku-4-5",
      inputTokens: 1_000_000, // 1.00
      outputTokens: 1_000_000, // 5.00
      cacheCreationTokens: 1_000_000, // 1.25
      cacheReadTokens: 1_000_000, // 0.10
    });
    expect(usd).toBeCloseTo(7.35, 5);
  });
});

describe("usageFromResponse", () => {
  it("reads all four counters off an API usage object", () => {
    expect(
      usageFromResponse({
        input_tokens: 1200,
        output_tokens: 80,
        cache_creation_input_tokens: 9000,
        cache_read_input_tokens: 31000,
      }),
    ).toEqual({
      inputTokens: 1200,
      outputTokens: 80,
      cacheCreationTokens: 9000,
      cacheReadTokens: 31000,
    });
  });

  it("treats missing or null cache fields as 0 (SDK type doesn't declare them)", () => {
    expect(
      usageFromResponse({
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: null,
      }),
    ).toEqual({ inputTokens: 10, outputTokens: 5, cacheCreationTokens: 0, cacheReadTokens: 0 });
  });

  it("returns zeros for a missing usage object", () => {
    expect(usageFromResponse(undefined)).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    });
  });
});
