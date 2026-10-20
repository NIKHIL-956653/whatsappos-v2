/**
 * Wall clock for one agent turn.
 *
 * `EVAL_FIXED_NOW` (ISO-8601) pins it so the system prompt — which embeds the
 * brokerage-local time — is byte-identical across eval runs. That is what
 * lets the Anthropic cassette replay hit instead of miss (lib/cassette.ts).
 * Production never sets it; an unparseable value is ignored, never thrown.
 */
export function turnNow(): Date {
  const fixed = process.env.EVAL_FIXED_NOW;
  if (fixed) {
    const d = new Date(fixed);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}
