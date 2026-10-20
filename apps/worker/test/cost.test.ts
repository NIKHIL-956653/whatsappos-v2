import { describe, expect, it } from "vitest";
import { estimateAnthropicCostUsd, usageFromResponse } from "../src/lib/cost";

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

  it("falls back to Sonnet pricing for unknown models (overestimate is safer)", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-opus-future",
      inputTokens: 1_000,
      outputTokens: 1_000,
    });
    expect(usd).toBeCloseTo(0.018, 5);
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
  it("prices cache reads at 0.1× base input", () => {
    const usd = estimateAnthropicCostUsd({
      model: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 1_000_000,
    });
    expect(usd).toBeCloseTo(0.3, 5);
  });

  it("prices cache writes at 1.25× base input", () => {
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
