import { createDb, sql } from "@whatsappos/db";
import { getEnv } from "@whatsappos/shared";
import { Hono } from "hono";

let cachedDb: ReturnType<typeof createDb> | undefined;

function getDb() {
  if (!cachedDb) {
    cachedDb = createDb({ connectionString: getEnv().DATABASE_URL, max: 2 });
  }
  return cachedDb;
}

export const healthRoute = new Hono();

healthRoute.get("/health", async (c) => {
  const start = performance.now();
  try {
    await getDb().execute(sql`SELECT 1`);
    const latency = Math.round(performance.now() - start);
    return c.json({ status: "ok", db_latency_ms: latency });
  } catch (err) {
    const latency = Math.round(performance.now() - start);
    return c.json(
      {
        status: "degraded",
        db_latency_ms: latency,
        error: err instanceof Error ? err.message : String(err),
      },
      503,
    );
  }
});
