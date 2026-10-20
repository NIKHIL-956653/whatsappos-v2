import { type Database, leads, messages, sql } from "@whatsappos/db";
import type { AgentContext, DetectedLanguage, Language, Logger } from "@whatsappos/shared";
import {
  checkDailyAnthropicSpendCap,
  checkPerConversationHourlyCost,
  recordAnthropicCost,
  recordWhisperCost,
} from "../lib/cost";
import { describeImage } from "../lib/vision";
import { transcribeAudio } from "../lib/whisper";
import { detectLanguage } from "./classifiers";
import { languageFromScript } from "./script-detect";

/**
 * Stage 5: language detection + Whisper transcription + Sonnet vision.
 * Replaces the Stage-2 stub. Voice notes get transcribed and the message
 * body becomes the transcript so STOP regex etc. operate on real text.
 * Images get described and (optionally) matched against listings; the
 * description is injected as additional context. Vision output CANNOT
 * ground prices — that guard lives in post-checks.
 *
 * Cost gating (added 2026-05-16 — see audit pass for the bug it fixes):
 * Whisper and vision are BOTH paid API calls and BOTH ran upstream of the
 * H1/H2 cap checks in runAgent. A lead spamming 20 photos could drain real
 * money while H2 thought the conversation had cost ~nothing. We now check
 * H1 (daily Anthropic) and H2 (per-conversation hourly) before each call,
 * skip the transcription/vision when over cap (escalating instead), and
 * write to cost_tracking after each successful call so subsequent caps see
 * the spend. Whisper writes to the whisper_* columns; vision writes
 * Sonnet token usage via recordAnthropicCost like every other Anthropic call.
 */
export interface NormalizeInboundArgs {
  inboundMessageId: string;
  inboundBody: string;
  mediaUrls: string[] | null;
  mediaTypes: string[] | null;
  /** The lead's prior preferred_language, if known. */
  currentLanguage: Language;
  /** Listings snapshot — used by image vision to identify matches. */
  listingsSnapshot: AgentContext["listingsSnapshot"];
  brokerageId: string;
  conversationId: string;
  db: Database;
  log?: Logger;
}

export interface NormalizeInboundResult {
  effectiveBody: string;
  /**
   * The detector's verdict when it is a supported language, else the lead's
   * current language. Whether the lead actually switches is decided in
   * run.ts via decideLanguageSwitch (language-policy.ts).
   */
  detectedLanguage: Language;
  languageConfidence: number;
  /** The detector's raw verdict as persisted to messages.language_detected (null if detection didn't run or failed). */
  detectedLanguageRaw: DetectedLanguage | null;
  hasVoiceNote: boolean;
  hasImage: boolean;
  voiceTranscript: string | null;
  imageDescription: string | null;
  matchedListingId: string | null;
  /** True when Whisper or vision failed and we should escalate. */
  failed: boolean;
}

export async function normalizeInbound(
  args: NormalizeInboundArgs,
): Promise<NormalizeInboundResult> {
  const types = args.mediaTypes ?? [];
  const urls = args.mediaUrls ?? [];
  const audioIdx = types.findIndex((t) => t.startsWith("audio/"));
  const imageIdx = types.findIndex((t) => t.startsWith("image/"));

  let effectiveBody = args.inboundBody;
  let voiceTranscript: string | null = null;
  let imageDescription: string | null = null;
  let matchedListingId: string | null = null;
  let failed = false;

  // Voice note — transcribe via Whisper, replace body with transcript.
  if (audioIdx >= 0 && urls[audioIdx]) {
    const gate = await checkPaidApiCaps(
      args.db,
      args.brokerageId,
      args.conversationId,
      "whisper",
      args.log,
    );
    if (gate.blocked) {
      const haveCaption = (args.inboundBody ?? "").trim().length > 0;
      if (haveCaption) {
        effectiveBody = args.inboundBody;
      } else {
        failed = true;
      }
    } else {
      try {
        const result = await transcribeAudio({
          twilioMediaUrl: urls[audioIdx],
          languageHint: args.currentLanguage,
          log: args.log,
        });
        voiceTranscript = result.text;
        effectiveBody = result.text || args.inboundBody || "(empty voice note)";
        args.log?.info("whisper transcribed", {
          message_id: args.inboundMessageId,
          chars: result.text.length,
          seconds: result.durationSeconds,
          language: result.language,
        });

        // H1/H2 visibility — cost_tracking insert so caps can see the spend.
        await recordWhisperCost(args.db, {
          brokerageId: args.brokerageId,
          conversationId: args.conversationId,
          durationSeconds: result.durationSeconds,
        });
      } catch (err) {
        // If the lead included a text caption alongside the voice note, use it
        // instead of escalating — the caption usually carries the intent ("yes
        // book the viewing"). Only escalate when there's nothing else to work with.
        const haveCaption = (args.inboundBody ?? "").trim().length > 0;
        args.log?.error("whisper failed", {
          message_id: args.inboundMessageId,
          err: err instanceof Error ? err.message : String(err),
          falling_back_to_caption: haveCaption,
        });
        if (haveCaption) {
          // Use the caption as effectiveBody; do NOT set failed=true.
          // voiceTranscript stays null so we don't persist a wrong transcript.
          effectiveBody = args.inboundBody;
        } else {
          failed = true;
        }
      }
    }
  }

  // Image — describe via Sonnet vision, optionally match a listing.
  if (imageIdx >= 0 && urls[imageIdx]) {
    const gate = await checkPaidApiCaps(
      args.db,
      args.brokerageId,
      args.conversationId,
      "vision",
      args.log,
    );
    if (gate.blocked) {
      // Escalate — we can't see the image and can't safely guess.
      failed = true;
    } else {
      try {
        const result = await describeImage({
          twilioMediaUrl: urls[imageIdx],
          caption: args.inboundBody,
          listingsHint: args.listingsSnapshot.map((l) => ({
            id: l.id,
            title: l.title,
            area: l.area,
            building: null,
          })),
          log: args.log,
        });
        imageDescription = result.description;
        matchedListingId = result.matchedListingId;
        // Don't replace body — image caption stays as-is and the description
        // is appended to the agent's view via system note in run.ts.
        args.log?.info("vision described", {
          message_id: args.inboundMessageId,
          matched_listing_id: matchedListingId,
          chars: result.description.length,
        });

        // H1/H2 visibility — record Sonnet vision tokens.
        await recordAnthropicCost(args.db, {
          brokerageId: args.brokerageId,
          conversationId: args.conversationId,
          model: result.usage.model,
          inputTokens: result.usage.inputTokens,
          outputTokens: result.usage.outputTokens,
          cacheCreationTokens: result.usage.cacheCreationTokens,
          cacheReadTokens: result.usage.cacheReadTokens,
        });
      } catch (err) {
        args.log?.error("vision failed; will escalate", {
          message_id: args.inboundMessageId,
          err: err instanceof Error ? err.message : String(err),
        });
        failed = true;
      }
    }
  }

  // Language detection runs against the (possibly-transcribed) text.
  // Deterministic by script (Phase 1, F10): Arabic and Devanagari decide
  // themselves; only Latin text that looks romanised Hindi/Arabic goes to
  // the Haiku classifier, so the common case costs no round trip at all.
  let detectedLanguage: Language = args.currentLanguage;
  let languageConfidence = 0;
  let detectedLanguageRaw: DetectedLanguage | null = null;
  const scripted = effectiveBody.trim() ? languageFromScript(effectiveBody) : null;
  if (scripted && scripted.source === "lexicon") {
    const detected = await detectLanguage(effectiveBody, {
      log: args.log,
      cost: { db: args.db, brokerageId: args.brokerageId, conversationId: args.conversationId },
    });
    // confidence 0 is the classifier's failure signal (see classifiers.ts) —
    // a verdict we didn't actually get must not be recorded as if we had.
    if (detected.confidence > 0) {
      languageConfidence = detected.confidence;
      detectedLanguageRaw = detected.language;
    }
  } else if (scripted) {
    languageConfidence = scripted.confidence;
    detectedLanguageRaw = scripted.language;
  }
  if (detectedLanguageRaw && detectedLanguageRaw !== "other") {
    detectedLanguage = detectedLanguageRaw;
  }

  // Persist everything learned about this message in one write: the
  // transcript / description for media, and the detector's raw verdict.
  // messages.language_detected has existed since migration 0000 but was
  // never written, so no per-language metric could be computed from the DB
  // (Phase 0 instrumentation). Written per message, deliberately NOT the
  // lead-level preferred_language — the hysteresis in language-policy.ts
  // reads these per-message verdicts to decide when the lead flips.
  const patch: Partial<typeof messages.$inferInsert> = {};
  if (voiceTranscript || imageDescription) {
    patch.body = effectiveBody;
    if (voiceTranscript) patch.voiceTranscript = voiceTranscript;
    if (imageDescription) patch.imageDescription = imageDescription;
  }
  if (detectedLanguageRaw) patch.languageDetected = detectedLanguageRaw;
  if (Object.keys(patch).length > 0) {
    await args.db.update(messages).set(patch).where(sql`${messages.id} = ${args.inboundMessageId}`);
  }

  return {
    effectiveBody,
    detectedLanguage,
    languageConfidence,
    detectedLanguageRaw,
    hasVoiceNote: audioIdx >= 0,
    hasImage: imageIdx >= 0,
    voiceTranscript,
    imageDescription,
    matchedListingId,
    failed,
  };
}

/**
 * Flip the lead's sticky language. The decision (hysteresis, minimum length,
 * confidence) is made by decideLanguageSwitch in language-policy.ts; this
 * only writes it.
 */
export async function setLeadLanguage(
  db: Database,
  leadId: string,
  language: Language,
): Promise<void> {
  await db.update(leads).set({ preferredLanguage: language }).where(sql`${leads.id} = ${leadId}`);
}

/**
 * H1 + H2 gate for the paid-API calls in normalizeInbound (Whisper + Sonnet
 * vision). Mirrors the gate that runAgent does before its own Anthropic
 * calls. Returns `{ blocked: true }` if either cap is exceeded — the caller
 * MUST skip the paid call and either fall back to a caption or set
 * failed=true so runAgent escalates to a human.
 */
async function checkPaidApiCaps(
  db: Database,
  brokerageId: string,
  conversationId: string,
  kind: "whisper" | "vision",
  log: Logger | undefined,
): Promise<{ blocked: boolean }> {
  const daily = await checkDailyAnthropicSpendCap(db, brokerageId);
  if (daily.exceeded) {
    log?.warn(`${kind} skipped: daily Anthropic spend cap exceeded`, {
      brokerage_id: brokerageId,
      conversation_id: conversationId,
      today_usd: daily.today_usd,
      cap_usd: daily.cap_usd,
    });
    return { blocked: true };
  }
  const hourly = await checkPerConversationHourlyCost(db, conversationId);
  if (hourly.exceeded) {
    log?.warn(`${kind} skipped: per-conversation hourly cost cap exceeded`, {
      conversation_id: conversationId,
      last_hour_usd: hourly.last_hour_usd,
      cap_usd: hourly.cap_usd,
    });
    return { blocked: true };
  }
  return { blocked: false };
}
