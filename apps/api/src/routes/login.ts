/**
 * Phase 1 auth surfaces:
 *   GET  /login                — server-rendered email+password form
 *   POST /login                — Supabase password grant; sets HttpOnly cookie; redirects to /dashboard/<slug>
 *   POST /logout               — clears the cookie; redirects to /login
 *
 * On successful sign-in we look up the user's brokerage membership and
 * redirect to their dashboard. If the user has no membership row, sign them
 * out with an explanatory error — being authenticated isn't enough to enter
 * the dashboard; they need to be a member of a brokerage.
 */

import type { Database } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { type Context, Hono } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { html } from "hono/html";
import {
  AuthError,
  SESSION_COOKIE_NAME,
  getCurrentUser,
  loadBrokerageMembership,
  signInWithPassword,
} from "../lib/auth";
import { homePathForRole } from "../lib/auth-middleware";
import { MESSAGES, type OperatorLocale, t } from "../lib/i18n";
import { localeFromContext } from "../lib/i18n-hono";
import { localeSwitcherHtml, pageShell } from "../lib/layout";

export interface LoginRouteDeps {
  db: Database;
  log: Logger;
}

export function createLoginRoute(deps: LoginRouteDeps): Hono {
  const route = new Hono();

  // Root + bare /dashboard: redirect to the user's dashboard if logged in,
  // or to /login if not. Avoids the bare 404 when someone hits the host.
  const rootHandler = async (c: Context) => {
    const user = await getCurrentUser(c, deps.db);
    if (!user) return c.redirect("/login", 303);
    return c.redirect(homePathForRole(user), 303);
  };
  route.get("/", rootHandler);
  route.get("/dashboard", rootHandler);

  route.get("/login", (c) => {
    const locale = localeFromContext(c);
    const error = c.req.query("error");
    const next = c.req.query("next") ?? "";
    return c.html(loginPage({ error, next, locale }));
  });

  route.post("/login", async (c) => {
    const form = await c.req.formData();
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    const password = String(form.get("password") ?? "");
    const next = String(form.get("next") ?? "").trim();

    if (!email || !password) {
      return c.redirect(
        `/login?error=${encodeURIComponent("login.errEmailPasswordRequired")}`,
        303,
      );
    }

    let session: Awaited<ReturnType<typeof signInWithPassword>>;
    try {
      session = await signInWithPassword(email, password);
    } catch (err) {
      const msg =
        err instanceof AuthError && err.status === 400
          ? "login.errWrongCredentials"
          : "login.errSignInFailed";
      deps.log.warn("login failed", {
        email,
        status: err instanceof AuthError ? err.status : undefined,
      });
      return c.redirect(`/login?error=${encodeURIComponent(msg)}`, 303);
    }

    const membership = await loadBrokerageMembership(deps.db, session.user.id);
    if (!membership) {
      deps.log.warn("login: user has no brokerage membership", {
        userId: session.user.id,
        email,
      });
      return c.redirect(`/login?error=${encodeURIComponent("login.errNoMembership")}`, 303);
    }

    // 30-day cookie — matches the session length we agreed for Phase 1.
    setCookie(c, SESSION_COOKIE_NAME, session.access_token, {
      httpOnly: true,
      secure: c.req.url.startsWith("https://"),
      sameSite: "Lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });

    deps.log.info("login success", {
      userId: session.user.id,
      brokerageSlug: membership.brokerageSlug,
      role: membership.role,
    });

    const target = isSafeRedirect(next)
      ? next
      : `/dashboard/${encodeURIComponent(membership.brokerageSlug)}`;
    return c.redirect(target, 303);
  });

  route.post("/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
    return c.redirect("/login", 303);
  });

  return route;
}

// Allow only same-origin path redirects (no scheme, no //, no protocol).
function isSafeRedirect(next: string): boolean {
  return /^\/(?!\/)/.test(next);
}

interface LoginPageProps {
  error?: string | undefined;
  next: string;
  locale: OperatorLocale;
}

// Phase 7: rendered through the pageShell seam — lang/dir from the operator
// locale, tokenized colors, logical properties only (no left/right CSS).
const LOGIN_CSS = `
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .card {
    width: 100%;
    max-width: 380px;
    background: var(--surface);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow);
    padding-block: 32px;
    padding-inline: 28px;
  }
  .brand {
    font-weight: 700;
    font-size: 18px;
    color: var(--brand);
    margin-block-end: 4px;
    letter-spacing: -0.01em;
  }
  h1 {
    font-size: 22px;
    margin: 0;
    margin-block-end: 24px;
    letter-spacing: -0.01em;
  }
  label {
    display: block;
    font-size: 13px;
    font-weight: 600;
    margin-block-end: 6px;
    color: var(--ink-soft);
  }
  input[type="email"], input[type="password"] {
    width: 100%;
    padding-block: 10px;
    padding-inline: 12px;
    font-size: 15px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--field-bg);
    margin-block-end: 16px;
  }
  input:focus {
    outline: 2px solid var(--brand);
    outline-offset: 1px;
    border-color: var(--brand);
  }
  button {
    width: 100%;
    padding-block: 11px;
    padding-inline: 16px;
    font-size: 15px;
    font-weight: 600;
    background: var(--brand);
    color: #fff;
    border: none;
    border-radius: var(--radius);
    cursor: pointer;
  }
  button:hover { background: var(--brand-hover); }
  .error {
    background: var(--danger-bg);
    color: var(--danger-ink);
    border: 1px solid var(--danger-line);
    padding-block: 10px;
    padding-inline: 12px;
    border-radius: var(--radius);
    font-size: 13px;
    margin-block-end: 16px;
  }
  .footer {
    margin-block-start: 18px;
    font-size: 12px;
    color: var(--ink-faint);
    text-align: center;
  }
  .locale-switch { margin-block-start: 8px; text-align: center; font-size: 12px; }
  .locale-switch a { color: var(--ink-faint); }
`;

function loginPage({ error, next, locale }: LoginPageProps) {
  // Errors travel as catalogue keys; unknown values (old links) show as-is.
  const errorText = error ? (MESSAGES[error] ? t(locale, error) : error) : undefined;
  const errorHtml = errorText ? html`<div class="error" role="alert">${errorText}</div>` : "";
  const body = html`<div class="card">
    <div class="brand">${t(locale, "common.brand")}</div>
    <h1>${t(locale, "login.heading")}</h1>
    ${errorHtml}
    <form method="post" action="/login" autocomplete="on">
      <input type="hidden" name="next" value="${next}" />
      <label for="email">${t(locale, "login.email")}</label>
      <input id="email" name="email" type="email" autocomplete="email" required autofocus dir="ltr" />
      <label for="password">${t(locale, "login.password")}</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required dir="ltr" />
      <button type="submit">${t(locale, "login.submit")}</button>
    </form>
    <div class="footer">${t(locale, "login.footer")}</div>
    ${localeSwitcherHtml(locale, "/login")}
  </div>`;
  return pageShell({ locale, title: t(locale, "login.title"), extraCss: LOGIN_CSS, body });
}
