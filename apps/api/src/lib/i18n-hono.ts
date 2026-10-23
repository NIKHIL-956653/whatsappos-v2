import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, MiddlewareHandler } from "hono";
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

/**
 * Request-scoped locale for the dashboard's ~55 render functions.
 *
 * dashboard.ts is 4,600 lines of template functions, 13 of which render
 * through its shared opPageShell; threading a locale parameter through every
 * signature and call site would be churn with no information in it. Instead
 * this middleware resolves the locale once per request and keeps it in an
 * AsyncLocalStorage; any render helper reads it with currentLocale(). Code
 * that is NOT under the middleware (tests calling a render function
 * directly, background jobs) gets "en".
 */
const localeStorage = new AsyncLocalStorage<OperatorLocale>();

export function currentLocale(): OperatorLocale {
  return localeStorage.getStore() ?? "en";
}

export const operatorLocaleMiddleware: MiddlewareHandler = async (c, next) => {
  const locale = localeFromContext(c);
  await localeStorage.run(locale, next);
};
