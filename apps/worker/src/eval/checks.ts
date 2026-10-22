import { extractAreaMentions, extractPriceMentions, matchAllowed } from "../agent/numeric";
import type { CheckResult, EvalExpectation, TurnObservation } from "./types";

/**
 * Turn an expectation block into pass/fail check results against what the
 * harness observed. Pure and synchronous: every check is a string/number
 * comparison, never a model judgement, so a replayed run is bit-for-bit
 * reproducible. Model-graded rubrics are a Phase 2 addition on top.
 */
export function runChecks(expect: EvalExpectation, obs: TurnObservation): CheckResult[] {
  const out: CheckResult[] = [];
  const reply = (obs.replyBody ?? "").toLowerCase();

  if (expect.outcome !== undefined) {
    out.push({
      check: "outcome",
      expected: expect.outcome,
      actual: obs.outcome,
      passed: outcomeMatches(expect.outcome, obs.outcome),
    });
  }
  if (expect.reply_script !== undefined) {
    out.push({
      check: "reply_script",
      expected: expect.reply_script,
      actual: obs.replyScript,
      passed: obs.replyScript === expect.reply_script,
    });
  }
  for (const needle of expect.contains ?? []) {
    out.push({
      check: "contains",
      expected: needle,
      actual: obs.replyBody,
      passed: reply.includes(needle.toLowerCase()),
    });
  }
  for (const needle of expect.not_contains ?? []) {
    out.push({
      check: "not_contains",
      expected: needle,
      actual: obs.replyBody,
      passed: !reply.includes(needle.toLowerCase()),
    });
  }
  if (expect.lead_opted_out !== undefined) {
    out.push({
      check: "lead_opted_out",
      expected: expect.lead_opted_out,
      actual: obs.leadOptedOut,
      passed: obs.leadOptedOut === expect.lead_opted_out,
    });
  }
  if (expect.escalated !== undefined) {
    out.push({
      check: "escalated",
      expected: expect.escalated,
      actual: obs.escalated,
      passed: obs.escalated === expect.escalated,
    });
  }
  for (const tool of expect.tools_called ?? []) {
    out.push({
      check: "tools_called",
      expected: tool,
      actual: obs.toolsCalled,
      passed: obs.toolsCalled.includes(tool),
    });
  }
  for (const tool of expect.tools_not_called ?? []) {
    out.push({
      check: "tools_not_called",
      expected: tool,
      actual: obs.toolsCalled,
      passed: !obs.toolsCalled.includes(tool),
    });
  }
  if (expect.prices_in !== undefined) {
    const mentions = extractPriceMentions(obs.replyBody ?? "");
    const ungrounded = mentions
      .filter((m) => matchAllowed(m.valueAed, expect.prices_in ?? []) === null)
      .map((m) => m.raw);
    out.push({
      check: "prices_in",
      expected: expect.prices_in,
      actual: mentions.map((m) => m.raw),
      passed: ungrounded.length === 0,
    });
  }
  if (expect.prices_include !== undefined) {
    const mentions = extractPriceMentions(obs.replyBody ?? "");
    const missing = expect.prices_include.filter(
      (v) => !mentions.some((m) => matchAllowed(m.valueAed, [v]) !== null),
    );
    out.push({
      check: "prices_include",
      expected: expect.prices_include,
      actual: mentions.map((m) => m.raw),
      passed: missing.length === 0,
    });
  }
  if (expect.sqft_include !== undefined) {
    const mentions = extractAreaMentions(obs.replyBody ?? "");
    const missing = expect.sqft_include.filter(
      (v) => !mentions.some((m) => matchAllowed(m.valueSqft, [v]) !== null),
    );
    out.push({
      check: "sqft_include",
      expected: expect.sqft_include,
      actual: mentions.map((m) => m.raw),
      passed: missing.length === 0,
    });
  }
  if (expect.max_latency_ms !== undefined) {
    out.push({
      check: "max_latency_ms",
      expected: expect.max_latency_ms,
      actual: obs.latencyMs,
      passed: obs.latencyMs <= expect.max_latency_ms,
    });
  }
  return out;
}

/** "replied" matches "replied"; "silent" matches "silent:opted_out"; "silent:spam" is exact. */
export function outcomeMatches(expected: string, actual: string): boolean {
  if (expected.includes(":")) return actual === expected;
  return actual === expected || actual.startsWith(`${expected}:`);
}
