/**
 * Phase 8 load test. Drives the real webhook route, BullMQ queue and inbound
 * worker at a fixed message rate against a local Postgres + Redis. Claude is
 * replaced by a local fake Messages API (gate 0.3–0.8s, reply 1.5–6s) and
 * Twilio sends are skipped (CHAT_DEV_MODE), so a run costs nothing.
 *
 * Traffic mixes the three shapes that break chat bots: double-texts inside
 * the 4s debounce, follow-ups that land while a reply is being written, and
 * returns after a pause. Afterwards it checks:
 *   - every message was seen by a reply    (each carries a [ref] tag the
 *                                            fake model echoes back as [ack])
 *   - no two replies in a row              (no duplicates)
 *   - no failed jobs, no pending outbound  (nothing stuck)
 * and exits 1 if any check fails.
 *
 *   DATABASE_URL=postgres://… REDIS_URL=rediss://… \
 *     bun run tools/load-test.ts --rate=100 --minutes=3 --leads=60
 *
 * The database must be migrated + seeded (tools/apply-migrations.ts --seed).
 * Test leads (+97155…) are recreated each run as already consented, so
 * every message reaches the agent loop. Never point this at a database with
 * real leads.
 */
import { createHmac } from "node:crypto";

const arg = (name: string, fallback: number): number => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? Number(hit.split("=")[1]) : fallback;
};
const RATE = arg("rate", 100);
const MINUTES = arg("minutes", 3);
const LEADS = arg("leads", 60);
const BROKERAGE_ID = process.env.BROKERAGE_ID ?? "00000000-0000-0000-0000-000000000001";
const PHONE_PREFIX = "+97155";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (lo: number, hi: number) => lo + Math.random() * (hi - lo);

// ── Fake Claude ─────────────────────────────────────────────────────────────
const fakeStats = { gate: 0, reply: 0, otherForced: new Set<string>() };
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const body = (await req.json()) as {
      model: string;
      tool_choice?: { type: string; name?: string };
    };
    const forced = body.tool_choice?.type === "tool" ? body.tool_choice.name : undefined;
    const usage = {
      input_tokens: 400,
      output_tokens: 40,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    };
    const message = (content: unknown[], stop: string) =>
      Response.json({
        id: `msg_lt_${crypto.randomUUID()}`,
        type: "message",
        role: "assistant",
        model: body.model,
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage,
      });
    if (forced) {
      await sleep(rand(300, 800));
      if (forced === "gate_verdict") fakeStats.gate++;
      else fakeStats.otherForced.add(forced);
      const input =
        forced === "gate_verdict"
          ? {
              rationale: "Property enquiry.",
              spam: false,
              spam_kind: null,
              scope: "ok",
              injection: false,
              deletion_request: false,
              opt_out: false,
            }
          : {};
      return message(
        [{ type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name: forced, input }],
        "tool_use",
      );
    }
    await sleep(rand(1500, 6000));
    fakeStats.reply++;
    // Acknowledge every lead message this reply was written from, so the
    // checks can tell "answered" from "a reply happened to be sent later".
    const msgs = (body as { messages?: Array<{ role: string; content: unknown }> }).messages ?? [];
    const lastAssistant = msgs.map((m) => m.role).lastIndexOf("assistant");
    const seen = msgs
      .slice(lastAssistant + 1)
      .flatMap((m) => JSON.stringify(m.content).match(/\[ref ([a-z]+)\]/g) ?? [])
      .map((t) => t.slice(5, -1));
    return message(
      [
        {
          type: "text",
          text: `Noted ${seen.map((t) => `[ack ${t}]`).join("")}. Shall I share a few options?`,
        },
      ],
      "end_turn",
    );
  },
});

Object.assign(process.env, {
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${fake.port}`,
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "sk-ant-load-test",
  CHAT_DEV_MODE: "1",
  ANTHROPIC_CASSETTE_MODE: "off",
});

// Env must be in place before these modules read it.
const { createDb, sql } = await import("@whatsappos/db");
const { QUEUE, redisConnectionFromUrl } = await import("@whatsappos/shared");
// bullmq and ioredis are app dependencies, not root ones — resolve them there.
const { createRequire } = await import("node:module");
const { Queue } = createRequire(new URL("../apps/worker/package.json", import.meta.url))(
  "bullmq",
) as typeof import("bullmq");
const IORedis = createRequire(new URL("../apps/api/package.json", import.meta.url))(
  "ioredis",
) as typeof import("ioredis").default;
const { createTwilioInboundRoute } = await import("../apps/api/src/routes/twilio-inbound");
const { startInboundWorker } = await import("../apps/worker/src/workers/inbound");

const counts = new Map<string, number>();
const errors: string[] = [];
const log = {
  debug: () => {},
  info: (msg: string) => counts.set(msg, (counts.get(msg) ?? 0) + 1),
  warn: (msg: string) => counts.set(msg, (counts.get(msg) ?? 0) + 1),
  error: (msg: string, meta?: Record<string, unknown>) => {
    counts.set(msg, (counts.get(msg) ?? 0) + 1);
    if (errors.length < 10) errors.push(`${msg} ${JSON.stringify(meta ?? {}).slice(0, 200)}`);
  },
};

const redisUrl = process.env.REDIS_URL as string;
const db = createDb({ connectionString: process.env.DATABASE_URL as string, max: 10 });
const queue = new Queue(QUEUE.inbound, { connection: redisConnectionFromUrl(redisUrl) });
await queue.obliterate({ force: true });
const limiterRedis = new IORedis(redisUrl, {
  tls: redisUrl.startsWith("rediss://") ? {} : undefined,
});
const url = "https://load-test.local/twilio/inbound";
const route = createTwilioInboundRoute({
  db,
  log,
  inboundQueue: queue,
  redis: limiterRedis,
  brokerageId: BROKERAGE_ID,
  canonicalUrlOverride: url,
});
const worker = startInboundWorker({ db, log, redisUrl });

// ── Traffic ─────────────────────────────────────────────────────────────────
const LINES = [
  "Hi",
  "Looking for a 2BR in Dubai Marina",
  "What about JBR?",
  "Is it furnished?",
  "Can I see it this weekend?",
  "Do you have anything with a sea view?",
  "And parking?",
  "My budget is flexible",
];
const total = Math.round(RATE * MINUTES);
const durationMs = MINUTES * 60_000;
type Send = { at: number; phone: string; body: string };
const plan: Send[] = [];
const shapes = { burst: 0, midReply: 0, later: 0 };
for (let i = 0; plan.length < total; i = (i + 1) % LEADS) {
  const phone = `${PHONE_PREFIX}${String(1_000_000 + i).slice(1)}`;
  const mine = plan.filter((p) => p.phone === phone);
  let at = mine.length ? (mine[mine.length - 1]?.at ?? 0) : rand(0, durationMs * 0.8);
  if (mine.length) {
    const r = Math.random();
    if (r < 0.4) {
      at += rand(500, 2_000);
      shapes.burst++;
    } else if (r < 0.8) {
      at += rand(5_000, 12_000);
      shapes.midReply++;
    } else {
      at += rand(20_000, 40_000);
      shapes.later++;
    }
  }
  const tag = Array.from({ length: 6 }, () =>
    String.fromCharCode(97 + Math.floor(Math.random() * 26)),
  ).join("");
  plan.push({ at, phone, body: `${LINES[Math.floor(Math.random() * LINES.length)]} [ref ${tag}]` });
}
plan.sort((a, b) => a.at - b.at);

// Leads that already chose the AI, mid-qualification, so every message
// reaches the agent loop instead of stopping at the consent menu.
const phones = [...new Set(plan.map((p) => p.phone))];
const testConvs = sql`SELECT c.id FROM conversations c JOIN leads l ON l.id = c.lead_id
  WHERE l.phone LIKE ${`${PHONE_PREFIX}%`}`;
for (const t of [
  "messages",
  "cost_tracking",
  "conversation_listings",
  "follow_up_queue",
  "leak_events",
]) {
  await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE conversation_id IN (${testConvs})`);
}
await db.execute(sql`DELETE FROM conversations WHERE id IN (${testConvs})`);
await db.execute(sql`DELETE FROM leads WHERE phone LIKE ${`${PHONE_PREFIX}%`}`);
for (const phone of phones) {
  await db.execute(sql`
    WITH l AS (INSERT INTO leads (brokerage_id, phone) VALUES (${BROKERAGE_ID}, ${phone}) RETURNING id)
    INSERT INTO conversations (lead_id, brokerage_id, state, current_step, current_handler,
                               consent_choice, consent_given_at)
    SELECT id, ${BROKERAGE_ID}, 'active', 'qualifying', 'ai', 'ai', now() FROM l`);
}

const sign = (p: Record<string, string>) =>
  createHmac("sha1", process.env.TWILIO_AUTH_TOKEN as string)
    .update(
      url +
        Object.keys(p)
          .sort()
          .map((k) => k + p[k])
          .join(""),
      "utf-8",
    )
    .digest("base64");

const statuses = new Map<number, number>();
const t0 = Date.now();
console.log(
  `load test: ${total} messages from ${LEADS} leads over ${MINUTES} min (${RATE}/min) — ` +
    `${shapes.burst} double-texts, ${shapes.midReply} mid-reply follow-ups, ${shapes.later} returns`,
);
await Promise.all(
  plan.map(async (s, n) => {
    await sleep(Math.max(0, s.at - (Date.now() - t0)));
    const p = { MessageSid: `SMlt${t0}x${n}`, From: `whatsapp:${s.phone}`, Body: s.body };
    const res = await route.request("/twilio/inbound", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": sign(p),
      },
      body: new URLSearchParams(p).toString(),
    });
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  }),
);
console.log(`sent in ${Math.round((Date.now() - t0) / 1000)}s; waiting for the queue to drain…`);

let quiet = 0;
const drainDeadline = Date.now() + 10 * 60_000;
while (quiet < 3 && Date.now() < drainDeadline) {
  await sleep(2_000);
  const c = await queue.getJobCounts("waiting", "active", "delayed");
  quiet = (c.waiting ?? 0) + (c.active ?? 0) + (c.delayed ?? 0) === 0 ? quiet + 1 : 0;
}
const failed = (await queue.getJobCounts("failed")).failed ?? 0;
const drainSec = Math.round((Date.now() - t0) / 1000);

// ── Checks ──────────────────────────────────────────────────────────────────
const mine = sql`c.lead_id IN (SELECT id FROM leads WHERE phone LIKE ${`${PHONE_PREFIX}%`})`;
const q = async <T>(query: ReturnType<typeof sql>) => (await db.execute(query)) as unknown as T[];
const [inbound] = await q<{ n: number }>(sql`
  SELECT count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
  WHERE ${mine} AND m.direction = 'inbound'`);
const bodies = await q<{ direction: string; body: string }>(sql`
  SELECT m.direction, m.body FROM messages m JOIN conversations c ON c.id = m.conversation_id
  WHERE ${mine}`);
const sentTags = bodies
  .filter((b) => b.direction === "inbound")
  .flatMap((b) => (b.body.match(/\[ref ([a-z]+)\]/g) ?? []).map((t) => t.slice(5, -1)));
const acked = new Set(
  bodies
    .filter((b) => b.direction === "outbound")
    .flatMap((b) => (b.body.match(/\[ack ([a-z]+)\]/g) ?? []).map((t) => t.slice(5, -1))),
);
const unanswered = { n: sentTags.filter((t) => !acked.has(t)).length };
const [dupes] = await q<{ n: number }>(sql`
  SELECT count(*)::int AS n FROM (
    SELECT m.direction, lag(m.direction) OVER (PARTITION BY m.conversation_id ORDER BY m.sent_at) AS prev
    FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE ${mine}) s
  WHERE s.direction = 'outbound' AND s.prev = 'outbound'`);
const [replies] = await q<{ n: number; stuck: number }>(sql`
  SELECT count(*)::int AS n, count(*) FILTER (WHERE m.status = 'pending')::int AS stuck
  FROM messages m JOIN conversations c ON c.id = m.conversation_id
  WHERE ${mine} AND m.direction = 'outbound'`);
const latency = await q<{ ms: number }>(sql`
  SELECT extract(epoch FROM (o.sent_at - i.sent_at)) * 1000 AS ms
  FROM messages i JOIN conversations c ON c.id = i.conversation_id
  CROSS JOIN LATERAL (
    SELECT o.sent_at FROM messages o WHERE o.conversation_id = i.conversation_id
      AND o.direction = 'outbound' AND o.sent_at > i.sent_at ORDER BY o.sent_at LIMIT 1) o
  WHERE ${mine} AND i.direction = 'inbound' AND NOT EXISTS (
    SELECT 1 FROM messages n WHERE n.conversation_id = i.conversation_id
      AND n.direction = 'inbound' AND n.sent_at > i.sent_at AND n.sent_at < o.sent_at)`);
const sorted = latency.map((r) => Number(r.ms)).sort((a, b) => a - b);
const pct = (p: number) =>
  Math.round((sorted[Math.floor((sorted.length - 1) * p)] ?? 0) / 100) / 10;

const checks: Array<[string, boolean, string]> = [
  [
    "webhook answered 204",
    (statuses.get(204) ?? 0) === total,
    JSON.stringify(Object.fromEntries(statuses)),
  ],
  [
    "every message answered",
    unanswered.n === 0,
    `${unanswered.n} of ${sentTags.length} never seen by any reply`,
  ],
  ["no duplicate replies", dupes?.n === 0, `${dupes?.n} back-to-back replies`],
  ["no failed jobs", failed === 0, `${failed} failed`],
  ["no stuck outbound", replies?.stuck === 0, `${replies?.stuck} pending`],
  ["no errors logged", errors.length === 0, errors.join(" | ") || "none"],
];
console.log(`\ndrained after ${drainSec}s`);
for (const [name, ok, detail] of checks)
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} — ${detail}`);
console.log(
  `\n${inbound?.n} inbound → ${replies?.n} replies (${fakeStats.reply} model replies, ${fakeStats.gate} gate calls)` +
    `\nreply latency after a lead's last message: p50 ${pct(0.5)}s · p95 ${pct(0.95)}s · max ${pct(1)}s` +
    `\nsuperseded drafts ${counts.get("reply superseded by a newer inbound; draft dropped") ?? 0} · ` +
    `busy-conversation waits ${counts.get("inbound job deferred: conversation busy") ?? 0} · ` +
    `stale skips ${counts.get("inbound job skipped: newer inbound exists") ?? 0} · ` +
    `rate-limit deferrals ${counts.get("twilio inbound deferred by rate limit") ?? 0}`,
);
if (fakeStats.otherForced.size)
  console.log(`other forced tools: ${[...fakeStats.otherForced].join(", ")}`);

await worker.close();
await queue.close();
limiterRedis.disconnect();
await db.$client.end();
fake.stop(true);
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
