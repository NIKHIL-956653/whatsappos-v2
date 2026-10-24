import { describe, expect, it } from "vitest";
import {
  foldForPattern,
  matchHuman,
  matchesStop,
  messageCore,
  normalizeForMatch,
} from "../src/agent/keywords";

/**
 * Every keyword in every language is asserted here (Phase 1, F1). The pilot's
 * regex returned false for every Arabic and Hindi row below.
 */

const STOP_YES: Array<[string, string]> = [
  // English — whole message
  ["en", "STOP"],
  ["en", "stop."],
  ["en", "Stop!!"],
  ["en", "please stop"],
  ["en", "Stop please 🙏"],
  ["en", "unsubscribe"],
  ["en", "Opt out"],
  ["en", "CANCEL"],
  ["en", "end"],
  ["en", "quit"],
  ["en", "remove me"],
  ["en", "no more messages"],
  ["en", "Stop messaging"], // welcome-menu button title, in case it arrives as plain text
  // English — phrases
  ["en", "Please stop messaging me, I already bought a place"],
  ["en", "stop sending me these messages"],
  ["en", "Don't text me again"],
  ["en", "do not contact me"],
  ["en", "I want to unsubscribe from this"],
  ["en", "remove my number from your list"],
  ["en", "take me off this list"],
  ["en", "leave me alone"],
  // Arabic — whole message (with and without diacritics / punctuation)
  ["ar", "توقف"],
  ["ar", "تَوَقَّف"],
  ["ar", "توقف."],
  ["ar", "إلغاء"],
  ["ar", "الغاء الاشتراك"],
  ["ar", "إيقاف"],
  ["ar", "لا تراسلني"],
  ["ar", "ما تراسلني"],
  ["ar", "احذفني"],
  ["ar", "شيلني"],
  ["ar", "من فضلك توقف"],
  // Arabic — phrases
  ["ar", "توقف عن ارسال الرسائل"],
  ["ar", "توقف عن إرسال الرسائل لي من فضلك"],
  ["ar", "لا ترسل لي رسائل"],
  ["ar", "لا ترسلي لي شي"],
  ["ar", "ما تراسلني مرة ثانية"],
  ["ar", "ما ابغى رسائل"],
  ["ar", "ما أبي تواصل"],
  ["ar", "مش عايز رسائل"],
  ["ar", "بطل ترسل الرسائل دي"],
  ["ar", "احذفوني من القائمة"],
  ["ar", "شيلوا رقمي عندكم"],
  ["ar", "خلاص لا ترسل"],
  ["ar", "وقف الرسائل"],
  ["ar", "ألغي الاشتراك"],
  // Plural/feminine imperatives of توقف — the polite register a lead uses
  // with a business. The behavior-coverage eval caught the first one going
  // to the brain, which promised to stop while opted_out stayed false.
  ["ar", "في الحقيقة توقفوا عن مراسلتي، قررت عدم الشراء"],
  ["ar", "توقفوا عن الرسائل"],
  ["ar", "توقفو عن الارسال"],
  ["ar", "توقفي عن مراسلتي"],
  ["ar", "توقف عن مراسلتي"],
  // Hindi — Devanagari
  ["hi", "बंद"],
  ["hi", "बंद करो"],
  ["hi", "बंद कर दो"],
  ["hi", "रोको"],
  ["hi", "मत भेजो"],
  ["hi", "मुझे हटा दो"],
  ["hi", "मुझे मैसेज मत भेजो"],
  ["hi", "मैसेज भेजना बंद करो"],
  ["hi", "संदेश मत भेजें"],
  ["hi", "मुझे इस लिस्ट से हटा दो"],
  ["hi", "मेरा नंबर हटा दो"],
  ["hi", "कृपया मैसेज बंद करें"],
  ["hi", "परेशान मत करो"],
  // Hindi — romanised
  ["hi", "band karo"],
  ["hi", "Band kar do"],
  ["hi", "roko"],
  ["hi", "mat bhejo"],
  ["hi", "mujhe message mat bhejo"],
  ["hi", "msg mat karo mujhe"],
  ["hi", "message bhejna band karo"],
  ["hi", "mujhe list se hata do"],
  ["hi", "mera number hata do"],
  ["hi", "bas band karo ab"],
  ["hi", "pareshan mat karo"],
];

const STOP_NO: Array<[string, string]> = [
  // The pilot's bare-word rule opted these leads out. They are not opt-outs.
  ["en", "Can I stop by the office tomorrow?"],
  ["en", "cancel the viewing please, I'll rebook next week"],
  ["en", "I want to cancel my Saturday viewing"],
  ["en", "Where should I stop to find parking?"],
  ["en", "non-stop noise from the construction, is that normal?"],
  ["en", "ok"],
  ["en", "yes"],
  ["en", "2 bedrooms in Marina, budget 2M"],
  ["en", "ending the lease in March, need something by then"],
  ["en", "what's the end date of the payment plan?"],
  ["ar", "ابغى شقة غرفتين في المارينا"],
  ["ar", "ممكن نلغي المعاينة ونأجلها"],
  ["ar", "بند الدفع الثاني متى؟"],
  ["ar", "توقفت عن البحث في الجميرا، أبغى المارينا"],
  ["ar", "كم سعر الشقة؟"],
  ["ar", "هل يمكنني التوقف عند المكتب غداً؟"],
  ["ar", "متى تتوقف العروض؟"],
  ["hi", "मुझे मरीना में 2 बेडरूम चाहिए"],
  ["hi", "बंदरगाह के पास कुछ है?"],
  ["hi", "रुको, मैं बजट चेक करता हूँ"],
  ["hi", "mujhe marina me 2bhk chahiye"],
  ["hi", "viewing cancel kar do saturday ki, next week rakhte hain"],
  ["hi", "band baaja wale area me nahi chahiye"],
];

const HUMAN_YES: Array<[string, string, "strong" | "fallback"]> = [
  ["en", "I want to talk to a human", "strong"],
  ["en", "Can I speak to a real person please", "strong"],
  ["en", "connect me with a live agent", "strong"],
  ["en", "I don't want the bot, give me a human", "strong"],
  ["en", "this AI is useless, I need to talk to a real agent", "strong"],
  ["en", "transfer me to a person", "strong"],
  ["en", "human", "fallback"],
  ["en", "Real person please", "fallback"],
  ["ar", "أريد التحدث مع إنسان", "strong"],
  ["ar", "ابغى اكلم شخص حقيقي", "strong"],
  ["ar", "ممكن أكلم موظف؟", "strong"],
  ["ar", "بدي احكي مع بشر مش روبوت", "strong"],
  ["ar", "حولني لموظف حقيقي", "strong"],
  ["ar", "عايز اتكلم مع حد منكم", "strong"],
  ["ar", "إنسان حقيقي", "fallback"],
  ["ar", "شخص حقيقي لو سمحت", "fallback"],
  ["hi", "मुझे किसी इंसान से बात करनी है", "strong"],
  ["hi", "असली आदमी से बात कराओ", "strong"],
  ["hi", "एजेंट से बात करवाओ", "strong"],
  ["hi", "बात कराओ किसी इंसान से", "strong"],
  ["hi", "असली इंसान", "fallback"],
  ["hi", "mujhe kisi insaan se baat karni hai", "strong"],
  ["hi", "agent se baat karao", "strong"],
  ["hi", "kisi aadmi ko connect karo", "strong"],
  ["hi", "baat karao kisi insaan se, bot nahi", "strong"],
  ["hi", "asli insaan chahiye", "fallback"],
];

const HUMAN_NO: Array<[string, string]> = [
  ["en", "I'm a real estate agent myself, just comparing"],
  ["en", "are you a human?"],
  ["en", "is this a bot or a real person?"],
  ["en", "am I talking to an AI?"],
  ["en", "the AI agent is fine, continue"],
  ["en", "what's the agent's commission?"],
  ["en", "I'll call the person who owns it tomorrow"],
  ["en", "2 bedrooms, Marina, 2M, ready to buy"],
  ["ar", "هل أنت إنسان؟"],
  ["ar", "انت روبوت؟"],
  ["ar", "كم عمولة الوكيل؟"],
  ["ar", "الموظفين عندكم كم؟"],
  ["hi", "क्या तुम इंसान हो?"],
  ["hi", "एजेंट का कमीशन कितना है?"],
  ["hi", "tum insaan ho ya bot?"],
  ["hi", "agent ka commission kitna hai"],
];

describe("normalizeForMatch / messageCore", () => {
  it("folds Arabic diacritics and alef forms, NFKC, case", () => {
    expect(normalizeForMatch("تَوَقَّف")).toBe("توقف");
    expect(normalizeForMatch("إلغاء")).toBe("الغاء");
    expect(normalizeForMatch("STOP  Now")).toBe("stop now");
  });
  it("strips punctuation, emoji, digits and politeness for the whole-message tier", () => {
    expect(messageCore("Stop!! 🙏")).toBe("stop");
    expect(messageCore("please STOP.")).toBe("stop");
    expect(messageCore("من فضلك توقف")).toBe("توقف");
    expect(messageCore("कृपया बंद करो")).toBe("बंद करो");
    expect(messageCore("bas band karo ab")).toBe("band karo");
  });
});

describe("foldForPattern", () => {
  it("applies exactly the character folds normalizeForMatch applies", () => {
    expect(foldForPattern("الرسائل")).toBe("الرسايل");
    expect(foldForPattern("ابغى")).toBe("ابغي");
    expect(foldForPattern("القائمة")).toBe("القايمة");
    expect(foldForPattern("مسؤول")).toBe("مسوول");
    expect(foldForPattern("أإآٱ")).toBe("اااا");
  });
  it("never trims, lowercases or collapses whitespace — pattern sources carry significant spaces", () => {
    expect(foldForPattern(" لى| ليا")).toBe(" لي| ليا");
    expect(foldForPattern("Stop  NOW ")).toBe("Stop  NOW ");
  });
  it("a pattern written in natural orthography matches folded input end-to-end", () => {
    // الرسائل in the pattern, الرسايل in normalised text — dead before the fold.
    expect(matchesStop("توقفوا عن الرسائل")).toBe(true);
  });
});

describe("matchesStop", () => {
  it.each(STOP_YES)("[%s] opts out: %s", (_lang, text) => {
    expect(matchesStop(text)).toBe(true);
  });
  it.each(STOP_NO)("[%s] does NOT opt out: %s", (_lang, text) => {
    expect(matchesStop(text)).toBe(false);
  });
  it("empty input is not a stop", () => {
    expect(matchesStop("")).toBe(false);
    expect(matchesStop("   ")).toBe(false);
  });
});

describe("matchHuman", () => {
  it.each(HUMAN_YES)("[%s] handoff: %s → %s", (_lang, text, tier) => {
    expect(matchHuman(text)).toBe(tier);
  });
  it.each(HUMAN_NO)("[%s] no handoff: %s", (_lang, text) => {
    expect(matchHuman(text)).toBeNull();
  });
});
