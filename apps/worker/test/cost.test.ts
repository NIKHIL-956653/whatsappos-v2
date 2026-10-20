import { describe, expect, it } from "vitest";
import { estimateAnthropicCostUsd } from "../src/lib/cost";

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
});
