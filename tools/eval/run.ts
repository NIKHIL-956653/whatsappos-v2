/**
 * Eval harness CLI (Phase 0 skeleton). See tools/eval/README.md.
 *
 *   set -a && source .env && set +a
 *   bun run tools/eval/run.ts --mode=replay                 # CI mode, no API key needed
 *   bun run tools/eval/run.ts --mode=record --label=baseline-v1
 *   bun run tools/eval/run.ts --mode=live --only=ar/qualify-2br-marina
 *
 * Flags: --mode=live|record|replay (default replay), --label=<text>,
 *        --min-cache-read-pct=<n> (fail the run if prompt-cache reads are under n% of input tokens),
 *        --only=<case-key,...>, --brokerage=<uuid> (default DEMO_BROKERAGE_ID),
 *        --cases=<dir> (default tools/eval/cases), --json (print the summary as JSON),
 *        --fresh (record mode only: empty the cassette directory first, so recordings
 *        that no request produces any more are not left behind).
 * Exit code is 1 when any case fails, so CI can gate on it.
 */
import { execSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createDb } from "@whatsappos/db";
import { createLogger, getEnv } from "@whatsappos/shared";
import { type EvalMode, isPricedModel, loadCases, runEval } from "@whatsappos/worker/eval";

const args = parseArgs(process.argv.slice(2));
const mode = (args.mode ?? "replay") as EvalMode;
if (mode !== "live" && mode !== "record" && mode !== "replay") {
  console.error(`unknown --mode=${mode}; expected live | record | replay`);
  process.exit(2);
}

const env = getEnv();
const log = createLogger({ level: env.LOG_LEVEL, service: "eval" });
const db = createDb({ connectionString: env.DATABASE_URL, max: 2 });

// Pin the clock unless the caller already did, so record and replay build
// the same system prompt. Any fixed instant works; this one is a weekday
// morning inside default business hours in Asia/Dubai.
process.env.EVAL_FIXED_NOW ??= "2026-10-20T06:00:00.000Z";

const casesDir = args.cases ?? "tools/eval/cases";
const only = args.only ? args.only.split(",").map((s) => s.trim()) : undefined;
const cases = loadCases(casesDir, only);
if (cases.length === 0) {
  console.error(
    `no eval cases found under ${casesDir}${only ? ` matching ${only.join(",")}` : ""}`,
  );
  process.exit(2);
}

if (args.fresh !== undefined) {
  if (mode !== "record") {
    console.error("--fresh only makes sense with --mode=record");
    process.exit(2);
  }
  const dir = process.env.ANTHROPIC_CASSETTE_DIR || "tools/eval/cassettes";
  mkdirSync(dir, { recursive: true });
  let removed = 0;
  for (const f of readdirSync(dir)) {
    if (f.endsWith(".json")) {
      rmSync(join(dir, f));
      removed += 1;
    }
  }
  console.log(`--fresh: removed ${removed} cassette(s) from ${dir}`);
}

for (const [role, model] of [
  ["brain", env.ANTHROPIC_MODEL_BRAIN],
  ["gate", env.ANTHROPIC_MODEL_CLASSIFIER],
] as const) {
  if (!isPricedModel(model)) {
    console.warn(
      `warning: ${role} model ${model} is not in lib/cost.ts PRICING — its cost will be billed at the fallback (most expensive) rate`,
    );
  }
}

const summary = await runEval({
  db,
  log,
  cases,
  mode,
  brokerageId: args.brokerage ?? env.DEMO_BROKERAGE_ID,
  label: args.label,
  gitSha: gitSha(),
});

if (args.json !== undefined) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  printSummary(summary);
}
await db.$client.end();
const minCacheReadPct =
  args["min-cache-read-pct"] !== undefined ? Number(args["min-cache-read-pct"]) : 0;
const cacheOk = summary.metrics.cache.read_pct >= minCacheReadPct;
if (!cacheOk) {
  console.error(
    `\nFAIL prompt cache: ${summary.metrics.cache.read_pct}% read, below --min-cache-read-pct=${minCacheReadPct}. A cache-boundary regression silently reverts to full price; see agent/prompts.ts.`,
  );
}
process.exit(summary.casesPassed === summary.casesTotal && cacheOk ? 0 : 1);

function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function printSummary(s: Awaited<ReturnType<typeof runEval>>): void {
  console.log(
    `\neval run ${s.runId} — mode=${s.mode} — brain ${env.ANTHROPIC_MODEL_BRAIN} · gate ${env.ANTHROPIC_MODEL_CLASSIFIER} — cases ${s.casesPassed}/${s.casesTotal} passed, turns ${s.turnsPassed}/${s.turnsTotal}`,
  );
  for (const c of s.cases) {
    console.log(`\n${c.passed ? "PASS" : "FAIL"}  ${c.key}`);
    for (const t of c.turns) {
      const status = t.passed ? "ok  " : "FAIL";
      console.log(
        `  ${status} #${t.turnIndex} outcome=${t.outcome} script=${t.replyScript} ${t.latencyMs}ms $${t.costUsd.toFixed(4)}`,
      );
      for (const ch of t.checks.filter((x) => !x.passed)) {
        console.log(
          `       ✗ ${ch.check}: expected ${JSON.stringify(ch.expected)}, got ${JSON.stringify(ch.actual)}`,
        );
      }
      if (!t.passed && t.replyBody) console.log(`       reply: ${t.replyBody.slice(0, 200)}`);
      if (t.guard) {
        console.log(
          `       guard blocked (${t.guard.reason}): prices ${JSON.stringify(t.guard.ungrounded_prices)} sqft ${JSON.stringify(t.guard.ungrounded_sqft)}`,
        );
        console.log(`       draft: ${t.guard.draft.slice(0, 300).replace(/\n+/g, " ")}`);
      }
    }
  }
  const m = s.metrics;
  console.log(
    `\nlatency p50=${m.latency_ms.p50}ms p95=${m.latency_ms.p95}ms max=${m.latency_ms.max}ms · cost $${m.cost_usd_total.toFixed(4)} · brain calls ${m.model_calls_total}`,
  );
  console.log(
    `prompt cache: ${m.cache.read_pct}% read (uncached ${fmtK(m.cache.input_tokens)} · written ${fmtK(m.cache.write_tokens)} · read ${fmtK(m.cache.read_tokens)} tokens)`,
  );
  for (const [lang, b] of Object.entries(m.by_language)) {
    console.log(`  ${lang}: ${b.passed}/${b.turns} turns (${Math.round(b.pass_rate * 100)}%)`);
  }
  if (
    s.mode === "replay" &&
    s.cases.some((c) => c.turns.some((t) => t.outcome === "fallback:outage"))
  ) {
    console.log(
      "\nnote: a fallback:outage in replay mode usually means a cassette miss — the prompt or history changed. Re-run with --mode=record.",
    );
  }
}

function gitSha(): string | undefined {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return undefined;
  }
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (m?.[1]) out[m[1]] = m[2] ?? "";
  }
  return out;
}
