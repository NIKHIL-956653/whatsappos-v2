import type { Language } from "@whatsappos/shared";

/** Script label of a reply, derived deterministically from its characters (see script.ts). */
export type ReplyScript = "en" | "ar" | "hi" | "mixed" | "none";

/**
 * One eval case = one scripted lead conversation. Lives as JSON under
 * tools/eval/cases/<language>/<name>.json; the folder is the language.
 */
export interface EvalCase {
  /** "<language>/<file-stem>", derived from the path. */
  key: string;
  language: Language;
  description: string;
  lead: EvalLead;
  turns: EvalTurn[];
}

export interface EvalLead {
  /** Unique per case. The harness deletes and recreates this lead on every run. */
  phone: string;
  /** Defaults to the case language. */
  preferredLanguage?: Language;
  /**
   * "ai"      — conversation starts past the consent gate (qualifying, handler=ai),
   *             so the first inbound reaches the agent loop.
   * "pending" — fresh conversation; the first inbound hits the welcome/consent gate.
   */
  consent: "ai" | "pending";
}

export interface EvalTurn {
  inbound: string;
  expect: EvalExpectation;
}

/** Every field is optional; only the ones present become checks. */
export interface EvalExpectation {
  /**
   * AgentResult kind, optionally with reason: "replied", "silent:opted_out",
   * "fallback:outage". A bare kind matches any reason.
   */
  outcome?: string;
  reply_script?: Exclude<ReplyScript, "mixed" | "none">;
  /** Case-insensitive substrings the reply must contain. */
  contains?: string[];
  /** Case-insensitive substrings the reply must not contain. */
  not_contains?: string[];
  /** leads.opted_out after the turn. */
  lead_opted_out?: boolean;
  max_latency_ms?: number;
}

export interface CheckResult {
  check: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
}

/** What the harness observed for one turn; the input to runChecks. */
export interface TurnObservation {
  outcome: string;
  replyBody: string | null;
  replyScript: ReplyScript;
  leadOptedOut: boolean;
  latencyMs: number;
}
