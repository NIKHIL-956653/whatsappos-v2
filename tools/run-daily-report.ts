/**
 * One-off runner: triggers runDailyReport against live DB. Use to manually
 * fire the daily summary outside the 17:00 Asia/Dubai cron schedule.
 *
 *   set -a && source .env && set +a && bun run tools/run-daily-report.ts
 */
import { createDb } from "@whatsappos/db";
import { createLogger, getEnv } from "@whatsappos/shared";
import { runDailyReport } from "../apps/worker/src/workers/daily-report";

const env = getEnv();
const log = createLogger({ level: env.LOG_LEVEL, service: "daily-report-runner" });
const db = createDb({ connectionString: env.DATABASE_URL, max: 2 });

await runDailyReport({ db, log });
process.exit(0);
