import { describe, expect, it } from "vitest";
import {
  MAX_TRUNCATION_RETRIES,
  decideLanguageSwitch,
  maxTokensFor,
} from "../src/agent/language-policy";

const LONG_AR = "مرحبا، أبحث عن شقة بغرفتي نوم في دبي مارينا";
const LONG_EN = "Hi, I'm looking for a two bedroom apartment in Marina";

describe("decideLanguageSwitch", () => {
  it("first message: switches on a confident verdict", () => {
    expect(
      decideLanguageSwitch({
        current: "en",
        detected: "ar",
        confidence: 0.99,
        body: LONG_AR,
        previousVerdict: undefined,
      }),
    ).toEqual({ switchTo: "ar", reason: "first_message" });
  });
  it("first message: a one-word Arabic greeting is enough, a one-word English one is not", () => {
    expect(
      decideLanguageSwitch({
        current: "en",
        detected: "ar",
        confidence: 0.99,
        body: "مرحبا",
        previousVerdict: undefined,
      }).switchTo,
    ).toBe("ar");
    expect(
      decideLanguageSwitch({
        current: "ar",
        detected: "en",
        confidence: 0.9,
        body: "hi",
        previousVerdict: undefined,
      }),
    ).toEqual({ switchTo: null, reason: "too_short" });
  });
  it("the pilot's bug: 'ok' from an Arabic lead no longer flips the conversation", () => {
    expect(
      decideLanguageSwitch({
        current: "ar",
        detected: "en",
        confidence: 0.9,
        body: "ok",
        previousVerdict: "ar",
      }),
    ).toEqual({ switchTo: null, reason: "too_short" });
    expect(
      decideLanguageSwitch({
        current: "ar",
        detected: "en",
        confidence: 0.9,
        body: "Marina Gate 2",
        previousVerdict: "ar",
      }),
    ).toEqual({ switchTo: null, reason: "too_short" });
  });
  it("established lead: needs two consecutive verdicts", () => {
    const first = decideLanguageSwitch({
      current: "ar",
      detected: "en",
      confidence: 0.9,
      body: LONG_EN,
      previousVerdict: "ar",
    });
    expect(first).toEqual({ switchTo: null, reason: "awaiting_confirmation" });
    const second = decideLanguageSwitch({
      current: "ar",
      detected: "en",
      confidence: 0.9,
      body: LONG_EN,
      previousVerdict: "en",
    });
    expect(second).toEqual({ switchTo: "en", reason: "two_consecutive" });
  });
  it("never switches on: no verdict, same language, 'other', low confidence, unknown previous", () => {
    const base = { current: "en" as const, body: LONG_AR, previousVerdict: "ar" as const };
    expect(decideLanguageSwitch({ ...base, detected: null, confidence: 0 }).reason).toBe(
      "no_verdict",
    );
    expect(decideLanguageSwitch({ ...base, detected: "en", confidence: 0.99 }).reason).toBe(
      "same_language",
    );
    expect(decideLanguageSwitch({ ...base, detected: "other", confidence: 0.95 }).reason).toBe(
      "unsupported",
    );
    expect(decideLanguageSwitch({ ...base, detected: "ar", confidence: 0.55 }).reason).toBe(
      "low_confidence",
    );
    expect(
      decideLanguageSwitch({ ...base, detected: "ar", confidence: 0.99, previousVerdict: null })
        .reason,
    ).toBe("previous_unknown");
  });
});

describe("maxTokensFor", () => {
  it("gives Arabic and Hindi a larger budget and doubles on retry", () => {
    expect(maxTokensFor("en")).toBe(512);
    expect(maxTokensFor("ar")).toBe(800);
    expect(maxTokensFor("hi")).toBe(800);
    expect(maxTokensFor("en", 1)).toBe(1024);
    expect(maxTokensFor("ar", 1)).toBe(1600);
    expect(MAX_TRUNCATION_RETRIES).toBe(1);
  });
});
