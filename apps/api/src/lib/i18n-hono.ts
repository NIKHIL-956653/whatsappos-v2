import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { OPERATOR_LOCALE_COOKIE, type OperatorLocale, resolveLocale } from "./i18n";

/**
 * Per-request operator locale for Hono routes: ?lang= override (persisted
 * to a year-long cookie so the choice sticks across pages), else cookie,
 * else en. The Phase 7 "operator-level locale flag" is exactly this cookie.
 */
export function localeFromContext(c: Context): OperatorLocale {
  const { locale, persist } = resolveLocale(
    c.req.query("lang"),
    getCookie(c, OPERATOR_LOCALE_COOKIE),
  );
  if (persist) {
    setCookie(c, OPERATOR_LOCALE_COOKIE, locale, {
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
      sameSite: "Lax",
      secure: c.req.url.startsWith("https://"),
    });
  }
  return locale;
}
