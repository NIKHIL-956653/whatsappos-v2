import * as Sentry from "@sentry/bun";
import { createDb } from "@whatsappos/db";
import { createLogger, getEnv, redisConnectionFromUrl } from "@whatsappos/shared";
import { Queue, Worker } from "bullmq";
import { shutdownPostHog } from "./lib/posthog";
import { startAiHealthRunner } from "./workers/ai-health";
import { runCostAlert } from "./workers/cost-alert";
import { runDailyReport } from "./workers/daily-report";
import { startFollowupRunner } from "./workers/followup";
import { startInboundWorker } from "./workers/inbound";
import { startListingStatusRunner } from "./workers/listing-status";
import { startPendingRecoveryRunner } from "./workers/pending-recovery";
import { startViewingReconfirmationRunner } from "./workers/viewing-reconfirmation";
import { startViewingTimeoutRunner } from "./workers/viewing-timeout";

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
  service: "worker",
  onError: (level, msg, meta) => {
    if (env.SENTRY_DSN) {
      Sentry.captureMessage(msg, {
        level: level === "error" ? "error" : "warning",
        extra: meta,
      });
    }
  },
});

if (import.meta.main) {
  const db = createDb({ connectionString: env.DATABASE_URL, max: 8 });

  const inboundWorker = startInboundWorker({
    db,
    log,
    redisUrl: env.REDIS_URL,
    concurrency: 4,
  });

  const stopRecovery = startPendingRecoveryRunner({
    db,
    log,
    intervalMs: 60_000,
  });
  const stopViewingTimeout = startViewingTimeoutRunner({
    db,
    log,
    intervalMs: 60_000,
  });
  const stopViewingReconfirmation = startViewingReconfirmationRunner({
    db,
    log,
    intervalMs: 5 * 60_000,
  });
  const stopListingStatus = startListingStatusRunner({
    db,
    log,
    intervalMs: 60_000,
  });
  const stopFollowup = startFollowupRunner({
    db,
    log,
    intervalMs: 60_000,
  });
  const stopAiHealth = startAiHealthRunner({
    db,
    log,
    intervalMs: 60_000,
  });

  // BullMQ repeatable jobs for the time-of-day crons. Idempotent on restart:
  // queue.add with the same job name + repeat key only registers one schedule.
  const connection = redisConnectionFromUrl(env.REDIS_URL);
  const dailyReportQueue = new Queue("whatsappos-daily-report", { connection });
  const costAlertQueue = new Queue("whatsappos-cost-alert", { connection });

  await dailyReportQueue.add(
    "daily-report",
    {},
    {
      repeat: { pattern: "0 17 * * *", tz: "Asia/Dubai" },
      jobId: "daily-report-recurring",
    },
  );
  await costAlertQueue.add(
    "cost-alert",
    {},
    { repeat: { pattern: "0 2 * * *" }, jobId: "cost-alert-recurring" },
  );

  const dailyReportWorker = new Worker(
    "whatsappos-daily-report",
    async () => {
      log.info("daily-report cron fired");
      await runDailyReport({ db, log });
    },
    { connection, concurrency: 1 },
  );
  const costAlertWorker = new Worker(
    "whatsappos-cost-alert",
    async () => {
      log.info("cost-alert cron fired");
      await runCostAlert({ db, log });
    },
    { connection, concurrency: 1 },
  );

  log.info("worker booted", { nodeEnv: env.NODE_ENV });

  const shutdown = async (signal: string) => {
    log.info("worker shutdown initiated", { signal });
    stopRecovery();
    stopViewingTimeout();
    stopViewingReconfirmation();
    stopListingStatus();
    stopFollowup();
    stopAiHealth();
    await Promise.all([
      inboundWorker.close(),
      dailyReportWorker.close(),
      costAlertWorker.close(),
      dailyReportQueue.close(),
      costAlertQueue.close(),
    ]);
    await shutdownPostHog();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
