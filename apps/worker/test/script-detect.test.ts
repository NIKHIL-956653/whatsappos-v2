import { describe, expect, it } from "vitest";
import {
  detectReplyScript,
  detectScript,
  languageFromScript,
  looksArabizi,
  looksHinglish,
  tokens,
} from "../src/agent/script-detect";

describe("detectScript", () => {
  it("labels the dominant script and reports shares", () => {
    expect(detectScript("Looking for a 2BR in Marina").script).toBe("latin");
    expect(detectScript("أبحث عن شقة غرفتين في دبي مارينا").script).toBe("arabic");
    expect(detectScript("मुझे मरीना में 2 बेडरूम चाहिए").script).toBe("devanagari");
    expect(detectScript("Ищу квартиру в Марине").script).toBe("other");
    expect(detectScript("Hello there friend, مرحبا بك يا صديقي العزيز").script).toBe("mixed");
    expect(detectScript("2,000,000 🏢 !!!").script).toBe("none");
    expect(detectScript("").script).toBe("none");
    expect(detectScript(null).script).toBe("none");
  });
  it("tolerates a few foreign tokens inside a dominant script", () => {
    expect(
      detectScript("مرحباً بك! الميزانية AED 2M مناسبة تماماً لشقة جميلة في المارينا").script,
    ).toBe("arabic");
    expect(detectScript("Budget is 2M AED, area Marina or JBR, habibi").script).toBe("latin");
  });

  it("counts words, and treats Latin names/units as neutral inside a non-Latin reply", () => {
    // Real Phase 2 replies that the letter-level metric mislabelled "mixed".
    expect(
      detectScript(
        "*Marina Gate 2* की डिटेल्स:\n*कीमत:* AED 2,700,000\n*साइज़:* 1,410 sqft | 2 बेडरूम, 3 बाथरूम\n*सुविधाएँ:* Gym, Pool, Concierge, Beach Access",
      ).script,
    ).toBe("devanagari");
    expect(
      detectScript("لدينا في JBR خيار واحد: *Bahar (JBR)* — 3 غرف نوم، 4,200,000 درهم.").script,
    ).toBe("arabic");
    // Lowercase English prose still counts against the non-Latin script.
    expect(detectScript("Hello there friend, مرحبا بك يا صديقي العزيز").script).toBe("mixed");
    // An all-Latin reply is Latin even when every word is capitalised.
    expect(detectScript("Marina Gate 2").script).toBe("latin");
    expect(detectScript("ok").words).toBe(1);
  });
});

describe("detectReplyScript", () => {
  it("maps scripts to eval labels", () => {
    expect(detectReplyScript("Sure — a 2BR in Marina is around AED 2M.")).toBe("en");
    expect(detectReplyScript("أكيد، شقة بغرفتي نوم في المارينا حوالي مليوني درهم.")).toBe("ar");
    expect(detectReplyScript("ज़रूर, मरीना में 2BHK लगभग 20 लाख दिरहम का है।")).toBe("hi");
    expect(detectReplyScript("Конечно")).toBe("other");
    expect(detectReplyScript("hello there my friend, مرحبا بك يا صديقي")).toBe("mixed");
    expect(detectReplyScript("AED 2,000,000 🏢")).toBe("en");
    expect(detectReplyScript("")).toBe("none");
  });

  it("keeps a Hindi reply labelled hi when amenities are written in Latin script", () => {
    // Live run phase-5-gate: six lowercase English nouns in an otherwise
    // Hindi reply took Devanagari to ~78%, under the 80% inbound line.
    const reply =
      "*मरीना गेट 2* — 2 बेडरूम, 3 बाथरूम, 1,410 sqft, पूरा समुद्री व्यू। कीमत AED 2,700,000. ट्रांसफ़र पर खाली।\n\nइसमें अपग्रेडेड फ़िनिश, 2 कवर्ड पार्किंग, gym, pool, concierge और beach access भी है।";
    expect(detectReplyScript(reply)).toBe("hi");
    // Inbound detection is unchanged: the same text is below its 80% line.
    expect(detectScript(reply).script).toBe("mixed");
  });

  it("still calls a half-and-half reply mixed", () => {
    expect(
      detectReplyScript(
        "आपका budget क्या है और आपको कितने bedrooms चाहिए? please share your preferred area",
      ),
    ).toBe("mixed");
  });
});

describe("romanised gates", () => {
  it("tokens", () => {
    expect(tokens("Mujhe 2BHK chahiye, Marina me!")).toEqual([
      "mujhe",
      "2bhk",
      "chahiye",
      "marina",
      "me",
    ]);
  });
  it("looksHinglish needs two distinct lexicon words", () => {
    expect(looksHinglish("mujhe marina me 2bhk chahiye")).toBe(true);
    expect(looksHinglish("budget kitna hai aapka")).toBe(true);
    expect(looksHinglish("Marina Gate 2 is my favourite building")).toBe(false);
    expect(looksHinglish("ok bhai")).toBe(false); // one hit
    expect(looksHinglish("yes")).toBe(false);
  });
  it("looksArabizi needs two hits or a numeral-word plus one", () => {
    expect(looksArabizi("3ndi budget 2M, shu fi bil marina?")).toBe(true);
    expect(looksArabizi("yalla habibi send the brochure")).toBe(true);
    expect(looksArabizi("7abibi ana bidi sha2a")).toBe(true);
    expect(looksArabizi("Marina Gate 2, 3 bedrooms, 2 parking")).toBe(false);
    expect(looksArabizi("ok habibi")).toBe(false); // one hit
  });
});

describe("languageFromScript", () => {
  it("script-distinct text is final and confident", () => {
    expect(languageFromScript("أبحث عن شقة")).toEqual({
      language: "ar",
      confidence: 0.99,
      source: "script",
    });
    expect(languageFromScript("मुझे शक चाहिए")).toEqual({
      language: "hi",
      confidence: 0.99,
      source: "script",
    });
    expect(languageFromScript("Ищу квартиру")).toEqual({
      language: "other",
      confidence: 0.95,
      source: "script",
    });
    expect(languageFromScript("2 bedrooms in Marina please")).toEqual({
      language: "en",
      confidence: 0.9,
      source: "script",
    });
  });
  it("romanised text is a lexicon guess for the classifier to confirm", () => {
    expect(languageFromScript("mujhe marina me 2bhk chahiye")).toEqual({
      language: "hi",
      confidence: 0.6,
      source: "lexicon",
    });
    expect(languageFromScript("3ndi budget 2M, shu fi bil marina?")).toEqual({
      language: "ar",
      confidence: 0.6,
      source: "lexicon",
    });
  });
  it("code-switched text is labelled by the larger non-Latin share, below the switch threshold", () => {
    const v = languageFromScript("Hello my friend, ابغى شقة في المارينا");
    expect(v?.language).toBe("ar");
    expect(v?.source).toBe("script");
    expect(v?.confidence ?? 0).toBeGreaterThanOrEqual(0.4);
    expect(v?.confidence ?? 1).toBeLessThan(0.85);
  });
  it("no letters → no verdict", () => {
    expect(languageFromScript("2")).toBeNull();
    expect(languageFromScript("👍")).toBeNull();
    expect(languageFromScript("start_ai")).not.toBeNull(); // a payload id is Latin letters: en
  });
});
