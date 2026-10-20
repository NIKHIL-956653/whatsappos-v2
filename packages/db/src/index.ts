import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export * as schema from "./schema";
export * from "./schema";
export type Schema = typeof schema;

// Re-exports so consumers don't need to depend on drizzle-orm directly.
export {
  sql,
  eq,
  and,
  or,
  gt,
  gte,
  lt,
  lte,
  desc,
  asc,
  isNull,
  isNotNull,
  inArray,
} from "drizzle-orm";

export type Database = ReturnType<typeof createDb>;

export interface CreateDbOptions {
  /** Postgres connection string. For Supabase pooler use the Transaction pooler URL. */
  connectionString: string;
  /** Connection pool max size. Default 10 for workers, lower for serverless. */
  max?: number;
  /** Disable prepared statements. Required when using PgBouncer in transaction mode. */
  prepare?: boolean;
}

export function createDb(opts: CreateDbOptions) {
  const client = postgres(opts.connectionString, {
    max: opts.max ?? 10,
    prepare: opts.prepare ?? false,
    onnotice: () => {},
  });
  return drizzle(client, { schema });
}
