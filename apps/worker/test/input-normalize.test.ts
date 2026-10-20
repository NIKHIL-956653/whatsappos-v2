import { beforeEach, describe, expect, it, vi } from "vitest";

// Only the language-detection + persistence path is under test here. Whisper,
// vision and the cost caps are real modules with network/DB side effects, so
// they're replaced wholesale; the detector is mocked per test.
vi.mock("../src/agent/classifiers", () => ({ detectLanguage: vi.fn() }));
vi.mock("../src/lib/whisper", () => ({ transcribeAudio: vi.fn() }));
vi.mock("../src/lib/vision", () => ({ describeImage: vi.fn() }));
vi.mock("../src/lib/cost", () => ({
  checkDailyAnthropicSpendCap: vi.fn(async () => ({ exceeded: false })),
  checkPerConversationHourlyCost: vi.fn(async () => ({ exceeded: false })),
  recordAnthropicCost: vi.fn(async () => undefined),
  recordWhisperCost: vi.fn(async () => undefined),
}));

import { detectLanguage } from "../src/agent/classifiers";
import { normalizeInbound } from "../src/agent/input-normalize";
import { transcribeAudio } from "../src/lib/whisper";

/** Minimal Drizzle facsimile: records every `.set()` payload the code writes. */
function fakeDb() {
  const sets: Record<string, unknown>[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal Drizzle facsimile for unit test
  const db: any = {
    sets,
    update: () => ({
      set: (payload: Record<string, unknown>) => ({
        where: async () => {
          sets.push(payload);
        },
      }),
    }),
  };
  return db;
}

function baseArgs(db: ReturnType<typeof fakeDb>, overrides: Record<string, unknown> = {}) {
  return {
    inboundMessageId: "m1",
    inboundBody: "hello",
    mediaUrls: null,
    mediaTypes: null,
    currentLanguage: "en" as const,
    listingsSnapshot: [],
    brokerageId: "b1",
    conversationId: "c1",
    db,
    ...overrides,
  };
}

describe("normalizeInbound — per-message language (Phase 0 instrumentation, Phase 1 script detection)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("Arabic script: writes the verdict to the inbound row without calling the classifier", async () => {
    const db = fakeDb();

    const out = await normalizeInbound(
      baseArgs(db, { inboundBody: "أبحث عن شقة غرفتين في دبي مارينا" }),
    );

    expect(detectLanguage).not.toHaveBeenCalled();
    expect(out.detectedLanguage).toBe("ar");
    expect(out.detectedLanguageRaw).toBe("ar");
    expect(out.languageConfidence).toBe(0.99);
    expect(db.sets).toEqual([{ languageDetected: "ar" }]);
  });

  it("Devanagari and plain English are decided by script too", async () => {
    const db = fakeDb();
    expect(
      (await normalizeInbound(baseArgs(db, { inboundBody: "मुझे मरीना में 2 बेडरूम चाहिए" })))
        .detectedLanguageRaw,
    ).toBe("hi");
    expect(
      (await normalizeInbound(baseArgs(db, { inboundBody: "2 bedrooms in Marina please" })))
        .detectedLanguageRaw,
    ).toBe("en");
    expect(detectLanguage).not.toHaveBeenCalled();
  });

  it("records 'other' for an unsupported script but keeps the lead's current language for the turn", async () => {
    const db = fakeDb();

    const out = await normalizeInbound(baseArgs(db, { inboundBody: "Ищу квартиру в Марине" }));

    expect(out.detectedLanguage).toBe("en"); // unchanged: 'other' never switches the turn language
    expect(out.detectedLanguageRaw).toBe("other"); // but the honest verdict is still recorded
    expect(db.sets).toEqual([{ languageDetected: "other" }]);
  });

  it("romanised Hindi: the lexicon gate sends it to the classifier, whose verdict is recorded", async () => {
    vi.mocked(detectLanguage).mockResolvedValue({ language: "hi", confidence: 0.92 });
    const db = fakeDb();

    const out = await normalizeInbound(
      baseArgs(db, { inboundBody: "mujhe marina me 2bhk chahiye" }),
    );

    expect(detectLanguage).toHaveBeenCalledTimes(1);
    expect(out.detectedLanguageRaw).toBe("hi");
    expect(out.languageConfidence).toBe(0.92);
    expect(db.sets).toEqual([{ languageDetected: "hi" }]);
  });

  it("does not record a verdict when the classifier failed (confidence 0)", async () => {
    // classifiers.ts returns { language: 'en', confidence: 0 } on any failure —
    // that 'en' is a fallback, not a detection, and must not pollute metrics.
    vi.mocked(detectLanguage).mockResolvedValue({ language: "en", confidence: 0 });
    const db = fakeDb();

    const out = await normalizeInbound(
      baseArgs(db, { inboundBody: "mujhe marina me 2bhk chahiye" }),
    );

    expect(out.detectedLanguage).toBe("en");
    expect(out.detectedLanguageRaw).toBeNull();
    expect(db.sets).toEqual([]);
  });

  it("skips detection entirely and writes nothing for an empty body", async () => {
    const db = fakeDb();

    const out = await normalizeInbound(baseArgs(db, { inboundBody: "   " }));

    expect(detectLanguage).not.toHaveBeenCalled();
    expect(out.detectedLanguageRaw).toBeNull();
    expect(db.sets).toEqual([]);
  });

  it("persists transcript and verdict in a single write for a voice note", async () => {
    vi.mocked(transcribeAudio).mockResolvedValue({
      text: "I want a two bedroom in Marina",
      durationSeconds: 4,
      language: "en",
    });
    const db = fakeDb();

    const out = await normalizeInbound(
      baseArgs(db, {
        inboundBody: "",
        mediaUrls: ["https://api.twilio.com/media/abc"],
        mediaTypes: ["audio/ogg"],
      }),
    );

    expect(out.hasVoiceNote).toBe(true);
    expect(out.effectiveBody).toBe("I want a two bedroom in Marina");
    expect(db.sets).toHaveLength(1); // one round trip, not two
    expect(db.sets[0]).toEqual({
      body: "I want a two bedroom in Marina",
      voiceTranscript: "I want a two bedroom in Marina",
      languageDetected: "en",
    });
  });
});
