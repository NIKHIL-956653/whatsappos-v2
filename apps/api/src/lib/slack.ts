import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies a Slack interactive-message signature per
 * https://api.slack.com/authentication/verifying-requests-from-slack
 *
 * Algorithm:
 *   sigBaseString = `v0:${timestamp}:${rawBody}`
 *   expected = `v0=` + HMAC-SHA256(signingSecret, sigBaseString)
 *   timing-safe-compare against X-Slack-Signature
 *
 * Also checks the timestamp is within 5 minutes (replay protection).
 *
 * Per CLAUDE.md operational rule 8, every slack action MUST verify the
 * signing secret AND check that payload.user.id matches the assigned agent.
 * The second check is in slack-action.ts; this function only handles the
 * cryptographic part.
 */
export function verifySlackSignature(args: {
  signingSecret: string;
  signatureHeader: string | null;
  timestampHeader: string | null;
  rawBody: string;
  /** Allow override for tests (default 5 minutes). */
  maxAgeSeconds?: number;
  /** Override "now" for tests. */
  nowSeconds?: number;
}): boolean {
  if (!args.signatureHeader || !args.timestampHeader) return false;

  const ts = Number(args.timestampHeader);
  if (!Number.isFinite(ts)) return false;

  const now = args.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxAge = args.maxAgeSeconds ?? 60 * 5;
  if (Math.abs(now - ts) > maxAge) return false;

  const sigBase = `v0:${args.timestampHeader}:${args.rawBody}`;
  const expected = `v0=${createHmac("sha256", args.signingSecret).update(sigBase, "utf-8").digest("hex")}`;

  const a = Buffer.from(expected, "utf-8");
  const b = Buffer.from(args.signatureHeader, "utf-8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
