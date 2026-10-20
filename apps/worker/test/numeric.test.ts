import { describe, expect, it } from "vitest";
import {
  extractAreaMentions,
  extractPriceMentions,
  matchAllowed,
  significantDigits,
  toAsciiDigits,
} from "../src/agent/numeric";

const prices = (text: string) => extractPriceMentions(text).map((m) => m.valueAed);
const areas = (text: string) => extractAreaMentions(text).map((m) => m.valueSqft);

describe("toAsciiDigits", () => {
  it("maps Arabic-Indic, Eastern Arabic and Devanagari digits and Arabic separators", () => {
    expect(toAsciiDigits("٢٬٧٠٠٬٠٠٠")).toBe("2,700,000");
    expect(toAsciiDigits("۲۷۰۰۰۰۰")).toBe("2700000");
    expect(toAsciiDigits("२०")).toBe("20");
    expect(toAsciiDigits("٢٫٧")).toBe("2.7");
    expect(toAsciiDigits("٢،٧٠٠،٠٠٠ درهم")).toBe("2,700,000 درهم");
    expect(toAsciiDigits("نعم، 2 غرف")).toBe("نعم، 2 غرف"); // sentence comma untouched
  });
});

describe("extractPriceMentions", () => {
  // The audit table (F2): every row returned [] from the pilot's regex except the first.
  it("English — currency first, with and without shorthand", () => {
    expect(prices("This unit is AED 2,700,000 and 1,450 sqft.")).toEqual([2_700_000]);
    expect(prices("Around AED 2.7M, or AED 95K deposit")).toEqual([2_700_000, 95_000]);
    expect(prices("Dhs 2,700,000 / 2.7m dirhams / AED2700000")).toEqual([
      2_700_000, 2_700_000, 2_700_000,
    ]);
  });
  it("Arabic — currency after the number, Western and Arabic-Indic digits", () => {
    expect(prices("هذه الوحدة بسعر 2,700,000 درهم ومساحتها 1,450 قدم مربع.")).toEqual([2_700_000]);
    expect(prices("السعر حوالي 2.7 مليون درهم.")).toEqual([2_700_000]);
    expect(prices("السعر ٢,٧٠٠,٠٠٠ درهم")).toEqual([2_700_000]);
    expect(prices("السعر ٢٫٧ مليون درهم")).toEqual([2_700_000]);
    expect(prices("ب2,700,000 درهم")).toEqual([2_700_000]);
    expect(prices("الإيجار 95 ألف درهم سنوياً")).toEqual([95_000]);
    expect(prices("بـ 2.5 مليون")).toEqual([2_500_000]);
  });
  it("Arabic — word numbers (dual, half) next to the currency", () => {
    expect(prices("الميزانية مليوني درهم")).toEqual([2_000_000]);
    expect(prices("حوالي مليون ونص درهم")).toEqual([1_500_000]);
    expect(prices("نصف مليون درهم مقدم")).toEqual([500_000]);
    expect(prices("مليونين")).toEqual([2_000_000]);
    // A bare "million" that is not a price ("more than a million people") is ignored.
    expect(prices("أكثر من مليون شخص يعيشون في دبي")).toEqual([]);
  });
  it("Hindi — Devanagari digits and lakh/crore multipliers", () => {
    expect(prices("यह यूनिट 2,700,000 दिरहम की है, 1,450 वर्ग फुट।")).toEqual([2_700_000]);
    expect(prices("बजट 20 लाख दिरहम")).toEqual([2_000_000]);
    expect(prices("कीमत २७ लाख दिरहम है")).toEqual([2_700_000]);
    expect(prices("1.5 करोड़ दिरहम")).toEqual([15_000_000]);
    expect(prices("budget 20 lakh AED, max 25 lakh")).toEqual([2_000_000, 2_500_000]);
  });
  it("bare million-class numbers count as prices; bare thousands and widths do not", () => {
    expect(prices("2.7M")).toEqual([2_700_000]);
    expect(prices("about 2 million")).toEqual([2_000_000]);
    expect(prices("a 2 m wide balcony")).toEqual([]);
    expect(prices("95k")).toEqual([]);
    expect(prices("2 bedrooms, 3 bathrooms, built in 2019")).toEqual([]);
    expect(prices("Tower 2, unit 1204")).toEqual([]);
  });
  it("keeps the raw text for the audit log", () => {
    expect(extractPriceMentions("السعر ٢,٧٠٠,٠٠٠ درهم.")[0]?.raw).toBe("2,700,000 درهم");
  });
});

describe("extractAreaMentions", () => {
  it("sqft in three scripts", () => {
    expect(areas("1,450 sqft")).toEqual([1450]);
    expect(areas("1450 sq. ft.")).toEqual([1450]);
    expect(areas("مساحتها 1,450 قدم مربع")).toEqual([1450]);
    expect(areas("١٤٥٠ قدماً مربعاً")).toEqual([1450]);
    expect(areas("1,450 वर्ग फुट")).toEqual([1450]);
    expect(areas("१४५० वर्ग फीट")).toEqual([1450]);
  });
  it("converts square metres", () => {
    expect(areas("135 sqm")).toEqual([1453]);
    expect(areas("135 متر مربع")).toEqual([1453]);
    expect(extractAreaMentions("135 m²")[0]?.unit).toBe("sqm");
  });
  it("ignores unrelated numbers", () => {
    expect(areas("2 bedrooms on the 14th floor")).toEqual([]);
  });
});

describe("matchAllowed", () => {
  it("exact, ±1%, and rounding at the mention's precision", () => {
    expect(matchAllowed(2_700_000, [2_700_000])).toBe(2_700_000);
    expect(matchAllowed(2_700_000, [2_690_000])).toBe(2_690_000); // within 1%
    expect(matchAllowed(2_700_000, [2_650_000])).toBe(2_650_000); // "2.7M" for 2.65M: 2 sig figs
    expect(matchAllowed(2_650_000, [2_653_000])).toBe(2_653_000); // "2.65M": ±1%
    expect(matchAllowed(1_450, [1_448])).toBe(1_448);
    expect(matchAllowed(2_000_000, [2_000_000, 3_000_000])).toBe(2_000_000);
  });
  it("rejects genuinely different values", () => {
    expect(matchAllowed(2_700_000, [2_400_000])).toBeNull();
    expect(matchAllowed(2_700_000, [])).toBeNull();
    expect(matchAllowed(1_000_000, [2_000_000])).toBeNull();
    expect(matchAllowed(2_750_000, [2_700_000])).toBeNull(); // 1.9% off, 3 sig figs
  });
  it("significantDigits", () => {
    expect(significantDigits(2_700_000)).toBe(2);
    expect(significantDigits(2_650_000)).toBe(3);
    expect(significantDigits(1_450)).toBe(3);
    expect(significantDigits(0)).toBe(0);
  });
});
