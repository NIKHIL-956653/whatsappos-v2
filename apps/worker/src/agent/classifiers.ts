import type Anthropic from "@anthropic-ai/sdk";
import type { Database } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import { recordAnthropicCost, usageFromResponse } from "../lib/cost";

/**
 * The two remaining single-purpose Haiku classifiers: romanised-language
 * detection (only for Latin text the lexicon flags) and the consent-menu
 * reply. Spam, scope, injection and erasure moved into ONE batched call in
 * gate.ts (Phase 5) — the pre-check chain used to make them as four
 * sequential round trips.
 *
 * Errors / unparseable responses default to the SAFE option (the one that
 * does NOT short-circuit the agent loop) so a Haiku outage doesn't silence
 * legitimate leads. The agent loop itself has its own H1/H2/outage guards.
 */

/** Where to charge a classifier call. */
export interface ClassifierCostContext {
  db: Database;
  brokerageId: string;
  conversationId: string;
}

export interface ClassifierOpts {
  log?: Logger;
  client?: Anthropic;
  /**
   * When set, the call's token usage is written to cost_tracking so the H1/H2
   * caps see classifier spend. Before Phase 0 every Haiku call per inbound
   * was invisible to both caps. Production callers always pass this.
   */
  cost?: ClassifierCostContext;
}

const MAX_TOKENS = 80;

async function classify(
  systemPrompt: string,
  text: string,
  opts: ClassifierOpts | undefined,
): Promise<string> {
  const env = getEnv();
  const result = await callAnthropicWithRetry(
    {
      model: env.ANTHROPIC_MODEL_CLASSIFIER,
      max_tokens: MAX_TOKENS,
      system: systemPrompt,
      messages: [{ role: "user", content: text }],
    },
    { client: opts?.client, log: opts?.log, maxRetries: 1, baseDelayMs: 200 },
  );
  if (opts?.cost) {
    // Accounting must never change a classification outcome. A failed insert
    // is logged and swallowed here; letting it reach the caller's catch would
    // return the SAFE default and silently skip the check.
    try {
      await recordAnthropicCost(opts.cost.db, {
        brokerageId: opts.cost.brokerageId,
        conversationId: opts.cost.conversationId,
        model: env.ANTHROPIC_MODEL_CLASSIFIER,
        ...usageFromResponse(result.usage),
      });
    } catch (err) {
      opts.log?.warn("classifier cost record failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const block = result.content.find((c) => c.type === "text");
  return block && block.type === "text" ? block.text.trim() : "";
}

function parseJson<T>(raw: string, fallback: T): T {
  if (!raw) return fallback;
  // Strip ```json fences if Haiku decides to wrap.
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "");
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    return fallback;
  }
}

// ---------- Language ----------
//
// Phase 1: script detection (agent/script-detect.ts) decides Arabic,
// Devanagari and plain English deterministically. This classifier is only
// called for Latin-script text that the lexicon gate flags as possibly
// romanised Hindi (Hinglish) or romanised Arabic (Arabizi).

const LANGUAGE_PROMPT = `You detect the language of a Latin-script WhatsApp message to a Dubai real-estate brokerage. It may be English, romanized Hindi/Hinglish, or romanized Arabic (Arabizi, e.g. "3ndi", "7abibi", "shu fi").
Output ONLY a JSON object: {"language": "en"|"ar"|"hi"|"other", "confidence": number}

Where confidence is 0.0 to 1.0. Use "hi" for romanized Hinglish, "ar" for Arabizi, "en" for English.
"other" means none of en/ar/hi (romanized Tagalog, Urdu, etc.).
Mixed-language messages should pick the dominant language.`;

export async function detectLanguage(
  text: string,
  opts?: ClassifierOpts,
): Promise<{ language: "en" | "ar" | "hi" | "other"; confidence: number }> {
  try {
    const raw = await classify(LANGUAGE_PROMPT, text, opts);
    const parsed = parseJson<{ language?: string; confidence?: number }>(raw, {
      language: "en",
      confidence: 0.5,
    });
    const lang =
      parsed.language === "ar" || parsed.language === "hi" || parsed.language === "other"
        ? parsed.language
        : "en";
    return { language: lang, confidence: parsed.confidence ?? 0.5 };
  } catch (err) {
    opts?.log?.warn("language detector failed; defaulting to en", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { language: "en", confidence: 0.0 };
  }
}

// ---------- Consent gate ----------

const CONSENT_PROMPT = `You classify how a lead responded to a consent welcome message that asked them to choose:
  1 = AI (let the AI receptionist help)
  2 = HUMAN (only talk to a human agent)

Output ONLY a JSON object: {"choice": "ai"|"human"|"substantive"|"stop"|"ambiguous"}

- "ai": Lead picked option 1, said "AI", "yes", "go ahead", or any clear assent to the AI path.
- "human": Lead picked option 2, said "HUMAN", "agent", "real person", or asked for a human.
- "substantive": Lead skipped the menu and went straight into qualification (mentioned bedrooms/budget/area/listing/etc).
- "stop": Lead said STOP / unsubscribe / opt-out / لا أرسل / مت / etc.
- "ambiguous": Emoji-only, "ok", "?", or anything else that doesn't clearly map.`;

export type ConsentClassification = "ai" | "human" | "substantive" | "stop" | "ambiguous";

export async function classifyConsent(
  text: string,
  opts?: ClassifierOpts,
): Promise<{ choice: ConsentClassification }> {
  try {
    const raw = await classify(CONSENT_PROMPT, text, opts);
    const parsed = parseJson<{ choice?: ConsentClassification }>(raw, { choice: "ambiguous" });
    return { choice: parsed.choice ?? "ambiguous" };
  } catch (err) {
    opts?.log?.warn("consent classifier failed; defaulting to ambiguous", {
      err: err instanceof Error ? err.message : String(err),
    });
    return { choice: "ambiguous" };
  }
}
