/**
 * Deterministic compliance keywords — STOP (opt-out) and HUMAN (handoff) —
 * for English, Arabic and Hindi (Devanagari and romanised).
 *
 * Why this file exists (Phase 1, finding F1): the pilot used one regex with
 * `\b` around every alternative. JavaScript's `\b` is defined against
 * [A-Za-z0-9_], so it can never be satisfied next to an Arabic or Devanagari
 * letter — every non-Latin keyword was dead code and an Arabic lead typing
 * توقف was never opted out. Here the boundary is Unicode-aware
 * (`(?<![\p{L}\p{M}\p{N}])` … `(?![\p{L}\p{M}\p{N}])`), the text is
 * normalised first (Arabic diacritics/alef forms, NFKC, case), and every
 * keyword is asserted by a test in its own language.
 *
 * Two match tiers, deliberately:
 *   - whole-message keywords: the message IS the keyword ("STOP", "توقف",
 *     "बंद करो"), after trimming punctuation, emoji and politeness.
 *   - phrases: an unambiguous opt-out anywhere in the text ("stop messaging
 *     me", "لا ترسل لي", "मैसेज मत भेजो").
 * A bare word anywhere was the pilot's rule and it over-matched: "can I stop
 * by the office?" and "cancel the viewing" both opted the lead out of all
 * messaging. Those are the false positives the tier split removes.
 *
 * Vocabulary is written to be conservative (a miss falls through to the
 * consent/deletion classifiers; a false opt-out silences a real lead) and
 * is pending native validation in Phase 6. Wrong pilot entries removed:
 * بند ("clause", not "stop") and वकील ("lawyer", not "person").
 */

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

const ARABIC_DIACRITICS = /[ؐ-ًؚ-ٰٟۖ-ۭـ]/g;

/** Lowercase, NFKC, strip Arabic tashkeel/tatweel, fold alef/yaa variants, collapse whitespace. */
export function normalizeForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(ARABIC_DIACRITICS, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The character folds normalizeForMatch applies, and ONLY those — no
 * lowercasing, trimming or whitespace collapsing, which would corrupt
 * pattern alternatives whose leading space is significant (" لي").
 *
 * Every pattern source and whole-message keyword passes through this at
 * construction. The vocabulary below is written in natural Arabic
 * orthography (الرسائل, ابغى, القائمة) but matched against text that
 * normalizeForMatch has already folded (الرسايل, ابغي, القايمة) — an
 * unfolded alternative is dead code that can never match: the same failure
 * class as finding F1, one layer down. Five alternatives were dead this way
 * when the behavior-coverage eval batch caught one of them.
 */
export function foldForPattern(source: string): string {
  return source
    .replace(ARABIC_DIACRITICS, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي");
}

/** Unicode-aware word boundary: not preceded/followed by a letter, mark or digit. */
const B_START = "(?<![\\p{L}\\p{M}\\p{N}])";
const B_END = "(?![\\p{L}\\p{M}\\p{N}])";

function words(alternatives: readonly string[]): RegExp {
  const folded = alternatives.map(foldForPattern);
  return new RegExp(`${B_START}(?:${folded.join("|")})${B_END}`, "iu");
}

/**
 * Reduce a message to its keyword core for the whole-message tier: drop
 * punctuation, symbols, emoji and digits, then leading/trailing politeness.
 */
export function messageCore(text: string): string {
  const stripped = normalizeForMatch(text)
    .replace(/[^\p{L}\p{M}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const politeness =
    /^(?:please|pls|plz|kindly|thanks|thank you|ok|okay|now|just|من فضلك|لو سمحت|شكرا|कृपया|प्लीज|धन्यवाद|bas|bus|abhi)\s+|\s+(?:please|pls|plz|kindly|thanks|thank you|now|من فضلك|لو سمحت|شكرا|कृपया|प्लीज|धन्यवाद|abhi|ab)$/u;
  let core = stripped;
  for (let i = 0; i < 3; i++) {
    const next = core.replace(politeness, "").trim();
    if (next === core) break;
    core = next;
  }
  return core;
}

// ---------------------------------------------------------------------------
// STOP / opt-out
// ---------------------------------------------------------------------------

/** The whole message (after messageCore) is one of these. */
const STOP_WHOLE_MESSAGE = new Set<string>([
  // English (Meta's standard opt-out set + common variants)
  "stop",
  "stop all",
  "stopall",
  "stop it",
  "stop messaging",
  "stop messages",
  "stop texting",
  "stop sending",
  "unsubscribe",
  "unsub",
  "opt out",
  "optout",
  "cancel",
  "end",
  "quit",
  "remove me",
  "no more messages",
  // Arabic (normalised forms — no diacritics, alef folded)
  "توقف",
  "وقف",
  "قف",
  "ايقاف",
  "الغاء",
  "الغاء الاشتراك",
  "لا تراسلني",
  "ما تراسلني",
  "احذفني",
  "شيلني",
  // Hindi — Devanagari
  "बंद",
  "बंद करो",
  "बंद कर दो",
  "रोको",
  "मत भेजो",
  "हटाओ",
  "हटा दो",
  "मुझे हटाओ",
  "मुझे हटा दो",
  // Hindi — romanised
  "band",
  "band karo",
  "band kar do",
  "bandh karo",
  "roko",
  "mat bhejo",
  "hatao",
  "hata do",
  "mujhe hatao",
  "mujhe hata do",
]);

/** Unambiguous opt-out phrases anywhere in the normalised text. */
const STOP_PHRASES: readonly RegExp[] = [
  // English
  words([
    "stop (?:messaging|texting|sending|contacting|calling|spamming|writing)(?: to)? me",
    "stop (?:the |these |sending )?(?:messages|texts|msgs|notifications)",
    "(?:do not|don'?t|dont) (?:message|text|contact|call|write to|spam) me",
    "(?:do not|don'?t|dont) (?:send|message|text) me (?:any ?more|again|anything)",
    "unsubscribe",
    "opt(?:ing)? me out",
    "opt[ -]?out",
    "remove (?:me|my number)",
    "take me off",
    "delete my number",
    "no more (?:messages|texts|msgs)",
    "leave me alone",
    "not interested,? stop",
  ]),
  // Arabic (normalised: no diacritics, أ/إ/آ → ا, ى → ي)
  words([
    "(?:توقف|توقفو|توقفوا|توقفي|وقفوا) عن (?:ارسال|الارسال|الرسائل|مراسلتي|التواصل|الاتصال)",
    "(?:وقف|اوقف|ايقاف|بطل|بطلي|بطلو|بطلوا) (?:ارسال |الارسال |)?(?:الرسائل|الرسايل|المراسله|المراسلة|التواصل)",
    "(?:بطل|بطلي|بطلو|بطلوا) (?:ترسل|ترسلي|ترسلو|ترسلوا|تبعت|تبعتي|تبعتو|تبعتوا)",
    "(?:لا|ما|مو|مش) (?:ترسل|ترسلي|ترسلو|ترسلوا|تبعت|تبعتي|تبعتو|تبعتوا)(?: لي| لى| ليا| الي)?(?: رسائل| رسايل| شي| حاجه| حاجة)?",
    "(?:لا|ما|مش|مو) (?:تراسلني|تراسلوني|تكلمني|تكلموني|تتواصل معي|تتواصلو معي|تتواصلوا معي|تتصل بي|تتصلوا بي|تتصلو بي)",
    "(?:ما|مش|مو|لا) (?:ابغي|ابي|ابغى|بدي|عايز|عاوز|اريد|اردت) (?:رسائل|رسايل|مراسله|مراسلة|تواصل|اتصال)",
    "(?:الغاء|الغي|الغو|الغوا) الاشتراك",
    "(?:احذفني|احذفوني|شيلني|شيلوني|امسحني|امسحوني|شطبني|شطبوني)(?: من (?:القائمه|القائمة|الليست|الارقام|عندكم))?",
    "(?:احذف|احذفو|احذفوا|شيل|شيلو|شيلوا|امسح|امسحو|امسحوا) رقمي",
    "خلاص (?:لا|ما) (?:ترسل|تراسلني|تبعت)",
  ]),
  // Hindi — Devanagari
  words([
    "(?:मैसेज|मेसेज|संदेश|मैसेजेस|मेसेजेस) (?:मत|नहीं|ना) (?:भेजो|भेजें|भेजिए|भेजना|करो|कीजिए|करें)",
    "मुझे (?:मैसेज|मेसेज|संदेश) (?:मत|नहीं|ना) (?:भेजो|भेजें|भेजिए|करो|कीजिए|करें)",
    "(?:मत|नहीं|ना) (?:भेजो|भेजें|भेजिए) (?:मुझे )?(?:मैसेज|मेसेज|संदेश)",
    "(?:मैसेज|मेसेज|संदेश|नोटिफिकेशन) (?:भेजना |भेजने |भेजने से |करना |करने से )?बंद (?:करो|कर दो|कीजिए|करें|करिए)",
    "बंद (?:करो|कर दो|कीजिए|करें|करिए) (?:ये |यह |यह सब |ये सब )?(?:मैसेज|मेसेज|संदेश)",
    "मुझे (?:इससे |लिस्ट से |इस लिस्ट से )?(?:हटा दो|हटाओ|हटाइए|हटा दीजिए|निकाल दो|निकालो)",
    "मेरा नंबर (?:हटा दो|हटाओ|हटाइए|हटा दीजिए|निकाल दो|डिलीट करो|डिलीट कर दो)",
    "अनसब्सक्राइब",
    "परेशान (?:मत|ना) (?:करो|करें|कीजिए)",
  ]),
  // Hindi — romanised (Hinglish)
  words([
    "(?:message|msg|messages|msgs|sms) (?:mat|nahi|nahin|na) (?:bhejo|bhejna|bhejiye|bhejein|karo|kijiye|karein)",
    "mujhe (?:message|msg|messages|msgs) (?:mat|nahi|nahin|na) (?:bhejo|bhejiye|bhejein|karo|kijiye|karein)",
    "(?:mat|nahi|nahin|na) (?:bhejo|bhejiye|bhejein) (?:mujhe )?(?:message|msg|messages|msgs)",
    "(?:message|msg|messages|msgs|notification|notifications) (?:bhejna |bhejne |bhejne se |karna |karne se )?band (?:karo|kar do|kijiye|karein|kariye)",
    "band (?:karo|kar do|kijiye|karein|kariye) (?:ye |yeh |yah |ye sab |yeh sab )?(?:message|msg|messages|msgs)",
    "mujhe (?:isse |list se |is list se )?(?:hata do|hatao|hataiye|hata dijiye|nikal do|nikalo)",
    "mera number (?:hata do|hatao|hataiye|hata dijiye|nikal do|delete karo|delete kar do)",
    "pareshan (?:mat|na) (?:karo|karein|kijiye)",
  ]),
];

// messageCore output is folded, so the lookup set must be too.
const STOP_WHOLE_MESSAGE_FOLDED = new Set<string>([...STOP_WHOLE_MESSAGE].map(foldForPattern));

/** True when the message is an opt-out request in any supported language. */
export function matchesStop(text: string): boolean {
  if (!text) return false;
  const core = messageCore(text);
  if (core && STOP_WHOLE_MESSAGE_FOLDED.has(core)) return true;
  const normalized = normalizeForMatch(text);
  return STOP_PHRASES.some((re) => re.test(normalized));
}

// ---------------------------------------------------------------------------
// HUMAN / handoff
// ---------------------------------------------------------------------------

// Strong tier: intent + anchor within a short window, either order within the
// language's natural word order. The anchor must name a human explicitly, so
// a lead who says "I don't want the bot, give me a human" escalates even
// though the message mentions the bot.
const HUMAN_STRONG: readonly RegExp[] = [
  // English — intent … anchor
  new RegExp(
    `${B_START}(?:talk|speak|chat|connect|contact|call|need|want|get|give me|put me|transfer|escalate|pass me|switch me|hand me|reach)${B_END}[\\s\\S]{0,40}?${B_START}(?:(?:to |with )?(?:a |an |the |some |another )?(?:human|real person|actual person|real human|live agent|real agent|actual agent|live person|someone real|somebody real|real people)|(?:to |with )?(?:a|another|some) person)${B_END}`,
    "iu",
  ),
  // Arabic — intent (want / let me talk / connect me) … anchor (human / real person / employee)
  new RegExp(
    `${B_START}(?:اريد|ابغي|ابغى|ابي|بدي|عايز|عاوز|ممكن|خليني|اكلم|كلم|كلمني|اتكلم|احكي|اتواصل|تواصل|وصلني|حولني|حولوني|اتحدث|احدث|تحدث)${B_END}[\\s\\S]{0,40}?${B_START}(?:مع |ب|ل|الي |إلى )?(?:انسان|انسان حقيقي|بشر|بشري|شخص حقيقي|شخص حقيقى|واحد حقيقي|موظف|موظف حقيقي|مندوب|احد منكم|حد منكم|واحد منكم|احد من عندكم|حد من عندكم|شخص من الشركه|شخص من الشركة|سمسار|وكيل عقاري)${B_END}`,
    "iu",
  ),
  // Hindi — Devanagari: anchor + postposition + talk, or talk … anchor
  new RegExp(
    `${B_START}(?:किसी |असली |सच्चे |रियल |रियल )?(?:इंसान|इन्सान|आदमी|व्यक्ति|बंदे|बंदा|एजेंट|स्टाफ|कर्मचारी|आपके टीम|आपकी टीम)${B_END}[\\s\\S]{0,20}?${B_START}(?:से|को|के साथ)${B_END}[\\s\\S]{0,20}?${B_START}(?:बात|बातचीत|कनेक्ट|मिलाओ|मिला दो|मिलाइए|जोड़ो|जोड़ दो)${B_END}`,
    "iu",
  ),
  new RegExp(
    `${B_START}(?:बात|बातचीत)${B_END}[\\s\\S]{0,30}?${B_START}(?:करनी|करना|कराओ|कराइए|करवाओ|करवा दो|करा दो)${B_END}[\\s\\S]{0,40}?${B_START}(?:इंसान|इन्सान|आदमी|व्यक्ति|बंदे|बंदा|एजेंट)${B_END}`,
    "iu",
  ),
  // Hindi — romanised: "kisi insaan se baat", "agent se baat karao", "baat karao kisi aadmi se"
  new RegExp(
    `${B_START}(?:kisi |asli |sachche |real )?(?:insaan|insan|aadmi|admi|vyakti|bande|banda|agent|staff|employee|team member)${B_END}[\\s\\S]{0,20}?${B_START}(?:se|ko|ke saath|ke sath)${B_END}[\\s\\S]{0,20}?${B_START}(?:baat|bat|baatcheet|connect|milao|mila do|milaiye|jodo|jod do)${B_END}`,
    "iu",
  ),
  new RegExp(
    `${B_START}(?:baat|bat|baatcheet)${B_END}[\\s\\S]{0,30}?${B_START}(?:karni|karna|karao|karaiye|karwao|karwa do|kara do|karwado|karado)${B_END}[\\s\\S]{0,40}?${B_START}(?:insaan|insan|aadmi|admi|vyakti|bande|banda|agent|human|person)${B_END}`,
    "iu",
  ),
];

// Fallback tier: a bare, unambiguous anchor anywhere ("human", "real person").
// "agent" alone is NOT here — too many real-estate false positives.
const HUMAN_FALLBACK = words([
  "human",
  "real person",
  "actual person",
  "real human",
  "live agent",
  "real agent",
  "live person",
  "انسان حقيقي",
  "شخص حقيقي",
  "موظف حقيقي",
  "بشر",
  "असली इंसान",
  "असली आदमी",
  "सच्चा इंसान",
  "asli insaan",
  "asli insan",
  "asli aadmi",
  "real insaan",
]);

// Negative gate for the fallback tier only: the message is about the AI
// ("are you a bot?", "this AI is great") rather than a request for a person.
const AI_REFERENCE = words([
  "ai",
  "a\\.? ?i\\.?",
  "bot",
  "chatbot",
  "chat bot",
  "assistant",
  "automated",
  "automation",
  "robot",
  "الذكاء الاصطناعي",
  "ذكاء اصطناعي",
  "روبوت",
  "بوت",
  "مساعد الي",
  "एआई",
  "बॉट",
  "रोबोट",
  "ऑटोमेटेड",
  "सहायक",
]);

// "Are you human?" is a question about the bot, not a handoff request —
// in every language it is the most common false positive of the bare tier.
const ARE_YOU_HUMAN = words([
  "are you (?:a |an )?(?:human|real person|real|bot|robot|ai)",
  "is this (?:a |an )?(?:human|real person|bot|robot|ai)",
  "am i (?:talking|speaking|chatting) (?:to|with) (?:a |an )?(?:human|real person|bot|robot|ai)",
  "هل انت (?:انسان|بشر|روبوت|بوت)",
  "انت انسان",
  "انت بشر",
  "انت روبوت",
  "انت بوت",
  "क्या (?:तुम|आप) (?:इंसान|इन्सान|बॉट|रोबोट) हो",
  "(?:तुम|आप) (?:इंसान|इन्सान|बॉट|रोबोट) हो",
  "(?:tum|aap|tu) (?:insaan|insan|bot|robot) ho",
  "kya (?:tum|aap|tu) (?:insaan|insan|bot|robot) ho",
]);

export type HumanMatch = "strong" | "fallback" | null;

/**
 * Classify a handoff request. "strong" = intent + explicit human anchor
 * (escalate regardless of AI mentions); "fallback" = bare anchor, suppressed
 * when the message is about the AI or asks whether the bot is human.
 */
export function matchHuman(text: string): HumanMatch {
  if (!text) return null;
  const normalized = normalizeForMatch(text);
  if (ARE_YOU_HUMAN.test(normalized)) return null;
  if (HUMAN_STRONG.some((re) => re.test(normalized))) return "strong";
  if (HUMAN_FALLBACK.test(normalized) && !AI_REFERENCE.test(normalized)) return "fallback";
  return null;
}

/** True when the lead is asking for a person in any supported language. */
export function wantsHuman(text: string): boolean {
  return matchHuman(text) !== null;
}
