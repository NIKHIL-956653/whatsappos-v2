import { describe, expect, it } from "vitest";
import { outcomeMatches, runChecks } from "../src/eval/checks";
import type { TurnObservation } from "../src/eval/types";

const obs: TurnObservation = {
  outcome: "replied",
  replyBody: "Sure! Dubai Marina 2BR from AED 1.8M. Shall I share options?",
  replyScript: "en",
  leadOptedOut: false,
  escalated: false,
  toolsCalled: ["get_matching_listings", "mark_qualified"],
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

  it("escalated, tools_called / tools_not_called", () => {
    const out = runChecks(
      {
        escalated: true,
        tools_called: ["get_matching_listings", "escalate_to_human"],
        tools_not_called: ["mark_qualified", "send_brochures"],
      },
      obs,
    );
    expect(out.map((c) => [c.check, c.expected, c.passed])).toEqual([
      ["escalated", true, false],
      ["tools_called", "get_matching_listings", true],
      ["tools_called", "escalate_to_human", false],
      ["tools_not_called", "mark_qualified", false],
      ["tools_not_called", "send_brochures", true],
    ]);
  });

  it("prices_in: every price mention must be grounded in the list; [] means no prices at all", () => {
    expect(runChecks({ prices_in: [1_800_000] }, obs)[0]?.passed).toBe(true); // "AED 1.8M"
    expect(runChecks({ prices_in: [1_790_000] }, obs)[0]?.passed).toBe(true); // rounding tolerance
    const fail = runChecks({ prices_in: [2_700_000] }, obs)[0];
    expect(fail?.passed).toBe(false);
    expect(fail?.actual).toEqual(["AED 1.8M"]);
    expect(runChecks({ prices_in: [] }, obs)[0]?.passed).toBe(false);
    expect(
      runChecks({ prices_in: [] }, { ...obs, replyBody: "Which area do you prefer?" })[0]?.passed,
    ).toBe(true);
    expect(runChecks({ prices_in: [] }, { ...obs, replyBody: null })[0]?.passed).toBe(true);
  });

  it("prices_include / sqft_include need the true figures, in any script or unit style", () => {
    const want = { prices_include: [2_700_000], sqft_include: [1410] };
    const pass = (replyBody: string) =>
      runChecks(want, { ...obs, replyBody }).every((c) => c.passed);
    expect(pass("*Marina Gate 2* — AED 2,700,000 | 1,410 sqft")).toBe(true);
    expect(pass("السعر ٢٬٧٠٠٬٠٠٠ درهم، المساحة ١٬٤١٠ قدم مربع")).toBe(true);
    expect(pass("कीमत 27 लाख दिरहम, 1,410 वर्ग फुट")).toBe(true);
    expect(pass("about AED 2.7M, roughly 131 sqm")).toBe(true);
    // The Phase 2 failure: a follow-up question and no answer passes prices_in, fails this.
    expect(pass("Would you like to book a viewing, or more details first?")).toBe(false);
    expect(pass("AED 2,700,000")).toBe(false); // size missing
    expect(pass("AED 2,350,000 | 1,410 sqft")).toBe(false); // wrong listing's price
    expect(runChecks(want, { ...obs, replyBody: null }).map((c) => c.passed)).toEqual([
      false,
      false,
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
