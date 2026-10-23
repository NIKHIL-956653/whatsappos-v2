import type { getEnv } from "@whatsappos/shared";
import type { PickerLanguage } from "../agent/picker-copy";

/**
 * Per-language Twilio Content SID resolution for the picker tools.
 *
 * English templates keep their individual TWILIO_CONTENT_SID_<KEY> env vars.
 * Arabic and Hindi variants live in one JSON env var per language
 * (TWILIO_CONTENT_SIDS_AR / _HI), keyed by the same <KEY> suffix:
 *
 *   TWILIO_CONTENT_SIDS_AR={"TRANSACTION_TYPE_PICKER":"HX…","VIEWING_CONFIRM":"HX…"}
 *
 * One var per language instead of ~27 more vars; tools/setup-twilio-content.ts
 * prints the JSON ready to paste. A missing or malformed overlay falls back
 * to the English SID, so a half-configured brokerage degrades to today's
 * behaviour (English buttons), never to a failed turn.
 */
export function resolvePickerSid(
  env: ReturnType<typeof getEnv>,
  key: string,
  lang: PickerLanguage,
): string | undefined {
  if (lang !== "en") {
    const raw = lang === "ar" ? env.TWILIO_CONTENT_SIDS_AR : env.TWILIO_CONTENT_SIDS_HI;
    if (raw) {
      try {
        const map = JSON.parse(raw) as Record<string, unknown>;
        const sid = map?.[key];
        if (typeof sid === "string" && sid.startsWith("HX")) return sid;
      } catch {
        // Malformed JSON: fall through to the English template.
      }
    }
  }
  const en = (env as unknown as Record<string, unknown>)[`TWILIO_CONTENT_SID_${key}`];
  return typeof en === "string" && en.length > 0 ? en : undefined;
}
