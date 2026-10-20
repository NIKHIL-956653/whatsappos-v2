/**
 * Multi-script numeric extraction for the anti-hallucination post-check
 * (Phase 1, finding F2). Interim by design: Phase 3 may replace numeric
 * output with structured references, at which point this becomes the
 * fallback for bare numerals rather than the primary guard.
 *
 * The pilot's guard was `/\bAED\s*([\d,]+...)\b/` — ASCII digits, the literal
 * token "AED", currency before the number. Arabic writes the currency after
 * the number and in Arabic (٢٬٧٠٠٬٠٠٠ درهم), Hindi likewise (20 लाख दिरहम),
 * and JavaScript's \d never matches Arabic-Indic or Devanagari digits. So the
 * guard matched nothing in two of three languages and passed every reply.
 *
 * This module finds price and area mentions regardless of script, digit set,
 * currency position, or multiplier vocabulary, and returns canonical AED /
 * sqft values for set-membership checks.
 */

export interface PriceMention {
  /** The text as written, trimmed. */
  raw: string;
  /** Canonical value in whole AED. */
  valueAed: number;
}

export interface AreaMention {
  raw: string;
  /** Canonical value in whole sqft (sqm converted). */
  valueSqft: number;
  unit: "sqft" | "sqm";
}

const SQFT_PER_SQM = 10.7639;

// ---------------------------------------------------------------------------
// Digit and separator normalisation
// ---------------------------------------------------------------------------

const DIGIT_MAP: Record<string, string> = {};
for (let i = 0; i < 10; i++) {
  DIGIT_MAP[String.fromCharCode(0x0660 + i)] = String(i); // Arabic-Indic ٠..٩
  DIGIT_MAP[String.fromCharCode(0x06f0 + i)] = String(i); // Eastern Arabic (Persian/Urdu) ۰..۹
  DIGIT_MAP[String.fromCharCode(0x0966 + i)] = String(i); // Devanagari ०..९
}

/**
 * Map every supported digit set to ASCII and Arabic numeric separators to
 * ASCII ones (U+066C thousands → ",", U+066B decimal → ".", and an Arabic
 * comma U+060C between digit groups → ","). Length-preserving for digits.
 */
export function toAsciiDigits(text: string): string {
  let out = "";
  for (const ch of text) out += DIGIT_MAP[ch] ?? ch;
  return out
    .replace(/٬/g, ",")
    .replace(/٫/g, ".")
    .replace(/(\d)،(?=\d{3}(?!\d))/g, "$1,");
}

// ---------------------------------------------------------------------------
// Grammar
// ---------------------------------------------------------------------------

// "2,700,000" / "2700000" / "2.7" / "1 450" (thin space between groups)
const NUM = String.raw`\d{1,3}(?:[,\s  ]\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;

// Currency in any supported language/script. Arabic forms are matched on
// the raw text (no diacritics stripped), so include the tanween variants.
const CUR = String.raw`(?:aed|dhs?\.?|dirhams?|د\.?إ\.?|درهم(?:ا|اً|ًا)?|دراهم|دِرهم|दिरहम(?:्स)?|दिरहाम|एईडी)`;

// Multipliers that make a bare number a price even without a currency token.
// A bare single-letter "m" counts only when attached ("2.7M"), never "2 m"
// (that is a width), so the word forms and the attached letter are split.
const MILLION_WORDS = String.raw`(?:mn|mil|million|millions|مليون|ملايين|ملیون|मिलियन|लाख|lakh|lakhs|lac|lacs|करोड़|करोड|crore|crores|cr)`;
const MILLION_CLASS = `(?:m|${MILLION_WORDS})`;
// Multipliers that need a currency token nearby to count as a price.
const THOUSAND_CLASS = String.raw`(?:k|thousand|ألف|الف|آلاف|الاف|हज़ार|हजार|hazaar|hazar)`;
const MULT = `(?:${MILLION_CLASS}|${THOUSAND_CLASS})`;

// Arabic word-numbers that appear without digits: "مليوني درهم" (two million).
const AR_WORD_MILLIONS = String.raw`(?:مليونين|مليوني|مليونان|نصف مليون|نص مليون|ربع مليون|مليون ونصف|مليون ونص|مليون)`;

function multiplierValue(token: string | undefined): number {
  if (!token) return 1;
  const t = token.toLowerCase();
  if (/^(?:m|mn|mil|million|millions|مليون|ملايين|ملیون|मिलियन)$/u.test(t)) return 1_000_000;
  if (/^(?:लाख|lakh|lakhs|lac|lacs)$/u.test(t)) return 100_000;
  if (/^(?:करोड़|करोड|crore|crores|cr)$/u.test(t)) return 10_000_000;
  if (/^(?:k|thousand|ألف|الف|آلاف|الاف|हज़ार|हजार|hazaar|hazar)$/u.test(t)) return 1_000;
  return 1;
}

function arabicWordMillions(token: string): number {
  if (/^(?:مليونين|مليوني|مليونان)$/u.test(token)) return 2_000_000;
  if (/^(?:نصف مليون|نص مليون)$/u.test(token)) return 500_000;
  if (/^ربع مليون$/u.test(token)) return 250_000;
  if (/^(?:مليون ونصف|مليون ونص)$/u.test(token)) return 1_500_000;
  return 1_000_000;
}

function parseNumber(num: string): number | null {
  const cleaned = num.replace(/[,\s  ]/g, "");
  const v = Number(cleaned);
  return Number.isFinite(v) ? v : null;
}

// One alternation so each span is consumed once. Group layout:
//   1,2,3   currency-first:  CUR NUM MULT?
//   4,5,6   number-first:    NUM MULT? CUR
//   7,8     bare million:    NUM million-word | NUM"m"   (no currency needed)
//   9,10    arabic words:    AR_WORD_MILLIONS CUR? | CUR AR_WORD_MILLIONS
const PRICE_RE = new RegExp(
  [
    String.raw`(${CUR})\s*(${NUM})\s*(${MULT})?`,
    String.raw`(${NUM})\s*(${MULT})?\s*(${CUR})`,
    String.raw`(${NUM})(\s*${MILLION_WORDS}|m)`,
    String.raw`(${AR_WORD_MILLIONS})(?:\s+(?:و\s*)?(${CUR}))?`,
  ]
    // Latin letters and digits block a match on the left; Arabic clitics
    // ("ب2,700,000 درهم" = "for 2.7M") do not. Nothing alphanumeric may follow.
    .map((alt) => `(?:(?<![A-Za-z\\p{N}])${alt}(?![\\p{L}\\p{N}]))`)
    .join("|"),
  "giu",
);

/** Every price mention in the text, in canonical whole AED. */
export function extractPriceMentions(text: string): PriceMention[] {
  const ascii = toAsciiDigits(text);
  const out: PriceMention[] = [];
  for (const m of ascii.matchAll(PRICE_RE)) {
    let value: number | null = null;
    if (m[2] !== undefined) {
      value = scale(parseNumber(m[2]), multiplierValue(m[3]));
    } else if (m[4] !== undefined) {
      value = scale(parseNumber(m[4]), multiplierValue(m[5]));
    } else if (m[7] !== undefined) {
      value = scale(parseNumber(m[7]), multiplierValue(m[8]?.trim()));
    } else if (m[9] !== undefined) {
      // Word-number without a currency only counts next to a currency token
      // or when it is the unambiguous dual/half form.
      const word = m[9];
      const hasCurrency = m[10] !== undefined;
      if (hasCurrency || /^(?:مليونين|مليوني|مليونان|نصف مليون|نص مليون|ربع مليون)$/u.test(word)) {
        value = arabicWordMillions(word);
      }
    }
    if (value !== null && value > 0) out.push({ raw: m[0].trim(), valueAed: Math.round(value) });
  }
  return out;
}

function scale(base: number | null, mult: number): number | null {
  return base === null ? null : base * mult;
}

const SQFT_UNIT = String.raw`(?:sq\.?\s*ft\.?|sqft|sq\s*feet|square\s*f(?:ee|oo)t|ft²|ft2|قدم(?:اً|ًا|ا)?\s*مربع(?:ة|ه|اً|ًا|ا)?|قدم²|वर्ग\s*फ(?:ु|ी)ट|स्क्व(?:ा|े)यर\s*फ(?:ी|ु)ट)`;
const SQM_UNIT = String.raw`(?:sq\.?\s*m\.?|sqm|m²|m2|square\s*met(?:er|re)s?|متر\s*مربع(?:ة|ه|اً|ًا)?|متر²|م²|वर्ग\s*मीटर)`;

const AREA_RE = new RegExp(
  String.raw`(?<![A-Za-z\p{N}])(${NUM})\s*(?:(${SQFT_UNIT})|(${SQM_UNIT}))(?![\p{L}\p{N}])`,
  "giu",
);

/** Every area mention in the text, in canonical whole sqft. */
export function extractAreaMentions(text: string): AreaMention[] {
  const ascii = toAsciiDigits(text);
  const out: AreaMention[] = [];
  for (const m of ascii.matchAll(AREA_RE)) {
    const n = parseNumber(m[1] ?? "");
    if (n === null || n <= 0) continue;
    if (m[3] !== undefined) {
      out.push({ raw: m[0].trim(), valueSqft: Math.round(n * SQFT_PER_SQM), unit: "sqm" });
    } else {
      out.push({ raw: m[0].trim(), valueSqft: Math.round(n), unit: "sqft" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Grounding with rounding tolerance
// ---------------------------------------------------------------------------

/** Number of significant digits in a value (2,700,000 → 2; 2,650,000 → 3; 1,450 → 3). */
export function significantDigits(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const digits = Math.round(Math.abs(value)).toString().replace(/0+$/, "");
  return digits.length;
}

function roundToSignificant(value: number, sig: number): number {
  if (value === 0 || sig <= 0) return value;
  const magnitude = 10 ** (Math.floor(Math.log10(Math.abs(value))) - sig + 1);
  return Math.round(value / magnitude) * magnitude;
}

/**
 * The allowed value a mention is grounded on, or null. A mention is grounded
 * when it equals an allowed value, is within ±1% of one, or is a legitimate
 * rounding of one at the precision the mention was written in ("2.7M" for a
 * 2,690,000 listing; "1,450 sqft" for 1,448). The pilot's exact-match rule
 * blocked honest roundings and escalated healthy conversations.
 */
export function matchAllowed(value: number, allowed: Iterable<number>): number | null {
  const sig = significantDigits(value);
  for (const a of allowed) {
    if (!Number.isFinite(a) || a <= 0) continue;
    if (a === value) return a;
    if (Math.abs(a - value) / a <= 0.01) return a;
    if (sig > 0 && sig <= 3 && roundToSignificant(a, sig) === value) return a;
  }
  return null;
}
