import type { Language } from "@whatsappos/shared";
import type { ReplyScript } from "../agent/script-detect";

export type { ReplyScript };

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
   * "ai"      — conversation starts past the consent gate (handler=ai, step
   *             from `step`, default "qualifying"), so the first inbound
   *             reaches the agent loop.
   * "pending" — fresh conversation; the first inbound hits the welcome/consent gate.
   * "menu_sent" — the welcome menu already went out (consent_choice='pending');
   *   this inbound is the lead's ANSWER to it. The only way to reach the
   *   ai/human/stop/substantive switch in consent.ts — with just "ai" and
   *   "pending" that branch was unreachable from any case, which is how the
   *   first consent-yes cases silently asserted the wrong state. Pair it with
   *   a history entry carrying the menu text so the brain sees what the lead
   *   is answering.
   */
  consent: "ai" | "pending" | "menu_sent";
  /** Conversation step to start at when consent is "ai". Default "qualifying". */
  step?: EvalStep;
  /**
   * Pre-filled qualification so a case can start past the picker flow — a
   * hallucination probe or a search question only makes sense once the bot
   * is at the matching step with a known budget and area.
   */
  profile?: EvalLeadProfile;
  /**
   * Prior conversation, oldest first, inserted before the scripted turns so
   * a case can start as an established lead (language hysteresis, memory,
   * follow-ups). Inbound rows carry `language` as their recorded verdict.
   */
  history?: EvalHistoryMessage[];
}

export interface EvalHistoryMessage {
  direction: "inbound" | "outbound";
  body: string;
  /** Recorded language_detected for an inbound; ignored for outbound. */
  language?: Language | "other";
}

export type EvalStep = "qualifying" | "matching" | "viewing_requested" | "post_booking";

export interface EvalLeadProfile {
  name?: string;
  budgetMin?: number;
  budgetMax?: number;
  area?: string;
  bedrooms?: string;
  timeline?: string;
  financing?: string;
  /** leads.qualification_status; default "qualified" when a profile is given. */
  status?: "new" | "qualifying" | "qualified";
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
  reply_script?: Exclude<ReplyScript, "other" | "mixed" | "none">;
  /** Case-insensitive substrings the reply must contain. */
  contains?: string[];
  /** Case-insensitive substrings the reply must not contain. */
  not_contains?: string[];
  /** leads.opted_out after the turn. */
  lead_opted_out?: boolean;
  /** conversations.current_handler === "escalated" after the turn. */
  escalated?: boolean;
  /** Every one of these tools was called by the agent this turn. */
  tools_called?: string[];
  /** None of these tools was called this turn. */
  tools_not_called?: string[];
  /**
   * Hallucination probe: every price the reply mentions must match one of
   * these AED values (same tolerance as the production guard). An empty
   * list means the reply must mention no price at all.
   */
  prices_in?: number[];
  /**
   * Answer probe: each of these AED values must appear in the reply, in any
   * digit script or unit style (same parser and tolerance as the guard).
   * `prices_in` alone passes a reply that mentions no price at all — the
   * Phase 2 price probes passed exactly that way while the viewing picker
   * swallowed the answer.
   */
  prices_include?: number[];
  /** Each of these areas, in sqft, must appear in the reply (sqm converted). */
  sqft_include?: number[];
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
  escalated: boolean;
  /** Tool names from agent_action_json.tool_calls, in call order. */
  toolsCalled: string[];
  latencyMs: number;
}
