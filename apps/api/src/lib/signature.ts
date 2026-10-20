import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies a Twilio webhook signature per
 * https://www.twilio.com/docs/usage/webhooks/webhooks-security
 *
 * Algorithm:
 *   1. Take the full URL Twilio POSTed to (including query string).
 *   2. Append every body param sorted alphabetically by key, concatenated as
 *      `${key}${value}` with no separators.
 *   3. HMAC-SHA1 with the auth token, base64 encode.
 *   4. timing-safe-compare against the X-Twilio-Signature header.
 *
 * Per CLAUDE.md operational rule 7, every Twilio inbound MUST verify before
 * any DB write. Reject 403 on mismatch.
 */
export function verifyTwilioSignature(args: {
  authToken: string;
  signatureHeader: string | null;
  url: string;
  params: Record<string, string>;
}): boolean {
  if (!args.signatureHeader) return false;

  const sortedKeys = Object.keys(args.params).sort();
  let canonical = args.url;
  for (const k of sortedKeys) {
    canonical += k + args.params[k];
  }

  const expected = createHmac("sha1", args.authToken).update(canonical, "utf-8").digest("base64");

  const a = Buffer.from(expected, "utf-8");
  const b = Buffer.from(args.signatureHeader, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
