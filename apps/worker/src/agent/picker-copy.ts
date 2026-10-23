/**
 * Lead-facing picker copy in all three languages (backlog item, found on the
 * 2026-10-22 status page): pickers existed only as English Twilio templates,
 * so an Arabic lead got a flawless Arabic answer followed by English
 * buttons. This module is the single source of truth — tool handlers read
 * the lead's language from AgentContext, and tools/setup-twilio-content.ts
 * creates the per-language Twilio Content templates from the same objects,
 * so the template text and the stored bodySnapshot can never drift.
 *
 * Invariants (enforced by test/picker-copy.test.ts):
 *   - action IDS are identical across languages, in the same order — the
 *     selection_id the lead's tap produces must not depend on language
 *   - quick-reply button titles ≤ 20 chars, list-item titles ≤ 24,
 *     descriptions ≤ 72 (WhatsApp hard limits; Twilio rejects longer)
 *
 * Arabic is Gulf-register MSA and Hindi is everyday Hinglish-adjacent
 * Devanagari; both are flagged for the Phase 6 native-speaker review like
 * the rest of the lead-facing copy.
 */

export type PickerLanguage = "en" | "ar" | "hi";

/** Narrow any detected-language string to a copy language, defaulting to en. */
export function pickerLanguage(language: string | null | undefined): PickerLanguage {
  return language === "ar" || language === "hi" ? language : "en";
}

export interface PickerAction {
  id: string;
  title: string;
  description?: string;
}

export interface StaticPickerCopy {
  body: string;
  actions: PickerAction[];
}

export interface TemplatedPickerCopy {
  /** Body with the display name substituted ({{1}} in the Twilio template). */
  body: (display: string) => string;
  /** The template body as Twilio stores it, with the literal {{1}}. */
  templateBody: string;
  actions: PickerAction[];
}

type PerLanguage<T> = Record<PickerLanguage, T>;

/** Static pickers: fixed body, fixed buttons. Keyed by tool name. */
export const STATIC_PICKER_COPY: Record<
  | "ask_transaction_type"
  | "ask_intent"
  | "ask_bedrooms"
  | "ask_financing"
  | "ask_budget_range"
  | "ask_timeline",
  PerLanguage<StaticPickerCopy>
> = {
  ask_transaction_type: {
    en: {
      body: "Perfect. Let's narrow it down. What are you looking for?",
      actions: [
        { id: "buy_ready", title: "Buy a ready property" },
        { id: "rent", title: "Rent a place" },
        { id: "off_plan", title: "Off-plan project" },
      ],
    },
    ar: {
      body: "تمام، خلّينا نحدد أكثر. عن ماذا تبحث؟",
      actions: [
        { id: "buy_ready", title: "شراء عقار جاهز" },
        { id: "rent", title: "استئجار" },
        { id: "off_plan", title: "مشروع على الخارطة" },
      ],
    },
    hi: {
      body: "बढ़िया, थोड़ा और समझते हैं। आप क्या ढूंढ रहे हैं?",
      actions: [
        { id: "buy_ready", title: "प्रॉपर्टी खरीदना" },
        { id: "rent", title: "किराए पर लेना" },
        { id: "off_plan", title: "ऑफ-प्लान प्रोजेक्ट" },
      ],
    },
  },
  ask_intent: {
    en: {
      body: "And are you buying to live in, invest, or flip?",
      actions: [
        { id: "live_in", title: "Live in it" },
        { id: "invest", title: "Investment / yield" },
        { id: "flip", title: "Flip / short hold" },
      ],
    },
    ar: {
      body: "وهل الشراء للسكن، للاستثمار، أم للبيع السريع؟",
      actions: [
        { id: "live_in", title: "للسكن" },
        { id: "invest", title: "استثمار / عائد" },
        { id: "flip", title: "بيع سريع" },
      ],
    },
    hi: {
      body: "और यह खरीद रहने के लिए है, निवेश, या जल्दी बेचने के लिए?",
      actions: [
        { id: "live_in", title: "रहने के लिए" },
        { id: "invest", title: "निवेश / यील्ड" },
        { id: "flip", title: "जल्दी बेचना" },
      ],
    },
  },
  ask_bedrooms: {
    en: {
      body: "How many bedrooms are you looking for?",
      actions: [
        { id: "studio", title: "Studio", description: "0 bedrooms" },
        { id: "1br", title: "1 bedroom" },
        { id: "2br", title: "2 bedrooms" },
        { id: "3br", title: "3 bedrooms" },
        { id: "4br", title: "4 bedrooms" },
        { id: "5br_plus", title: "5+ bedrooms" },
        {
          id: "flexible_bedrooms",
          title: "Flexible / Multiple",
          description: "I'd consider a range",
        },
      ],
    },
    ar: {
      body: "كم عدد غرف النوم التي تبحث عنها؟",
      actions: [
        { id: "studio", title: "ستوديو", description: "بدون غرف نوم" },
        { id: "1br", title: "غرفة نوم واحدة" },
        { id: "2br", title: "غرفتا نوم" },
        { id: "3br", title: "3 غرف نوم" },
        { id: "4br", title: "4 غرف نوم" },
        { id: "5br_plus", title: "5+ غرف نوم" },
        { id: "flexible_bedrooms", title: "مرن / عدة خيارات", description: "أقبل بأكثر من خيار" },
      ],
    },
    hi: {
      body: "आपको कितने बेडरूम चाहिए?",
      actions: [
        { id: "studio", title: "स्टूडियो", description: "0 बेडरूम" },
        { id: "1br", title: "1 बेडरूम" },
        { id: "2br", title: "2 बेडरूम" },
        { id: "3br", title: "3 बेडरूम" },
        { id: "4br", title: "4 बेडरूम" },
        { id: "5br_plus", title: "5+ बेडरूम" },
        { id: "flexible_bedrooms", title: "फ्लेक्सिबल", description: "कई विकल्प चलेंगे" },
      ],
    },
  },
  ask_financing: {
    en: {
      body: "How are you financing?",
      actions: [
        { id: "cash", title: "Cash" },
        { id: "mortgage", title: "Mortgage" },
        { id: "both", title: "Both / Unsure" },
      ],
    },
    ar: {
      body: "كيف ستمول الشراء؟",
      actions: [
        { id: "cash", title: "كاش" },
        { id: "mortgage", title: "تمويل عقاري" },
        { id: "both", title: "الاثنان / غير متأكد" },
      ],
    },
    hi: {
      body: "भुगतान कैसे करेंगे?",
      actions: [
        { id: "cash", title: "कैश" },
        { id: "mortgage", title: "मॉर्गेज (लोन)" },
        { id: "both", title: "दोनों / पक्का नहीं" },
      ],
    },
  },
  ask_budget_range: {
    en: {
      body: "What's your budget range?",
      actions: [
        { id: "under_1m", title: "Under AED 1M" },
        { id: "1_2m", title: "AED 1M-2M" },
        { id: "2_3m", title: "AED 2M-3M" },
        { id: "3_5m", title: "AED 3M-5M" },
        { id: "5_10m", title: "AED 5M-10M" },
        { id: "10m_plus", title: "AED 10M+" },
      ],
    },
    ar: {
      body: "ما هو نطاق ميزانيتك؟",
      actions: [
        { id: "under_1m", title: "أقل من مليون درهم" },
        { id: "1_2m", title: "1-2 مليون درهم" },
        { id: "2_3m", title: "2-3 مليون درهم" },
        { id: "3_5m", title: "3-5 مليون درهم" },
        { id: "5_10m", title: "5-10 مليون درهم" },
        { id: "10m_plus", title: "أكثر من 10 مليون" },
      ],
    },
    hi: {
      body: "आपका बजट कितना है?",
      actions: [
        { id: "under_1m", title: "AED 1M से कम" },
        { id: "1_2m", title: "AED 1M-2M" },
        { id: "2_3m", title: "AED 2M-3M" },
        { id: "3_5m", title: "AED 3M-5M" },
        { id: "5_10m", title: "AED 5M-10M" },
        { id: "10m_plus", title: "AED 10M+" },
      ],
    },
  },
  ask_timeline: {
    en: {
      body: "When are you looking to move?",
      actions: [
        { id: "within_month", title: "Within a month" },
        { id: "one_to_three", title: "1-3 months" },
        { id: "just_looking", title: "Just exploring" },
      ],
    },
    ar: {
      body: "متى تخطط للانتقال؟",
      actions: [
        { id: "within_month", title: "خلال شهر" },
        { id: "one_to_three", title: "1-3 أشهر" },
        { id: "just_looking", title: "أستكشف فقط" },
      ],
    },
    hi: {
      body: "कब तक शिफ्ट होना चाहते हैं?",
      actions: [
        { id: "within_month", title: "एक महीने में" },
        { id: "one_to_three", title: "1-3 महीने" },
        { id: "just_looking", title: "अभी देख रहा हूँ" },
      ],
    },
  },
};

/** Templated pickers: the body carries the listing/project name ({{1}}). */
export const TEMPLATED_PICKER_COPY: Record<
  "confirm_viewing" | "ask_eoi_interest",
  PerLanguage<TemplatedPickerCopy>
> = {
  confirm_viewing: {
    en: {
      body: (d) => `Want me to set up a viewing for *${d}*?`,
      templateBody: "Want me to set up a viewing for *{{1}}*?",
      actions: [
        { id: "yes_viewing", title: "Yes, book it" },
        { id: "more_listings", title: "Show me others" },
        { id: "talk_human", title: "Talk to an agent" },
      ],
    },
    ar: {
      body: (d) => `هل أرتب لك موعد معاينة لـ *${d}*؟`,
      templateBody: "هل أرتب لك موعد معاينة لـ *{{1}}*؟",
      actions: [
        { id: "yes_viewing", title: "نعم، احجز" },
        { id: "more_listings", title: "أرني خيارات أخرى" },
        { id: "talk_human", title: "التحدث مع موظف" },
      ],
    },
    hi: {
      body: (d) => `क्या *${d}* की विज़िट बुक कर दूँ?`,
      templateBody: "क्या *{{1}}* की विज़िट बुक कर दूँ?",
      actions: [
        { id: "yes_viewing", title: "हाँ, बुक करें" },
        { id: "more_listings", title: "और दिखाएँ" },
        { id: "talk_human", title: "एजेंट से बात करें" },
      ],
    },
  },
  ask_eoi_interest: {
    en: {
      body: (d) =>
        `Want to register your interest in *${d}* with the developer? It locks the unit to you when this launches.`,
      templateBody:
        "Want to register your interest in *{{1}}* with the developer? It locks the unit to you when this launches.",
      actions: [
        { id: "eoi_yes", title: "Yes, register" },
        { id: "eoi_more", title: "Tell me more" },
        { id: "eoi_no", title: "Not right now" },
      ],
    },
    ar: {
      body: (d) =>
        `هل تريد تسجيل اهتمامك بمشروع *${d}* لدى المطور؟ هذا يحجز لك الوحدة عند الإطلاق.`,
      templateBody:
        "هل تريد تسجيل اهتمامك بمشروع *{{1}}* لدى المطور؟ هذا يحجز لك الوحدة عند الإطلاق.",
      actions: [
        { id: "eoi_yes", title: "نعم، سجلني" },
        { id: "eoi_more", title: "أخبرني أكثر" },
        { id: "eoi_no", title: "ليس الآن" },
      ],
    },
    hi: {
      body: (d) => `क्या *${d}* में अपनी रुचि डेवलपर के पास दर्ज करें? लॉन्च पर यूनिट आपके लिए लॉक हो जाएगी।`,
      templateBody: "क्या *{{1}}* में अपनी रुचि डेवलपर के पास दर्ज करें? लॉन्च पर यूनिट आपके लिए लॉक हो जाएगी।",
      actions: [
        { id: "eoi_yes", title: "हाँ, दर्ज करें" },
        { id: "eoi_more", title: "और बताएँ" },
        { id: "eoi_no", title: "अभी नहीं" },
      ],
    },
  },
};

/** Date/time slot pickers: fixed body text; items are per-turn variables. */
export const SLOT_PICKER_COPY: Record<
  "ask_viewing_date" | "ask_viewing_time",
  PerLanguage<{ body: string }>
> = {
  ask_viewing_date: {
    en: { body: "Which date works for the viewing?" },
    ar: { body: "أي تاريخ يناسبك للمعاينة؟" },
    hi: { body: "विज़िट के लिए कौन सी तारीख़ ठीक रहेगी?" },
  },
  ask_viewing_time: {
    en: { body: "Which time works on {{date_label}}?" },
    ar: { body: "أي وقت يناسبك يوم {{date_label}}؟" },
    hi: { body: "{{date_label}} को कौन सा समय ठीक रहेगा?" },
  },
};

/** BCP-47 locale for date/time labels inside the slot pickers. */
export const PICKER_DATE_LOCALE: PerLanguage<string> = {
  en: "en-GB",
  ar: "ar-AE",
  hi: "hi-IN",
};

/** "3 slots" / "موعد واحد" / "1 स्लॉट" — list-item description for a date. */
export function slotCountLabel(lang: PickerLanguage, n: number): string {
  if (lang === "ar") return n === 1 ? "موعد واحد" : n === 2 ? "موعدان" : `${n} مواعيد`;
  if (lang === "hi") return `${n} स्लॉट`;
  return `${n} slot${n === 1 ? "" : "s"}`;
}

/** "60 min" — list-item description for a time slot. */
export function slotDurationLabel(lang: PickerLanguage, minutes: number): string {
  if (lang === "ar") return `${minutes} دقيقة`;
  if (lang === "hi") return `${minutes} मिनट`;
  return `${minutes} min`;
}

/** "Available: a, b, c" prefix used in the stored bodySnapshot for slot pickers. */
export function availableLabel(lang: PickerLanguage): string {
  if (lang === "ar") return "المتاح";
  if (lang === "hi") return "उपलब्ध";
  return "Available";
}
