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
import { html, raw } from "hono/html";
import {
  AuthError,
  SESSION_COOKIE_NAME,
  getCurrentUser,
  loadBrokerageMembership,
  signInWithPassword,
} from "../lib/auth";
import { homePathForRole } from "../lib/auth-middleware";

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
    const error = c.req.query("error");
    const next = c.req.query("next") ?? "";
    return c.html(loginPage({ error, next }));
  });

  route.post("/login", async (c) => {
    const form = await c.req.formData();
    const email = String(form.get("email") ?? "")
      .trim()
      .toLowerCase();
    const password = String(form.get("password") ?? "");
    const next = String(form.get("next") ?? "").trim();

    if (!email || !password) {
      return c.redirect(`/login?error=${encodeURIComponent("Email and password required")}`, 303);
    }

    let session: Awaited<ReturnType<typeof signInWithPassword>>;
    try {
      session = await signInWithPassword(email, password);
    } catch (err) {
      const msg =
        err instanceof AuthError && err.status === 400
          ? "Wrong email or password."
          : "Sign-in failed. Try again in a moment.";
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
      return c.redirect(
        `/login?error=${encodeURIComponent("Your account exists but isn't linked to any brokerage. Ask your admin to invite you.")}`,
        303,
      );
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
}

function loginPage({ error, next }: LoginPageProps) {
  const errorHtml = error ? html`<div class="error" role="alert">${error}</div>` : "";
  return html`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sign in — Autometa</title>
  <style>
    *,*::before,*::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #f7f5f0;
      color: #1f2a26;
      padding: 24px;
    }
    .card {
      width: 100%;
      max-width: 380px;
      background: #fff;
      border-radius: 14px;
      box-shadow: 0 6px 24px rgba(11, 74, 58, 0.08);
      padding: 32px 28px;
    }
    .brand {
      font-weight: 700;
      font-size: 18px;
      color: #0B4A3A;
      margin-bottom: 4px;
      letter-spacing: -0.01em;
    }
    h1 {
      font-size: 22px;
      margin: 0 0 24px 0;
      letter-spacing: -0.01em;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
      color: #3a4842;
    }
    input[type="email"], input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      font-size: 15px;
      border: 1px solid #d4d0c4;
      border-radius: 8px;
      background: #fafaf7;
      margin-bottom: 16px;
      font-family: inherit;
    }
    input:focus {
      outline: 2px solid #0B4A3A;
      outline-offset: 1px;
      border-color: #0B4A3A;
    }
    button {
      width: 100%;
      padding: 11px 16px;
      font-size: 15px;
      font-weight: 600;
      background: #0B4A3A;
      color: #fff;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      font-family: inherit;
    }
    button:hover { background: #0e5c48; }
    .error {
      background: #fdecec;
      color: #8a1d1d;
      border: 1px solid #f0c2c2;
      padding: 10px 12px;
      border-radius: 8px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    .footer {
      margin-top: 18px;
      font-size: 12px;
      color: #6a7570;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">Autometa AI</div>
    <h1>Sign in</h1>
    ${errorHtml}
    <form method="post" action="/login" autocomplete="on">
      <input type="hidden" name="next" value="${next}" />
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required autofocus />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required />
      <button type="submit">Sign in</button>
    </form>
    <div class="footer">${raw("Autometa AI &middot; WhatsApp Lead OS")}</div>
  </div>
</body>
</html>`;
}
