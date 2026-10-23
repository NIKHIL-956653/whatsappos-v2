import { describe, expect, it } from "vitest";
import {
  MESSAGES,
  bidiIsolate,
  dirFor,
  formatAed,
  formatDate,
  formatNumber,
  resolveLocale,
  t,
} from "../src/lib/i18n";

describe("resolveLocale", () => {
  it("query override wins and asks to persist when it differs from the cookie", () => {
    expect(resolveLocale("ar", undefined)).toEqual({ locale: "ar", persist: true });
    expect(resolveLocale("ar", "ar")).toEqual({ locale: "ar", persist: false });
    expect(resolveLocale("en", "ar")).toEqual({ locale: "en", persist: true });
  });

  it("falls back cookie → en, ignoring junk values", () => {
    expect(resolveLocale(undefined, "ar")).toEqual({ locale: "ar", persist: false });
    expect(resolveLocale(undefined, undefined)).toEqual({ locale: "en", persist: false });
    expect(resolveLocale("fr", "klingon")).toEqual({ locale: "en", persist: false });
  });
});

describe("catalogue + t()", () => {
  it("every entry carries non-empty en and ar strings", () => {
    for (const [key, entry] of Object.entries(MESSAGES)) {
      expect(entry.en.trim().length, `${key}.en`).toBeGreaterThan(0);
      expect(entry.ar.trim().length, `${key}.ar`).toBeGreaterThan(0);
    }
  });

  it("looks up per locale, interpolates vars, echoes unknown keys", () => {
    expect(t("en", "login.heading")).toBe("Sign in");
    expect(t("ar", "login.heading")).toBe("تسجيل الدخول");
    expect(t("en", "no.such.key")).toBe("no.such.key");
  });
});

describe("direction + bidi", () => {
  it("dirFor maps ar to rtl", () => {
    expect(dirFor("en")).toBe("ltr");
    expect(dirFor("ar")).toBe("rtl");
  });

  it("bidiIsolate wraps in FSI…PDI", () => {
    expect(bidiIsolate("Marina Gate 2")).toBe("⁨Marina Gate 2⁩");
  });
});

describe("formatters", () => {
  it("AED placement follows the locale, digits stay Western", () => {
    expect(formatAed(2_700_000, "en")).toBe("AED 2,700,000");
    const ar = formatAed(2_700_000, "ar");
    expect(ar).toContain("درهم");
    expect(ar).toContain("2");
    expect(ar.endsWith("درهم")).toBe(true);
  });

  it("formats numbers and dates per locale deterministically", () => {
    expect(formatNumber(1410, "en")).toBe("1,410");
    const d = new Date("2026-10-20T06:00:00.000Z"); // 10:00 Asia/Dubai, a Tuesday
    expect(formatDate(d, "en")).toContain("Tue");
    expect(formatDate(d, "en")).toContain("2026");
    const arDate = formatDate(d, "ar");
    expect(arDate).toContain("أكتوبر");
  });
});
