/**
 * AES-256-GCM encryption for secrets stored at rest in Postgres (currently
 * the Google OAuth refresh token in `brokerages.google_oauth_refresh_token`).
 *
 * Design:
 *  - Single symmetric key from env var OAUTH_ENCRYPTION_KEY (32 bytes, base64).
 *  - Fresh 12-byte IV per encryption. 16-byte auth tag (GCM default).
 *  - Stored format: "v1:<base64(iv ‖ tag ‖ ciphertext)>".
 *  - The "v1:" prefix lets us (a) detect legacy plaintext rows during
 *    transition and (b) rotate algorithms in the future without ambiguity.
 *
 * Threat model: a DB-only breach (read-only Postgres dump) yields ciphertext
 * useless without OAUTH_ENCRYPTION_KEY. Compromise of the API/worker host
 * still leaks tokens — defense-in-depth for the DB tier only.
 *
 * Key generation:
 *   node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))'
 *
 * Pre-pilot-2 follow-ups (out of scope for this module):
 *  - Key rotation: add v2 with a separate key id, decrypt v1 with old key.
 *  - Migrate to Supabase Vault when ≥5 paying clients (per locked decision #7).
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const VERSION_PREFIX = "v1:";

function loadKey(): Buffer {
  const raw = process.env.OAUTH_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'OAUTH_ENCRYPTION_KEY env var required. Generate with: node -e \'console.log(require("crypto").randomBytes(32).toString("base64"))\'',
    );
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `OAUTH_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length}). Generate with: node -e 'console.log(require("crypto").randomBytes(32).toString("base64"))'`,
    );
  }
  return key;
}

/**
 * Encrypt a UTF-8 plaintext string. Returns a self-describing token of the
 * form "v1:<base64>" which is safe to round-trip through `text` columns.
 *
 * The token is non-deterministic (fresh IV every call) so the same plaintext
 * encrypted twice yields different ciphertexts. That's the right property —
 * an attacker with read-only DB access cannot tell whether two brokerages
 * share the same refresh token.
 */
export function encryptSecret(plaintext: string): string {
  if (typeof plaintext !== "string") {
    throw new TypeError("encryptSecret requires a string");
  }
  const key = loadKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const combined = Buffer.concat([iv, tag, ciphertext]);
  return VERSION_PREFIX + combined.toString("base64");
}

/**
 * Decrypt a token produced by encryptSecret. Throws if the token is
 * malformed, the auth tag doesn't verify, or the key is wrong — never
 * returns a wrong plaintext silently.
 *
 * Legacy plaintext detection: if the input does NOT start with "v1:",
 * we treat it as a legacy plaintext row from pre-encryption pilot 1.
 * Callers should pass it to {@link decryptSecretAllowLegacy} instead
 * if they want graceful migration; the strict variant rejects.
 */
export function decryptSecret(token: string): string {
  if (typeof token !== "string" || !token.startsWith(VERSION_PREFIX)) {
    throw new Error("decryptSecret: token missing v1: prefix (legacy or malformed)");
  }
  const key = loadKey();
  const combined = Buffer.from(token.slice(VERSION_PREFIX.length), "base64");
  if (combined.length < IV_BYTES + TAG_BYTES + 1) {
    throw new Error("decryptSecret: token too short");
  }
  const iv = combined.subarray(0, IV_BYTES);
  const tag = combined.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = combined.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

/**
 * Graceful-migration variant: if the token has the v1: prefix, decrypt
 * normally. Otherwise treat the input as legacy plaintext (for one
 * brokerage row that existed before encryption was wired up). The caller
 * is expected to log a warning and run tools/encrypt-oauth-tokens.ts to
 * migrate the row to ciphertext.
 *
 * Returns `{ value, wasLegacy }` so the caller can record the legacy
 * read in logs / Sentry without losing functionality.
 */
export function decryptSecretAllowLegacy(token: string): { value: string; wasLegacy: boolean } {
  if (typeof token !== "string") {
    throw new TypeError("decryptSecretAllowLegacy requires a string");
  }
  if (!token.startsWith(VERSION_PREFIX)) {
    return { value: token, wasLegacy: true };
  }
  return { value: decryptSecret(token), wasLegacy: false };
}

/** True if the value is a v1 ciphertext token (not legacy plaintext). */
export function isEncrypted(token: string | null | undefined): boolean {
  return typeof token === "string" && token.startsWith(VERSION_PREFIX);
}
