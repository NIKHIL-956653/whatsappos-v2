import { describe, expect, it } from "vitest";
import { detectReplyScript } from "../src/eval/script";

describe("detectReplyScript", () => {
  it("labels Latin, Arabic and Devanagari text", () => {
    expect(detectReplyScript("Sure — a 2BR in Marina is around AED 2M.")).toBe("en");
    expect(detectReplyScript("أكيد، شقة بغرفتي نوم في المارينا حوالي مليوني درهم.")).toBe("ar");
    expect(detectReplyScript("ज़रूर, मरीना में 2BHK लगभग 20 लाख दिरहम का है।")).toBe("hi");
  });

  it("ignores digits, punctuation and emoji; empty or null is none", () => {
    expect(detectReplyScript("AED 2,000,000 🏢")).toBe("en");
    expect(detectReplyScript("2,000,000 🏢 !!!")).toBe("none");
    expect(detectReplyScript("")).toBe("none");
    expect(detectReplyScript(null)).toBe("none");
  });

  it("tolerates a few foreign tokens (brand names, 'AED') inside a dominant script", () => {
    expect(
      detectReplyScript("مرحباً بك! الميزانية AED 2M مناسبة تماماً لشقة جميلة في المارينا"),
    ).toBe("ar");
  });

  it("returns mixed when no script reaches two thirds", () => {
    expect(detectReplyScript("hello there my friend, مرحبا بك يا صديقي")).toBe("mixed");
  });
});
