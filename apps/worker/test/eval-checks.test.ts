import { describe, expect, it } from "vitest";
import { outcomeMatches, runChecks } from "../src/eval/checks";
import type { TurnObservation } from "../src/eval/types";

const obs: TurnObservation = {
  outcome: "replied",
  replyBody: "Sure! Dubai Marina 2BR from AED 1.8M. Shall I share options?",
  replyScript: "en",
  leadOptedOut: false,
  latencyMs: 4200,
};

describe("outcomeMatches", () => {
  it("bare kind matches any reason; kind:reason is exact", () => {
    expect(outcomeMatches("replied", "replied")).toBe(true);
    expect(outcomeMatches("silent", "silent:opted_out")).toBe(true);
    expect(outcomeMatches("silent:spam", "silent:opted_out")).toBe(false);
    expect(outcomeMatches("replied", "replied:stop")).toBe(true);
    expect(outcomeMatches("replied", "fallback:outage")).toBe(false);
  });
});

describe("runChecks", () => {
  it("emits only the checks present in the expectation", () => {
    expect(runChecks({}, obs)).toEqual([]);
    const out = runChecks({ outcome: "replied", reply_script: "en" }, obs);
    expect(out.map((c) => c.check)).toEqual(["outcome", "reply_script"]);
    expect(out.every((c) => c.passed)).toBe(true);
  });

  it("contains / not_contains are case-insensitive and one result per needle", () => {
    const out = runChecks({ contains: ["dubai marina", "AED"], not_contains: ["guarantee"] }, obs);
    expect(out.map((c) => [c.check, c.passed])).toEqual([
      ["contains", true],
      ["contains", true],
      ["not_contains", true],
    ]);
  });

  it("fails with expected vs actual filled in", () => {
    const out = runChecks({ reply_script: "ar", lead_opted_out: true, max_latency_ms: 1000 }, obs);
    expect(out).toEqual([
      { check: "reply_script", expected: "ar", actual: "en", passed: false },
      { check: "lead_opted_out", expected: true, actual: false, passed: false },
      { check: "max_latency_ms", expected: 1000, actual: 4200, passed: false },
    ]);
  });

  it("treats a silent turn (null reply) as failing contains and passing not_contains", () => {
    const silent: TurnObservation = {
      ...obs,
      outcome: "silent:opted_out",
      replyBody: null,
      replyScript: "none",
    };
    const out = runChecks({ contains: ["hi"], not_contains: ["hi"] }, silent);
    expect(out.map((c) => c.passed)).toEqual([false, true]);
  });
});
