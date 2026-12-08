/**
 * Apply packages/db/migrations/*.sql to DATABASE_URL in numeric order, then
 * (with --seed) load tools/eval/seed.sql — the demo brokerage every eval
 * case runs against.
 *
 *   bun run tools/apply-migrations.ts            # migrations only
 *   bun run tools/apply-migrations.ts --seed     # + demo brokerage
 *   bun run tools/apply-migrations.ts --from=0016   # only 0016 and later
 *
 * Every migration is written idempotently (IF NOT EXISTS / OR REPLACE / ON
 * CONFLICT DO NOTHING), so re-running is safe. CI uses this to stand up a
 * throwaway Postgres before replaying the eval suite; it is also the fastest
 * way to bring a fresh Supabase project to the current schema.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createDb } from "@whatsappos/db";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
const dir = "packages/db/migrations";
const fromArg = process.argv.find((a) => a.startsWith("--from="))?.slice("--from=".length);
const files = readdirSync(dir)
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .filter((f) => !fromArg || f.slice(0, 4) >= fromArg.padStart(4, "0"))
  .sort();

const db = createDb({ connectionString: url, max: 1 });
try {
  for (const f of files) {
    await db.$client.unsafe(readFileSync(join(dir, f), "utf8"));
    console.log(`applied ${f}`);
  }
  // 0022: the Supabase Data API must never see an app table. A migration that
  // adds a table without enabling RLS fails here, and so fails CI.
  const open = await db.$client.unsafe<{ tablename: string }[]>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity ORDER BY 1",
  );
  if (open.length > 0) {
    throw new Error(
      `RLS is off on ${open.map((r) => `public.${r.tablename}`).join(", ")} — enable it in the migration that creates the table (see 0022)`,
    );
  }
  if (process.argv.includes("--seed")) {
    await db.$client.unsafe(readFileSync("tools/eval/seed.sql", "utf8"));
    console.log("seeded tools/eval/seed.sql");
  }
} finally {
  await db.$client.end();
}
