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

describe("normalizeInbound — messages.language_detected (Phase 0 instrumentation)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("writes the detector's raw verdict to the inbound row for a text message", async () => {
    vi.mocked(detectLanguage).mockResolvedValue({ language: "ar", confidence: 0.97 });
    const db = fakeDb();

    const out = await normalizeInbound(
      baseArgs(db, { inboundBody: "أبحث عن شقة غرفتين في دبي مارينا" }),
    );

    expect(out.detectedLanguage).toBe("ar");
    expect(out.detectedLanguageRaw).toBe("ar");
    expect(db.sets).toEqual([{ languageDetected: "ar" }]);
  });

  it("records 'other' verbatim but keeps the lead's current language for the turn", async () => {
    vi.mocked(detectLanguage).mockResolvedValue({ language: "other", confidence: 0.9 });
    const db = fakeDb();

    const out = await normalizeInbound(baseArgs(db, { inboundBody: "Kumusta, may bahay ba?" }));

    expect(out.detectedLanguage).toBe("en"); // unchanged: 'other' never switches the turn language
    expect(out.detectedLanguageRaw).toBe("other"); // but the honest verdict is still recorded
    expect(db.sets).toEqual([{ languageDetected: "other" }]);
  });

  it("does not record a verdict when the detector failed (confidence 0)", async () => {
    // classifiers.ts returns { language: 'en', confidence: 0 } on any failure —
    // that 'en' is a fallback, not a detection, and must not pollute metrics.
    vi.mocked(detectLanguage).mockResolvedValue({ language: "en", confidence: 0 });
    const db = fakeDb();

    const out = await normalizeInbound(baseArgs(db));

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
    vi.mocked(detectLanguage).mockResolvedValue({ language: "en", confidence: 0.95 });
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
