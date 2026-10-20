import { defineConfig } from "drizzle-kit";

// drizzle-kit reads the URL only for `migrate` / `push` / `studio`.
// For `generate` (offline), a placeholder is fine — the SQL is built from
// the schema TS, not introspected from the live DB.
const url =
  process.env.DATABASE_URL ?? "postgres://placeholder:placeholder@localhost:5432/placeholder";

export default defineConfig({
  schema: "./src/schema.ts",
  out: "./migrations",
  dialect: "postgresql",
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
