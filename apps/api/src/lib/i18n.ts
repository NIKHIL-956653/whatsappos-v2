/**
 * Operator-facing i18n (Phase 7).
 *
 * The audit found zero i18n anywhere in the dashboard: every surface
 * hardcoded <html lang="en">, physical-direction CSS, en-GB dates and
 * unlocalized numbers. This module is the seam all of that converts onto:
 *
 *   - OperatorLocale: the operator's UI language (en | ar). This is about
 *     the OPERATOR reading the dashboard, independent of any lead's
 *     language. Resolved per request: ?lang= override (persisted to a
 *     cookie) → cookie → en.
 *   - t(): string catalogue lookup with {var} interpolation and en
 *     fallback, so a missing Arabic string degrades to English, never to a
 *     blank page.
 *   - formatters: dates, numbers and AED in the operator's locale (ar-AE
 *     renders Arabic month names; digits stay Western per UAE business
 *     convention — ar-AE's default numbering system is latn).
 *   - bidiIsolate(): FSI…PDI isolation for embedding opposite-direction
 *     runs — a Latin building name or +971 phone inside an RTL page, or an
 *     Arabic message body inside an LTR page. Without it the Unicode bidi
 *     algorithm visually reorders punctuation and number groups (§7c of
 *     the audit).
 *
 * Pure functions throughout; route handlers use resolveLocaleFromRequest.
 */

export type OperatorLocale = "en" | "ar";

export const OPERATOR_LOCALE_COOKIE = "wos_locale";

export function isOperatorLocale(v: unknown): v is OperatorLocale {
  return v === "en" || v === "ar";
}

/** Query override wins (and the route persists it to the cookie); then cookie; then en. */
export function resolveLocale(
  query: string | undefined,
  cookie: string | undefined,
): { locale: OperatorLocale; persist: boolean } {
  if (isOperatorLocale(query)) return { locale: query, persist: query !== cookie };
  if (isOperatorLocale(cookie)) return { locale: cookie, persist: false };
  return { locale: "en", persist: false };
}

export function dirFor(locale: OperatorLocale): "ltr" | "rtl" {
  return locale === "ar" ? "rtl" : "ltr";
}

/** First Strong Isolate … Pop Directional Isolate — safe to nest, unlike LRM/RLM. */
export function bidiIsolate(text: string): string {
  return `⁨${text}⁩`;
}

// ---------------------------------------------------------------------------
// String catalogue. One flat key space, grown page by page as surfaces
// convert. Keys are dot-namespaced by page; `common.*` is shared chrome.
// ---------------------------------------------------------------------------

type Catalogue = Record<string, { en: string; ar: string }>;

export const MESSAGES: Catalogue = {
  "common.brand": { en: "Thretrix", ar: "Thretrix" },
  "common.language": { en: "Language", ar: "اللغة" },
  "common.english": { en: "English", ar: "English" },
  "common.arabic": { en: "العربية", ar: "العربية" },
  "common.signOut": { en: "Sign out", ar: "تسجيل الخروج" },

  "login.title": { en: "Sign in — Thretrix", ar: "تسجيل الدخول — Thretrix" },
  "login.heading": { en: "Sign in", ar: "تسجيل الدخول" },
  "login.email": { en: "Email", ar: "البريد الإلكتروني" },
  "login.password": { en: "Password", ar: "كلمة المرور" },
  "login.submit": { en: "Sign in", ar: "تسجيل الدخول" },
  "login.footer": { en: "Thretrix · whatsappOS V2", ar: "Thretrix · whatsappOS V2" },
  "login.errEmailPasswordRequired": {
    en: "Email and password required",
    ar: "البريد الإلكتروني وكلمة المرور مطلوبان",
  },
  "login.errWrongCredentials": {
    en: "Wrong email or password.",
    ar: "البريد الإلكتروني أو كلمة المرور غير صحيح.",
  },
  "login.errSignInFailed": {
    en: "Sign-in failed. Try again in a moment.",
    ar: "تعذّر تسجيل الدخول. حاول مرة أخرى بعد قليل.",
  },
  "login.errNoMembership": {
    en: "Your account isn't a member of any brokerage. Ask your admin for an invite.",
    ar: "حسابك ليس عضواً في أي وساطة عقارية. اطلب دعوة من المسؤول.",
  },
};

/** Catalogue lookup with {var} interpolation; en fallback; key echo as last resort. */
export function t(
  locale: OperatorLocale,
  key: string,
  vars?: Record<string, string | number>,
): string {
  const entry = MESSAGES[key];
  let text = entry ? (entry[locale] ?? entry.en) : key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

// ---------------------------------------------------------------------------
// Locale-aware formatting. Digits stay Western in both locales (UAE business
// convention; ar-AE's default numbering is latn anyway) — what changes is
// month names, order, and the currency word.
// ---------------------------------------------------------------------------

const INTL_LOCALE: Record<OperatorLocale, string> = { en: "en-GB", ar: "ar-AE" };

export function formatNumber(n: number, locale: OperatorLocale): string {
  return n.toLocaleString(INTL_LOCALE[locale]);
}

/** "AED 2,700,000" / "2,700,000 درهم" — currency placement follows the locale. */
export function formatAed(n: number, locale: OperatorLocale): string {
  const num = formatNumber(n, locale);
  return locale === "ar" ? `${num} درهم` : `AED ${num}`;
}

export function formatDate(d: Date, locale: OperatorLocale, timeZone = "Asia/Dubai"): string {
  return d.toLocaleDateString(INTL_LOCALE[locale], {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export function formatDateTime(d: Date, locale: OperatorLocale, timeZone = "Asia/Dubai"): string {
  return d.toLocaleString(INTL_LOCALE[locale], {
    timeZone,
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}
