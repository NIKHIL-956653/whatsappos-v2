import { type Database, brokerages, sql } from "@whatsappos/db";
import { type Logger, encryptSecret, getEnv } from "@whatsappos/shared";
import { buildAuthUrl, exchangeCodeForTokens } from "@whatsappos/worker/lib/google-calendar";
import { Hono } from "hono";

export interface OAuthGoogleRouteDeps {
  db: Database;
  log: Logger;
}

/**
 * Google Calendar OAuth flow per pilot 1 §calendar:
 *
 *   GET  /oauth/google/start?brokerage=<slug>
 *        → 302 redirect to Google's consent screen.
 *   GET  /oauth/google/callback?code=...&state=<slug>
 *        → exchanges the code for a refresh token, persists it on the
 *          brokerages row, redirects back to /dashboard/<slug>.
 *
 * The refresh token is encrypted at rest with AES-256-GCM via
 * encryptSecret() before being persisted (OAUTH_ENCRYPTION_KEY env var).
 * Reads happen in apps/worker/src/lib/google-calendar.ts.
 */
export function createOAuthGoogleRoute(deps: OAuthGoogleRouteDeps): Hono {
  const env = getEnv();
  const route = new Hono();

  route.get("/oauth/google/start", async (c) => {
    if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET) {
      return c.text("google calendar oauth not configured", 503);
    }
    const slug = c.req.query("brokerage") ?? env.DEMO_BROKERAGE_SLUG;
    const exists = await deps.db
      .select({ id: brokerages.id })
      .from(brokerages)
      .where(sql`${brokerages.slug} = ${slug}`)
      .limit(1);
    if (!exists[0]) return c.text(`unknown brokerage: ${slug}`, 404);

    const url = buildAuthUrl(slug);
    deps.log.info("oauth google start", { brokerage_slug: slug });
    return c.redirect(url, 302);
  });

  route.get("/oauth/google/callback", async (c) => {
    const code = c.req.query("code");
    const state = c.req.query("state");
    const errorParam = c.req.query("error");
    if (errorParam) {
      deps.log.warn("oauth google callback error", { error: errorParam });
      return c.html(callbackErrorHtml(`Google returned: ${errorParam}`), 400);
    }
    if (!code || !state) {
      return c.html(callbackErrorHtml("missing code or state"), 400);
    }

    let tokens: Awaited<ReturnType<typeof exchangeCodeForTokens>>;
    try {
      tokens = await exchangeCodeForTokens(code);
    } catch (err) {
      deps.log.error("oauth google token exchange failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      return c.html(
        callbackErrorHtml(
          "Token exchange failed. If you've authorized before, revoke access at https://myaccount.google.com/permissions and try again.",
        ),
        500,
      );
    }

    let encryptedToken: string;
    try {
      encryptedToken = encryptSecret(tokens.refreshToken);
    } catch (err) {
      deps.log.error("oauth google encrypt failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      return c.html(
        callbackErrorHtml(
          "Server is missing OAUTH_ENCRYPTION_KEY. Ask the operator to set it before retrying.",
        ),
        500,
      );
    }

    const result = await deps.db
      .update(brokerages)
      .set({
        googleOauthRefreshToken: encryptedToken,
        googleOauthConnectedAt: new Date(),
      })
      .where(sql`${brokerages.slug} = ${state}`)
      .returning({ id: brokerages.id, slug: brokerages.slug });
    if (!result[0]) {
      return c.html(callbackErrorHtml(`unknown brokerage in state: ${state}`), 404);
    }

    deps.log.info("oauth google connected", {
      brokerage_slug: result[0].slug,
      brokerage_id: result[0].id,
    });

    return c.html(callbackSuccessHtml(result[0].slug));
  });

  return route;
}

function callbackSuccessHtml(slug: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Calendar connected</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 1rem; color: #111; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 2rem; background: #fff; }
    h1 { font-size: 1.25rem; margin: 0 0 1rem 0; }
    p { color: #4b5563; line-height: 1.5; }
    a { color: #25d366; }
  </style></head><body><div class="card">
  <h1>Google Calendar connected</h1>
  <p>The bot can now check your real availability when proposing viewing times. The next inbound lead will see real slots from your calendar.</p>
  <p><a href="/dashboard/${slug}">Open the dashboard →</a></p>
  </div></body></html>`;
}

function callbackErrorHtml(reason: string): string {
  const safe = reason.replace(/[<>&]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&amp;"));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Calendar connection failed</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 1rem; color: #111; }
    .card { border: 1px solid #ef4444; border-radius: 12px; padding: 2rem; background: #fff; }
    h1 { font-size: 1.25rem; margin: 0 0 1rem 0; color: #ef4444; }
    p { color: #4b5563; line-height: 1.5; }
  </style></head><body><div class="card">
  <h1>Calendar connection failed</h1>
  <p>${safe}</p>
  </div></body></html>`;
}
