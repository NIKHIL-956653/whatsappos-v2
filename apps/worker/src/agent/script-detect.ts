import type { DetectedLanguage } from "@whatsappos/shared";

/**
 * Deterministic script detection (Phase 1, finding F10).
 *
 * Arabic and Devanagari are script-distinct: a Unicode block count decides
 * `ar` / `hi` / `en` in microseconds, with no network call and no cost. The
 * pilot spent one Haiku round trip per inbound on this. The only genuinely
 * ambiguous input is Latin-script text that is actually romanised Hindi
 * ("mujhe 2bhk chahiye") or romanised Arabic ("3ndi budget 2M") — a small
 * lexicon flags those and ONLY those go to the classifier for confirmation.
 */

export type Script = "latin" | "arabic" | "devanagari" | "other" | "mixed" | "none";

export interface ScriptDetection {
  script: Script;
  /** Share of counted words per script, each 0..1; all zero when there are no words. */
  shares: { latin: number; arabic: number; devanagari: number; other: number };
  /** Words that carried letters and were counted (neutral Latin names excluded). */
  words: number;
}

const LATIN = /[A-Za-z\u00C0-\u024F]/u;
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/u;
const DEVANAGARI = /[\u0900-\u097F]/u;
const LETTER = /\p{L}/u;
const UPPER = /^\p{Lu}/u;

/** 80% for inbound text: a few foreign words must not flip the label. */
const DOMINANCE = 0.8;

/**
 * Two in three for labelling a REPLY. A Hindi reply naturally carries
 * English nouns in Latin script — "gym, pool, concierge, beach access",
 * "sqft" — because that is how Hindi speakers in Dubai write; at 80% six
 * such words relabelled an honest Hindi reply "mixed" in the eval suite.
 * The question for a reply is only "is it in the lead's language", and two
 * of every three words in that script answers yes; a half-and-half reply is
 * still "mixed". Inbound detection keeps 80% because its mistakes are
 * sticky (they flip the lead's language).
 */
export const REPLY_DOMINANCE = 2 / 3;

export interface DetectScriptOptions {
  /** Share a script needs to be the label; below it the text is "mixed". */
  dominance?: number;
}

type WordScript = "latin" | "arabic" | "devanagari" | "other";

/**
 * Word-level, not letter-level. An Arabic or Hindi reply naturally carries
 * Latin proper nouns and units — "*Marina Gate 2* — 2,700,000 درهم",
 * "AED 2,700,000 की कीमत" — and counting their letters labelled honest
 * Hindi replies "mixed". So each word is classified by the script of its
 * letters, and when any non-Latin word is present, Latin words that start
 * with a capital or are all capitals (names, AED, JBR) are neutral: they
 * neither count for Latin nor against it. Lowercase Latin words — actual
 * English prose — still count.
 */
export function detectScript(
  text: string | null | undefined,
  opts: DetectScriptOptions = {},
): ScriptDetection {
  const dominance = opts.dominance ?? DOMINANCE;
  const zero = { latin: 0, arabic: 0, devanagari: 0, other: 0 };
  if (!text) return { script: "none", shares: zero, words: 0 };

  const classified: Array<{ script: WordScript; neutralCandidate: boolean }> = [];
  for (const raw of text.split(/[^\p{L}\p{M}\p{N}'’]+/u)) {
    if (!raw) continue;
    const counts = { ...zero };
    for (const ch of raw) {
      if (LATIN.test(ch)) counts.latin += 1;
      else if (ARABIC.test(ch)) counts.arabic += 1;
      else if (DEVANAGARI.test(ch)) counts.devanagari += 1;
      else if (LETTER.test(ch)) counts.other += 1;
    }
    const total = counts.latin + counts.arabic + counts.devanagari + counts.other;
    if (total === 0) continue;
    const script = (Object.keys(counts) as WordScript[]).reduce((best, k) =>
      counts[k] > counts[best] ? k : best,
    );
    const lettersOnly = raw.replace(/[^\p{L}]/gu, "");
    const neutralCandidate =
      script === "latin" && (UPPER.test(lettersOnly) || lettersOnly === lettersOnly.toUpperCase());
    classified.push({ script, neutralCandidate });
  }
  if (classified.length === 0) return { script: "none", shares: zero, words: 0 };

  const hasNonLatin = classified.some((w) => w.script !== "latin");
  const counted = hasNonLatin ? classified.filter((w) => !w.neutralCandidate) : classified;
  const pool = counted.length > 0 ? counted : classified;
  const tally = { ...zero };
  for (const w of pool) tally[w.script] += 1;
  const words = pool.length;
  const shares = {
    latin: tally.latin / words,
    arabic: tally.arabic / words,
    devanagari: tally.devanagari / words,
    other: tally.other / words,
  };
  let script: Script = "mixed";
  if (shares.latin >= dominance) script = "latin";
  else if (shares.arabic >= dominance) script = "arabic";
  else if (shares.devanagari >= dominance) script = "devanagari";
  else if (shares.other >= dominance) script = "other";
  return { script, shares, words };
}

/** Reply label used by the eval harness. */
export type ReplyScript = "en" | "ar" | "hi" | "other" | "mixed" | "none";

export function detectReplyScript(text: string | null | undefined): ReplyScript {
  const d = detectScript(text, { dominance: REPLY_DOMINANCE });
  switch (d.script) {
    case "none":
      return "none";
    case "latin":
      return "en";
    case "arabic":
      return "ar";
    case "devanagari":
      return "hi";
    case "other":
      return "other";
    case "mixed":
      return "mixed";
  }
}

// ---------------------------------------------------------------------------
// Romanised-language gates (Latin script only)
// ---------------------------------------------------------------------------

/**
 * Hinglish function words and chat vocabulary that do not occur in English.
 * Deliberately excludes short tokens that collide with English ("to", "me",
 * "the", "ha", "ye"). Two distinct hits are required.
 */
const HINGLISH = new Set([
  "hai",
  "hain",
  "nahi",
  "nahin",
  "nhi",
  "kya",
  "kyu",
  "kyun",
  "kyon",
  "mujhe",
  "mujhko",
  "muje",
  "mera",
  "meri",
  "mere",
  "hamara",
  "hamare",
  "humko",
  "humein",
  "chahiye",
  "chaiye",
  "chahiya",
  "kitna",
  "kitni",
  "kitne",
  "mein",
  "aur",
  "bhi",
  "karo",
  "karna",
  "karni",
  "karein",
  "kijiye",
  "toh",
  "hoga",
  "hogi",
  "honge",
  "batao",
  "bataiye",
  "dekhna",
  "dekho",
  "dikhao",
  "dikhaiye",
  "ghar",
  "makan",
  "paisa",
  "paise",
  "lakh",
  "crore",
  "acha",
  "accha",
  "achha",
  "theek",
  "thik",
  "haan",
  "kaise",
  "kaisa",
  "kaisi",
  "kab",
  "kahan",
  "kaha",
  "wala",
  "wali",
  "wale",
  "liye",
  "abhi",
  "kal",
  "aaj",
  "bhai",
  "bhaiya",
  "bhejo",
  "bhej",
  "chahta",
  "chahti",
  "chahte",
  "lena",
  "lene",
  "lunga",
  "lungi",
  "rahe",
  "raha",
  "rahi",
  "hoon",
  "hun",
  "tha",
  "thi",
  "sakta",
  "sakti",
  "sakte",
  "milega",
  "milegi",
  "jaldi",
  "zyada",
  "jyada",
  "thoda",
  "bahut",
  "bohot",
  "bht",
  "sab",
  "kuch",
  "koi",
  "yeh",
  "woh",
  "yahan",
  "wahan",
  "idhar",
  "udhar",
  "kamra",
  "kamre",
  "kiraya",
  "kharidna",
  "kharid",
  "lagta",
  "lagti",
  "matlab",
  "sahi",
  "bilkul",
  "zaroor",
  "jarur",
  "shukriya",
  "dhanyavad",
  "namaste",
  "namaskar",
  "bataye",
  "btao",
  "pls",
  "plz",
]);

/**
 * Arabizi: romanised Arabic with numerals as letters (3 = ع, 7 = ح, 2 = ء,
 * 5 = خ, 9 = ص) plus common chat words. Two distinct hits, or one
 * numeral-word plus one lexicon word.
 */
const ARABIZI = new Set([
  "shu",
  "sho",
  "shou",
  "esh",
  "eish",
  "kifak",
  "kifik",
  "kif",
  "keef",
  "wain",
  "wen",
  "fein",
  "lesh",
  "leh",
  "leish",
  "yalla",
  "yala",
  "inshallah",
  "inshaallah",
  "habibi",
  "habibti",
  "mafi",
  "mafee",
  "khalas",
  "akeed",
  "ana",
  "enta",
  "inta",
  "ente",
  "enti",
  "bidi",
  "biddi",
  "abi",
  "abgha",
  "abga",
  "shukran",
  "mashi",
  "tamam",
  "wallah",
  "walla",
  "aiwa",
  "aywa",
  "bukra",
  "bokra",
  "elyom",
  "alyoum",
  "qadeesh",
  "addesh",
  "bekam",
  "bkam",
  "shaqa",
  "sha2a",
  "beit",
  "bait",
  "ghurfa",
  "ghorfa",
  "ghuraf",
  "sakan",
  "marhaba",
  "ahlan",
  "salam",
  "salaam",
  "momken",
  "mumkin",
  "momkin",
  "ma3",
  "bas",
  "kteer",
  "ktir",
  "wayed",
  "wajed",
  "zain",
  "zein",
  "helw",
  "helo",
]);
const ARABIZI_NUMERAL_WORD = /^[a-z]*[2357][a-z]+$|^[a-z]+[2357][a-z]*$/;

export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter((t) => t.length > 0);
}

export function looksHinglish(text: string): boolean {
  const hits = new Set<string>();
  for (const t of tokens(text)) if (HINGLISH.has(t)) hits.add(t);
  return hits.size >= 2;
}

export function looksArabizi(text: string): boolean {
  const hits = new Set<string>();
  let numeralWords = 0;
  for (const t of tokens(text)) {
    if (ARABIZI.has(t)) hits.add(t);
    else if (ARABIZI_NUMERAL_WORD.test(t)) numeralWords += 1;
  }
  return hits.size >= 2 || (numeralWords >= 1 && hits.size >= 1) || numeralWords >= 2;
}

// ---------------------------------------------------------------------------
// Language verdict
// ---------------------------------------------------------------------------

export interface ScriptLanguage {
  language: DetectedLanguage;
  confidence: number;
  /**
   * "script"  — decided by Unicode block; final.
   * "lexicon" — Latin text that looks romanised; a guess the caller should
   *             confirm with the classifier before acting on it.
   */
  source: "script" | "lexicon";
}

/**
 * Deterministic language verdict for an inbound message, or null when the
 * text has no letters at all (digits, emoji, a button payload).
 *
 * Code-switched text below the 80% dominance line (common in Dubai: "Hello,
 * ابغى شقة في المارينا") is labelled by the larger non-Latin share when it
 * carries at least 40% of the letters, with that share as the confidence —
 * so the verdict is recorded per message but is never confident enough on
 * its own to flip the lead's sticky language (see language-policy.ts).
 */
export function languageFromScript(text: string): ScriptLanguage | null {
  const d = detectScript(text);
  switch (d.script) {
    case "none":
      return null;
    case "arabic":
      return { language: "ar", confidence: 0.99, source: "script" };
    case "devanagari":
      return { language: "hi", confidence: 0.99, source: "script" };
    case "other":
      return { language: "other", confidence: 0.95, source: "script" };
    case "latin":
      if (looksHinglish(text)) return { language: "hi", confidence: 0.6, source: "lexicon" };
      if (looksArabizi(text)) return { language: "ar", confidence: 0.6, source: "lexicon" };
      return { language: "en", confidence: 0.9, source: "script" };
    case "mixed": {
      const { latin, arabic, devanagari } = d.shares;
      if (arabic >= 0.4 && arabic >= devanagari) {
        return { language: "ar", confidence: round2(arabic), source: "script" };
      }
      if (devanagari >= 0.4)
        return { language: "hi", confidence: round2(devanagari), source: "script" };
      if (latin >= 0.4) return { language: "en", confidence: round2(latin), source: "script" };
      return { language: "other", confidence: 0.5, source: "script" };
    }
  }
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
