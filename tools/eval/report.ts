/**
 * Compare two eval runs and print a markdown report — the "before vs after"
 * block for a phase PR.
 *
 *   bun run tools/eval/report.ts phase-0-baseline phase-1-complete
 *   bun run tools/eval/report.ts b9d7f2a3-... 8615eb28-...        # run ids work too
 *   bun run tools/eval/report.ts --latest 2                        # the two most recent runs
 *
 * A label resolves to its most recent run. Needs DATABASE_URL (reads only).
 */
import { createDb, sql } from "@whatsappos/db";
import { getEnv } from "@whatsappos/shared";

interface RunRow {
  id: string;
  label: string | null;
  git_sha: string | null;
  mode: string;
  brain_model: string;
  classifier_model: string;
  started_at: string;
  cases_total: number;
  cases_passed: number;
  turns_total: number;
  turns_passed: number;
  metrics: {
    by_language?: Record<string, { turns: number; passed: number; pass_rate: number }>;
    latency_ms?: { p50: number; p95: number; max: number };
    cost_usd_total?: number;
    model_calls_total?: number;
    cache?: { input_tokens: number; write_tokens: number; read_tokens: number; read_pct: number };
  };
}

interface TurnRow {
  case_key: string;
  turn_index: number;
  passed: boolean;
  outcome: string;
  reply_language: string | null;
  latency_ms: number | null;
  cost_usd: string;
  checks: Array<{ check: string; expected: unknown; actual: unknown; passed: boolean }>;
}

const env = getEnv();
const db = createDb({ connectionString: env.DATABASE_URL, max: 1 });

async function resolveRun(ref: string): Promise<RunRow> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(ref);
  const rows = (await db.execute(
    isUuid
      ? sql`SELECT * FROM eval_runs WHERE id = ${ref}::uuid`
      : sql`SELECT * FROM eval_runs WHERE label = ${ref} AND finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
  )) as unknown as RunRow[];
  const row = rows[0];
  if (!row) throw new Error(`no finished eval run matches "${ref}"`);
  return row;
}

async function latestRuns(n: number): Promise<RunRow[]> {
  const rows = (await db.execute(
    sql`SELECT * FROM eval_runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT ${n}`,
  )) as unknown as RunRow[];
  return rows.reverse();
}

async function turnsOf(runId: string): Promise<TurnRow[]> {
  return (await db.execute(
    sql`SELECT case_key, turn_index, passed, outcome, reply_language, latency_ms, cost_usd, checks
        FROM eval_turn_results WHERE run_id = ${runId}::uuid ORDER BY case_key, turn_index`,
  )) as unknown as TurnRow[];
}

const fmt = (n: number | undefined, d = 0): string => (n === undefined ? "—" : n.toFixed(d));
const pct = (r: number | undefined): string => (r === undefined ? "—" : `${Math.round(r * 100)}%`);
const name = (r: RunRow): string => `${r.label ?? "(no label)"} @ ${r.git_sha ?? "?"}`;

const pctOf = (c: RunRow["metrics"]["cache"]): string =>
  c ? `${c.read_pct}%` : "— (not recorded)";

function summaryTable(a: RunRow, b: RunRow): string {
  const langs = Array.from(
    new Set([
      ...Object.keys(a.metrics.by_language ?? {}),
      ...Object.keys(b.metrics.by_language ?? {}),
    ]),
  ).sort();
  const rows: Array<[string, string, string]> = [
    ["mode", a.mode, b.mode],
    ["brain", a.brain_model, b.brain_model],
    ["gate / classifiers", a.classifier_model, b.classifier_model],
    [
      "cases passed",
      `${a.cases_passed} / ${a.cases_total}`,
      `${b.cases_passed} / ${b.cases_total}`,
    ],
    [
      "turns passed",
      `${a.turns_passed} / ${a.turns_total}`,
      `${b.turns_passed} / ${b.turns_total}`,
    ],
    ...langs.map((l): [string, string, string] => [
      `${l} pass rate`,
      pct(a.metrics.by_language?.[l]?.pass_rate),
      pct(b.metrics.by_language?.[l]?.pass_rate),
    ]),
    ["latency p50", `${fmt(a.metrics.latency_ms?.p50)} ms`, `${fmt(b.metrics.latency_ms?.p50)} ms`],
    ["latency p95", `${fmt(a.metrics.latency_ms?.p95)} ms`, `${fmt(b.metrics.latency_ms?.p95)} ms`],
    ["brain calls", fmt(a.metrics.model_calls_total), fmt(b.metrics.model_calls_total)],
    ["prompt cache read", pctOf(a.metrics.cache), pctOf(b.metrics.cache)],
    ["cost (USD)", fmt(a.metrics.cost_usd_total, 4), fmt(b.metrics.cost_usd_total, 4)],
  ];
  const out = [`| | ${name(a)} | ${name(b)} |`, "|---|---|---|"];
  for (const [k, va, vb] of rows) out.push(`| ${k} | ${va} | ${vb} |`);
  return out.join("\n");
}

function turnTable(a: TurnRow[], b: TurnRow[]): string {
  const key = (t: TurnRow) => `${t.case_key}#${t.turn_index}`;
  const bMap = new Map(b.map((t) => [key(t), t]));
  const keys = Array.from(new Set([...a.map(key), ...b.map(key)])).sort();
  const aMap = new Map(a.map((t) => [key(t), t]));
  const mark = (t: TurnRow | undefined) => (t === undefined ? "—" : t.passed ? "✅" : "❌");
  const detail = (t: TurnRow | undefined): string => {
    if (t === undefined) return "";
    const base = `${t.outcome} · ${t.reply_language ?? "none"} · ${fmt(t.latency_ms ?? undefined)} ms`;
    if (t.passed) return base;
    const failed = t.checks
      .filter((c) => !c.passed)
      .map((c) => c.check)
      .join(", ");
    return `${base} · failed: ${failed}`;
  };
  const out = ["| turn | before | after |", "|---|---|---|"];
  for (const k of keys) {
    const ta = aMap.get(k);
    const tb = bMap.get(k);
    const changed = ta && tb && ta.passed !== tb.passed ? " **changed**" : "";
    out.push(`| \`${k}\`${changed} | ${mark(ta)} ${detail(ta)} | ${mark(tb)} ${detail(tb)} |`);
  }
  return out.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let a: RunRow;
  let b: RunRow;
  if (args[0] === "--latest") {
    const n = Number(args[1] ?? 2);
    const runs = await latestRuns(n);
    if (runs.length < 2) throw new Error("need at least two finished runs");
    a = runs[0] as RunRow;
    b = runs[runs.length - 1] as RunRow;
  } else {
    if (args.length < 2) {
      console.error("usage: bun run tools/eval/report.ts <before-label|id> <after-label|id>");
      process.exit(2);
    }
    [a, b] = await Promise.all([resolveRun(args[0] as string), resolveRun(args[1] as string)]);
  }
  const [ta, tb] = await Promise.all([turnsOf(a.id), turnsOf(b.id)]);
  console.log(`## Eval: ${name(a)} → ${name(b)}\n`);
  console.log(summaryTable(a, b));
  console.log("\n### Turns\n");
  console.log(turnTable(ta, tb));
  console.log(`\n_runs ${a.id} → ${b.id}_`);
}

try {
  await main();
} finally {
  await db.$client.end();
}
