import * as Sentry from "@sentry/bun";
import { createDb } from "@whatsappos/db";
import { QUEUE, createLogger, getEnv, redisConnectionFromUrl } from "@whatsappos/shared";
import { Queue } from "bullmq";
import { Hono } from "hono";
import { logger as honoLogger } from "hono/logger";
import IORedis from "ioredis";
import { dashboardAuth, tenancyGuard } from "./lib/auth-middleware";
import { createChatRoute } from "./routes/chat";
import { createDashboardRoute } from "./routes/dashboard";
import { createDashboardMeRoute } from "./routes/dashboard-me";
import { createDashboardMembersRoute } from "./routes/dashboard-members";
import { createDemoTriggerRoute } from "./routes/demo-trigger";
import { healthRoute } from "./routes/health";
import { createLoginRoute } from "./routes/login";
import { createOAuthGoogleRoute } from "./routes/oauth-google";
import { createPortalInboundRoute } from "./routes/portal-inbound";
import { projectExplainerRoute } from "./routes/project-explainer";
import { createPwaRoute } from "./routes/pwa";
import { createSlackActionRoute } from "./routes/slack-action";
import { createSlackCommandsRoute } from "./routes/slack-commands";
import { statusRoute } from "./routes/status";
import { createTwilioInboundRoute } from "./routes/twilio-inbound";

const env = getEnv();

if (env.SENTRY_DSN) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    tracesSampleRate: env.NODE_ENV === "production" ? 0.1 : 1.0,
  });
}

const log = createLogger({
  level: env.LOG_LEVEL,
  service: "api",
  onError: (level, msg, meta) => {
    if (env.SENTRY_DSN) {
      Sentry.captureMessage(msg, {
        level: level === "error" ? "error" : "warning",
        extra: meta,
      });
    }
  },
});

function createInboundQueue(): Queue {
  const connection = redisConnectionFromUrl(env.REDIS_URL);
  return new Queue(QUEUE.inbound, { connection });
}

function createPortalInboundQueue(): Queue {
  const connection = redisConnectionFromUrl(env.REDIS_URL);
  return new Queue(QUEUE.portalInbound, { connection });
}

/** Client for the webhook rate limits, on the same Upstash instance BullMQ uses. */
function createRateLimitRedis(): IORedis {
  return new IORedis(env.REDIS_URL, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    tls: env.REDIS_URL.startsWith("rediss://") ? {} : undefined,
  });
}

export function buildApp(opts: { inboundQueue?: Queue; portalInboundQueue?: Queue } = {}) {
  const inboundQueue = opts.inboundQueue ?? createInboundQueue();
  const portalInboundQueue = opts.portalInboundQueue ?? createPortalInboundQueue();
  const db = createDb({ connectionString: env.DATABASE_URL, max: 4 });
  const redis = createRateLimitRedis();

  const app = new Hono();
  app.use(
    "*",
    honoLogger((message) => log.debug(message)),
  );
  app.route("/", healthRoute);
  app.route("/", statusRoute);
  app.route("/", projectExplainerRoute);
  app.route(
    "/",
    createTwilioInboundRoute({
      db,
      log,
      inboundQueue,
      redis,
    }),
  );
  app.route(
    "/",
    createPortalInboundRoute({
      db,
      log,
      portalInboundQueue,
    }),
  );
  app.route("/", createSlackActionRoute({ db, log }));
  app.route("/", createSlackCommandsRoute({ db, log }));
  app.route("/", createLoginRoute({ db, log }));
  // Auth gate — applies only to /dashboard/*. Lead-facing routes
  // (/twilio/*, /slack/*, /chat, /demo, /oauth/*, /health) stay open.
  app.use("/dashboard/*", dashboardAuth({ db }));
  // Tenancy guard — runs after auth on every /dashboard/<slug>/* request.
  // Verifies the URL slug matches the logged-in user's brokerage. Closes
  // the cross-brokerage horizontal-privilege-escalation gap surfaced in
  // the 2026-05-16 /cso audit. Must be registered AFTER dashboardAuth so
  // c.var.user is set.
  app.use("/dashboard/*", tenancyGuard());
  app.route("/", createDashboardMembersRoute({ db, log }));
  app.route("/", createDashboardMeRoute({ db, log }));
  app.route("/", createDashboardRoute({ db, log }));
  app.route("/", createDemoTriggerRoute({ db, log }));
  app.route("/", createChatRoute({ db, log }));
  app.route("/", createOAuthGoogleRoute({ db, log }));
  app.route("/", createPwaRoute());
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((err, c) => {
    log.error("unhandled error", { err: err.message, stack: err.stack });
    if (env.SENTRY_DSN) Sentry.captureException(err);
    return c.json({ error: "internal_error" }, 500);
  });
  return app;
}

const app = buildApp();

if (import.meta.main) {
  log.info("api starting", { port: env.PORT, nodeEnv: env.NODE_ENV });
}

// Bun auto-serves the default export when this file is the entry point.
// `port` here is honored by the auto-serve mechanism; tests bypass this by
// importing healthRoute or buildApp directly without running the entry.
export default { port: env.PORT, fetch: app.fetch };
