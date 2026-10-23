import { html, raw } from "hono/html";
import { type OperatorLocale, dirFor, t } from "./i18n";

/**
 * Shared page shell + design tokens (Phase 7).
 *
 * The audit's forced refactor: dashboard.ts carries ~55 render functions
 * with inline physical-direction CSS, so RTL could not be added as a
 * stylesheet. This module is the layout seam — every converted page renders
 * through pageShell, which:
 *
 *   - sets <html lang> and dir from the operator locale (the one line the
 *     whole RTL story hangs on)
 *   - ships the token sheet once: colors, radii, shadows, and base rules
 *     written in LOGICAL properties (margin-inline-start, inset-inline-end,
 *     text-align: start) so the same CSS lays out correctly in both
 *     directions with no per-direction overrides
 *   - leaves page-specific CSS to the caller (extraCss), with the rule that
 *     converted pages use logical properties only — enforced by
 *     test/rtl-logical-css.test.ts, which greps converted files for
 *     physical direction properties
 *
 * Unconverted pages keep rendering their own full documents; conversion is
 * page by page onto this shell.
 */

export const TOKENS_CSS = `
  :root {
    --brand: #0B4A3A;
    --brand-hover: #0e5c48;
    --bg: #f7f5f0;
    --surface: #ffffff;
    --ink: #1f2a26;
    --ink-soft: #3a4842;
    --ink-faint: #6a7570;
    --line: #d4d0c4;
    --field-bg: #fafaf7;
    --danger-bg: #fdecec;
    --danger-ink: #8a1d1d;
    --danger-line: #f0c2c2;
    --radius: 8px;
    --radius-lg: 14px;
    --shadow: 0 6px 24px rgba(11, 74, 58, 0.08);
  }
  *, *::before, *::after { box-sizing: border-box; }
  html { height: 100%; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans Arabic", sans-serif;
    background: var(--bg);
    color: var(--ink);
    text-align: start;
  }
  button, input, select, textarea { font-family: inherit; }
`;

export interface PageShellProps {
  locale: OperatorLocale;
  /** Already-localized <title> text. */
  title: string;
  /** Page-specific CSS — logical properties only in converted pages. */
  extraCss?: string;
  /** Rendered body content (hono/html value or raw string). */
  body: unknown;
}

export function pageShell({ locale, title, extraCss, body }: PageShellProps) {
  return html`<!doctype html>
<html lang="${locale}" dir="${dirFor(locale)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>${raw(TOKENS_CSS)}${raw(extraCss ?? "")}</style>
</head>
<body>
${body}
</body>
</html>`;
}

/**
 * EN/العربية switcher, linking back to the same path with ?lang=. Small and
 * footer-ish by default; pages place it where their chrome wants it.
 */
export function localeSwitcherHtml(locale: OperatorLocale, path: string) {
  const sep = path.includes("?") ? "&" : "?";
  const link = (target: OperatorLocale, label: string) =>
    locale === target
      ? html`<strong>${label}</strong>`
      : html`<a href="${`${path}${sep}lang=${target}`}">${label}</a>`;
  return html`<nav class="locale-switch" aria-label="${t(locale, "common.language")}">
    ${link("en", t(locale, "common.english"))} · ${link("ar", t(locale, "common.arabic"))}
  </nav>`;
}
