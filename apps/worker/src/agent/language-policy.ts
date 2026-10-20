import type { DetectedLanguage, Language } from "@whatsappos/shared";
import { tokens } from "./script-detect";

/**
 * Pure decisions about the lead's language and the reply token budget
 * (Phase 1, findings F10 and F9). Kept free of I/O so every rule is a unit
 * test; run.ts applies the result.
 */

/** Below this, a message is too short to be evidence of a language change ("ok", "yes", "Marina"). */
export const MIN_TOKENS_TO_SWITCH = 4;
/** Minimum detector confidence to count a verdict as evidence. */
export const MIN_CONFIDENCE_TO_SWITCH = 0.85;

export interface LanguageSwitchInput {
  /** The lead's sticky language (leads.preferred_language). */
  current: Language;
  /** This message's verdict, or null if none was produced. */
  detected: DetectedLanguage | null;
  confidence: number;
  body: string;
  /**
   * The previous inbound's recorded verdict:
   *   undefined — there is no previous inbound (first message of the lead)
   *   null      — a previous inbound exists but carries no verdict
   *   a value   — what the detector said last time
   */
  previousVerdict: DetectedLanguage | null | undefined;
}

export type LanguageSwitchDecision =
  | { switchTo: Language; reason: "first_message" | "two_consecutive" }
  | {
      switchTo: null;
      reason:
        | "no_verdict"
        | "same_language"
        | "unsupported"
        | "low_confidence"
        | "too_short"
        | "awaiting_confirmation"
        | "previous_unknown";
    };

/**
 * Hysteresis for the sticky language. The pilot overwrote
 * leads.preferred_language on any single message the detector labelled with
 * ≥0.85 confidence — so "ok" from an Arabic lead flipped the whole
 * conversation to English for good. Now a flip needs either the lead's very
 * first message, or two consecutive inbounds with the same verdict; short
 * messages are never evidence on their own.
 *
 * Script-distinct languages (Arabic, Devanagari) are exempt from the length
 * rule on a first message only: "مرحبا" from a new lead is unambiguous and
 * answering it in English would be the wrong first impression.
 */
export function decideLanguageSwitch(input: LanguageSwitchInput): LanguageSwitchDecision {
  const { current, detected, confidence, body, previousVerdict } = input;
  if (detected === null) return { switchTo: null, reason: "no_verdict" };
  if (detected === "other") return { switchTo: null, reason: "unsupported" };
  if (detected === current) return { switchTo: null, reason: "same_language" };
  if (confidence < MIN_CONFIDENCE_TO_SWITCH) return { switchTo: null, reason: "low_confidence" };

  const count = tokens(body).length;
  const scriptDistinct = detected === "ar" || detected === "hi";

  if (previousVerdict === undefined) {
    if (count >= MIN_TOKENS_TO_SWITCH || (scriptDistinct && count >= 1)) {
      return { switchTo: detected, reason: "first_message" };
    }
    return { switchTo: null, reason: "too_short" };
  }
  if (count < MIN_TOKENS_TO_SWITCH) return { switchTo: null, reason: "too_short" };
  if (previousVerdict === null) return { switchTo: null, reason: "previous_unknown" };
  if (previousVerdict === detected) return { switchTo: detected, reason: "two_consecutive" };
  return { switchTo: null, reason: "awaiting_confirmation" };
}

/**
 * Reply token budget (F9). Arabic and Hindi tokenise ~1.5–2× denser than
 * English for the same content, and the pilot's flat 512 cut Arabic
 * two-listing replies mid-sentence. `attempt` 1 is the retry after a
 * truncation: double the budget once, then give up and escalate.
 */
export function maxTokensFor(language: Language, attempt = 0): number {
  const base = language === "en" ? 512 : 800;
  return attempt > 0 ? base * 2 : base;
}

/** How many truncation retries the loop allows before escalating. */
export const MAX_TRUNCATION_RETRIES = 1;
