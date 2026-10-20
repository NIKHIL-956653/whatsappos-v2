/**
 * One-shot migration: find every brokerages row whose
 * google_oauth_refresh_token is stored as legacy plaintext (no "v1:" prefix)
 * and re-write it as an AES-256-GCM ciphertext using OAUTH_ENCRYPTION_KEY.
 *
 * Idempotent — already-encrypted rows are skipped.
 *
 * Run:
 *   OAUTH_ENCRYPTION_KEY=... bun run tools/encrypt-oauth-tokens.ts
 *
 * Pre-flight: the env var must already be set when the api/worker boot,
 * otherwise the read path will succeed (legacy fallback) but new writes
 * will throw. Migrating immediately after setting the key removes the
 * legacy fallback path for this deployment.
 */

import { brokerages, createDb, sql } from "@whatsappos/db";
import { encryptSecret, getEnv, isEncrypted } from "@whatsappos/shared";

async function main(): Promise<void> {
  const env = getEnv();
  if (!process.env.OAUTH_ENCRYPTION_KEY) {
    console.error("OAUTH_ENCRYPTION_KEY required. Generate with:");
    console.error(
      '  node -e \'console.log(require("crypto").randomBytes(32).toString("base64"))\'',
    );
    process.exit(1);
  }
  const db = createDb({ connectionString: env.DATABASE_URL, max: 2 });

  const rows = await db
    .select({
      id: brokerages.id,
      slug: brokerages.slug,
      token: brokerages.googleOauthRefreshToken,
    })
    .from(brokerages)
    .where(sql`${brokerages.googleOauthRefreshToken} IS NOT NULL`);

  let migrated = 0;
  let skipped = 0;
  for (const row of rows) {
    if (!row.token) {
      skipped++;
      continue;
    }
    if (isEncrypted(row.token)) {
      console.log(`[skip] ${row.slug} — already encrypted`);
      skipped++;
      continue;
    }
    const ciphertext = encryptSecret(row.token);
    await db
      .update(brokerages)
      .set({ googleOauthRefreshToken: ciphertext })
      .where(sql`${brokerages.id} = ${row.id}`);
    console.log(`[ok]   ${row.slug} — migrated to v1 ciphertext`);
    migrated++;
  }

  console.log(`\nDone. migrated=${migrated} skipped=${skipped} total=${rows.length}`);
  process.exit(0);
}

main().catch((err) => {
  console.error("migration failed:", err);
  process.exit(1);
});
