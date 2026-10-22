import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const SYSTEM_PROMPT_EN = readFileSync(join(here, "system-en.md"), "utf-8");
export const SYSTEM_PROMPT_AR = readFileSync(join(here, "system-ar.md"), "utf-8");
export const SYSTEM_PROMPT_HI = readFileSync(join(here, "system-hi.md"), "utf-8");

/**
 * Per-language system prompts.
 *
 * AR + HI shipped 2026-05-15 — auto-translated by Claude Opus 4.7,
 * structurally identical to the EN prompt (same sections, same tools,
 * same placeholders). Each file's header notes that it requires native
 * Dubai validator review before pilot 1 production rollout, particularly
 * the language-specific "banned phrases" list.
 *
 * Tool names (get_matching_listings, ask_transaction_type, etc.) are
 * deliberately kept in English in all three files — they're API
 * identifiers, not user-facing strings.
 */
export const SYSTEM_PROMPTS: Record<"en" | "ar" | "hi", string> = {
  en: SYSTEM_PROMPT_EN,
  ar: SYSTEM_PROMPT_AR,
  hi: SYSTEM_PROMPT_HI,
};

/**
 * The {{numbers_policy}} block per grounding mode (Phase 3, Option B):
 * "guard" is the pilot behaviour — literal digits, post-checked; in
 * "placeholders" the model writes {{listing:ref:price}} and render
 * substitutes DB truth, so an uninvited number can't exist. Per-brokerage
 * via brokerages.grounding_mode, resolved in agent/prompts.ts.
 */
export type GroundingMode = "guard" | "placeholders";
const policy = (name: string): string =>
  readFileSync(join(here, "numbers-policy", name), "utf-8").trim();
export const NUMBERS_POLICY: Record<GroundingMode, Record<"en" | "ar" | "hi", string>> = {
  guard: { en: policy("guard-en.md"), ar: policy("guard-ar.md"), hi: policy("guard-hi.md") },
  placeholders: {
    en: policy("placeholders-en.md"),
    ar: policy("placeholders-ar.md"),
    hi: policy("placeholders-hi.md"),
  },
};
