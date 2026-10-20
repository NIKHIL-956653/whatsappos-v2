// One-off: prove that getFreeSlots can refresh the access token and pull
// real busy intervals from the brokerage's connected Google Calendar.
// Run with: bun run tools/test-google-calendar.ts

import { createDb } from "@whatsappos/db";
import { createLogger, getEnv } from "@whatsappos/shared";
import { getFreeSlots } from "@whatsappos/worker/lib/google-calendar";

const env = getEnv();
const log = createLogger({ level: env.LOG_LEVEL, service: "test-cal" });
const db = createDb({ connectionString: env.DATABASE_URL, max: 2 });

const result = await getFreeSlots({
  db,
  brokerageId: env.DEMO_BROKERAGE_ID,
  daysAhead: 7,
  slotMinutes: 60,
  maxSlots: 5,
  log,
});

if (!result.connected) {
  console.log("not connected:", result.reason);
  process.exit(1);
}

console.log("\nNext free slots:");
for (const s of result.slots) {
  console.log(`  ${s.label}   (${s.startIso} → ${s.endIso})`);
}
process.exit(0);
