import {
  type Database,
  conversations,
  evalRuns,
  evalTurnResults,
  leads,
  messages,
  sql,
} from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import { runAgent } from "../agent/run";
import type { TurnTiming } from "../lib/turn-timer";
import { runChecks } from "./checks";
import {
  type CaseSummary,
  type EvalMetrics,
  type GuardBlock,
  type TurnSummary,
  computeMetrics,
} from "./metrics";
import { detectReplyScript } from "./script";
import type { EvalCase } from "./types";

/**
 * live   — real Anthropic calls, nothing recorded (costs money, non-deterministic).
 * record — real calls, every response captured under tools/eval/cassettes.
 * replay — no network; every call served from the cassette. CI mode.
 */
export type EvalMode = "live" | "record" | "replay";

export interface RunEvalOptions {
  db: Database;
  log: Logger;
  cases: EvalCase[];
  mode: EvalMode;
  /** Brokerage whose templates, listings and prompts the cases run against. */
  brokerageId: string;
  label?: string;
  gitSha?: string;
}

export interface EvalRunSummary {
  runId: string;
  mode: EvalMode;
  casesTotal: number;
  casesPassed: number;
  turnsTotal: number;
  turnsPassed: number;
  metrics: EvalMetrics;
  cases: CaseSummary[];
}

/**
 * Run every case through the real agent loop against a real database and
 * write one eval_runs row plus one eval_turn_results row per turn.
 *
 * What is stubbed and what is not:
 *   - Twilio: stubbed via CHAT_DEV_MODE=1 (outbound rows are written, no API call).
 *   - Anthropic: live, recorded, or replayed per `mode` (lib/cassette.ts).
 *   - Clock: pinned if the caller set EVAL_FIXED_NOW (lib/clock.ts).
 *   - Database: real. Each case's lead is deleted and recreated, so the
 *     brokerage's listings/templates are shared state and its leads table
 *     gets eval rows (phones from the case files). Point it at a dev project.
 */
export async function runEval(opts: RunEvalOptions): Promise<EvalRunSummary> {
  const { db, log, cases, mode, brokerageId } = opts;
  const env = getEnv();
  const fixedNow = process.env.EVAL_FIXED_NOW ? new Date(process.env.EVAL_FIXED_NOW) : null;

  const brokerage = (await db.execute<{ id: string }>(
    sql`SELECT id FROM brokerages WHERE id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<{ id: string }>;
  if (!brokerage[0]) throw new Error(`eval: brokerage ${brokerageId} not found`);

  const runInsert = await db
    .insert(evalRuns)
    .values({
      brokerageId,
      gitSha: opts.gitSha ?? null,
      label: opts.label ?? null,
      mode,
      brainModel: env.ANTHROPIC_MODEL_BRAIN,
      classifierModel: env.ANTHROPIC_MODEL_CLASSIFIER,
      fixedNow: fixedNow && !Number.isNaN(fixedNow.getTime()) ? fixedNow : null,
      casesTotal: cases.length,
    })
    .returning({ id: evalRuns.id });
  const runId = runInsert[0]?.id;
  if (!runId) throw new Error("eval: could not insert eval_runs row");

  const restoreEnv = pushEnv({
    CHAT_DEV_MODE: "1",
    ANTHROPIC_CASSETTE_MODE: mode === "live" ? "off" : mode,
  });

  const caseSummaries: CaseSummary[] = [];
  try {
    for (const c of cases) {
      log.info("eval case start", { run_id: runId, case: c.key });
      const { leadId, conversationId } = await seedCase(db, brokerageId, c);
      const turns: TurnSummary[] = [];
      for (let i = 0; i < c.turns.length; i++) {
        const turn = c.turns[i];
        if (!turn) continue;
        const summary = await runTurn({
          db,
          log,
          runId,
          c,
          turnIndex: i,
          inbound: turn.inbound,
          expect: turn.expect,
          leadId,
          conversationId,
        });
        turns.push(summary);
      }
      const passed = turns.every((t) => t.passed);
      caseSummaries.push({ key: c.key, language: c.language, passed, turns });
      log.info("eval case done", { run_id: runId, case: c.key, passed });
    }
  } finally {
    restoreEnv();
  }

  const allTurns = caseSummaries.flatMap((c) => c.turns);
  const metrics = computeMetrics(caseSummaries);
  const summary: EvalRunSummary = {
    runId,
    mode,
    casesTotal: caseSummaries.length,
    casesPassed: caseSummaries.filter((c) => c.passed).length,
    turnsTotal: allTurns.length,
    turnsPassed: allTurns.filter((t) => t.passed).length,
    metrics,
    cases: caseSummaries,
  };

  await db
    .update(evalRuns)
    .set({
      casesTotal: summary.casesTotal,
      casesPassed: summary.casesPassed,
      turnsTotal: summary.turnsTotal,
      turnsPassed: summary.turnsPassed,
      metrics,
      finishedAt: new Date(),
    })
    .where(sql`${evalRuns.id} = ${runId}`);

  return summary;
}

/** Set env vars for the duration of a run; returns a function that puts the old values back. */
function pushEnv(values: Record<string, string>): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(values)) {
    previous.set(k, process.env[k]);
    process.env[k] = v;
  }
  return () => {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

async function seedCase(
  db: Database,
  brokerageId: string,
  c: EvalCase,
): Promise<{ leadId: string; conversationId: string }> {
  // leads → conversations → messages cascade on delete, so this wipes the
  // previous run's history for this phone. leak_events is the one table that
  // references leads/conversations without cascade (leak cron output), so it
  // goes first or the lead delete would fail on a second run.
  await db.execute(
    sql`DELETE FROM leak_events
        WHERE lead_id IN (
          SELECT id FROM leads WHERE brokerage_id = ${brokerageId}::uuid AND phone = ${c.lead.phone}
        )`,
  );
  // audit_log references leads with ON DELETE SET NULL (0021), so the lead
  // delete would succeed but leave null-target rows piling up per rerun —
  // and against a DB predating 0021 it fails outright (the erasure cases are
  // the first eval writers of audit rows). Eval leads are synthetic; their
  // audit history has no retention value.
  await db.execute(
    sql`DELETE FROM audit_log
        WHERE target_lead_id IN (
          SELECT id FROM leads WHERE brokerage_id = ${brokerageId}::uuid AND phone = ${c.lead.phone}
        )`,
  );
  await db.execute(
    sql`DELETE FROM leads WHERE brokerage_id = ${brokerageId}::uuid AND phone = ${c.lead.phone}`,
  );
  const profile = c.lead.profile;
  const leadInsert = await db
    .insert(leads)
    .values({
      brokerageId,
      phone: c.lead.phone,
      source: "eval",
      preferredLanguage: c.lead.preferredLanguage ?? c.language,
      name: profile?.name ?? null,
      budgetMin: profile?.budgetMin !== undefined ? String(profile.budgetMin) : null,
      budgetMax: profile?.budgetMax !== undefined ? String(profile.budgetMax) : null,
      areaPreference: profile?.area ?? null,
      bedrooms: profile?.bedrooms ?? null,
      timeline: profile?.timeline ?? null,
      financing: profile?.financing ?? null,
      qualificationStatus: profile ? (profile.status ?? "qualified") : "new",
    })
    .returning({ id: leads.id });
  const leadId = leadInsert[0]?.id;
  if (!leadId) throw new Error(`eval: lead insert failed for ${c.key}`);

  const convValues: typeof conversations.$inferInsert =
    c.lead.consent === "ai"
      ? {
          brokerageId,
          leadId,
          state: "active",
          currentStep: c.lead.step ?? "qualifying",
          currentHandler: "ai",
          consentChoice: "ai",
          consentGivenAt: new Date(),
        }
      : c.lead.consent === "menu_sent"
        ? {
            // Welcome menu already sent; this turn's inbound is the answer.
            // consentChoice='pending' is what routes consent.ts into its
            // ai/human/stop/substantive switch.
            brokerageId,
            leadId,
            state: "active",
            currentStep: "awaiting_consent",
            currentHandler: "none",
            consentChoice: "pending",
          }
        : {
            brokerageId,
            leadId,
            state: "active",
            currentStep: "awaiting_consent",
            currentHandler: "none",
          };
  const convInsert = await db
    .insert(conversations)
    .values(convValues)
    .returning({ id: conversations.id });
  const conversationId = convInsert[0]?.id;
  if (!conversationId) throw new Error(`eval: conversation insert failed for ${c.key}`);

  // Prior history, stamped into the past (one minute apart, ending an hour
  // ago) so the scripted turns sort after it and the reply lookup is unaffected.
  const history = c.lead.history ?? [];
  if (history.length > 0) {
    const base = Date.now() - 60 * 60 * 1000 - history.length * 60 * 1000;
    await db.insert(messages).values(
      history.map((h, i) => ({
        conversationId,
        direction: h.direction,
        body: h.body,
        languageDetected: h.direction === "inbound" ? (h.language ?? null) : null,
        twilioSid: `eval-history-${conversationId}-${i}`,
        status: "sent" as const,
        sentAt: new Date(base + i * 60 * 1000),
      })),
    );
  }
  return { leadId, conversationId };
}

interface RunTurnArgs {
  db: Database;
  log: Logger;
  runId: string;
  c: EvalCase;
  turnIndex: number;
  inbound: string;
  expect: EvalCase["turns"][number]["expect"];
  leadId: string;
  conversationId: string;
}

async function runTurn(args: RunTurnArgs): Promise<TurnSummary> {
  const { db, log, runId, c, turnIndex, inbound, expect, leadId, conversationId } = args;

  const inserted = await db
    .insert(messages)
    .values({
      conversationId,
      direction: "inbound",
      body: inbound,
      twilioSid: `eval-${runId}-${c.key.replace("/", "-")}-${turnIndex}`,
      status: "sent",
    })
    .returning({ id: messages.id, sentAt: messages.sentAt });
  const inboundRow = inserted[0];
  if (!inboundRow) throw new Error(`eval: inbound insert failed for ${c.key}#${turnIndex}`);

  const costBefore = await costSnapshot(db, conversationId);
  const t0 = performance.now();
  let outcome: string;
  try {
    const result = await runAgent({ db, log, conversationId, messageId: inboundRow.id });
    outcome = "reason" in result ? `${result.kind}:${result.reason}` : result.kind;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    outcome = `threw:${msg.slice(0, 120)}`;
  }
  const latencyMs = Math.round(performance.now() - t0);
  const costAfter = await costSnapshot(db, conversationId);

  // The reply is everything the lead received this turn, in order: every
  // outbound written since the inbound row (sent_at defaults to now() on
  // insert for both). Usually one message; two when the model answered next
  // to a picker (text first, then the buttons or a typed fallback). Checking
  // only the newest message would grade the buttons and miss the answer.
  // Template short-circuits (STOP, consent gate, fallback) land here too; a
  // silent outcome leaves it null. The timestamp goes in as an ISO string:
  // Drizzle's postgres-js driver installs a transparent serializer for
  // timestamptz, so a raw Date inside a sql`` template throws.
  const since = (inboundRow.sentAt ?? new Date(0)).toISOString();
  const replyRows = await db
    .select({ body: messages.body, agentActionJson: messages.agentActionJson })
    .from(messages)
    .where(
      sql`${messages.conversationId} = ${conversationId}
        AND ${messages.direction} = 'outbound'
        AND ${messages.sentAt} >= ${since}::timestamptz`,
    )
    .orderBy(sql`${messages.sentAt} ASC`);
  const bodies = replyRows
    .map((r) => r.body)
    .filter((b): b is string => typeof b === "string" && b.trim().length > 0);
  const replyBody = bodies.length > 0 ? bodies.join("\n\n") : null;
  // Timing and the tool log come from the last message that carries them —
  // the final reply has the whole turn's; text sent ahead of a picker has a
  // partial one, and the picker's own row has none.
  const reply = [...replyRows].reverse().find((r) => r.agentActionJson != null);
  const timing = extractTiming(reply?.agentActionJson);

  const stateRows = (await db.execute(
    sql`SELECT l.opted_out, c.current_handler, m.hallucination_check_result
        FROM leads l
        JOIN conversations c ON c.id = ${conversationId}::uuid
        JOIN messages m ON m.id = ${inboundRow.id}::uuid
        WHERE l.id = ${leadId}::uuid`,
  )) as unknown as Array<{
    opted_out: boolean | null;
    current_handler: string | null;
    hallucination_check_result: string | null;
  }>;
  const leadOptedOut = stateRows[0]?.opted_out === true;
  const escalated = stateRows[0]?.current_handler === "escalated";
  const guard = parseGuard(stateRows[0]?.hallucination_check_result);
  const toolsCalled = extractToolsCalled(reply?.agentActionJson);

  const replyScript = detectReplyScript(replyBody);
  const checks = runChecks(expect, {
    outcome,
    replyBody,
    replyScript,
    leadOptedOut,
    escalated,
    toolsCalled,
    latencyMs,
  });
  const passed = checks.every((ch) => ch.passed);
  const costUsd = round4(costAfter.costUsd - costBefore.costUsd);
  // Brain calls from the timing snapshot when the AI path ran; otherwise the
  // number of cost rows written this turn (classifier-only template paths).
  const modelCalls = timing?.model_calls ?? costAfter.calls - costBefore.calls;

  await db.insert(evalTurnResults).values({
    runId,
    caseKey: c.key,
    language: c.language,
    turnIndex,
    inboundBody: inbound,
    replyBody,
    replyLanguage: replyScript,
    outcome,
    conversationId,
    checks,
    passed,
    latencyMs,
    timing: timing ?? null,
    modelCalls,
    inputTokens: costAfter.inputTokens - costBefore.inputTokens,
    outputTokens: costAfter.outputTokens - costBefore.outputTokens,
    cacheReadTokens: costAfter.cacheReadTokens - costBefore.cacheReadTokens,
    cacheWriteTokens: costAfter.cacheWriteTokens - costBefore.cacheWriteTokens,
    costUsd: costUsd.toFixed(4),
  });

  return {
    turnIndex,
    inbound,
    outcome,
    replyBody,
    replyScript,
    passed,
    latencyMs,
    modelCalls,
    costUsd,
    inputTokens: costAfter.inputTokens - costBefore.inputTokens,
    cacheWriteTokens: costAfter.cacheWriteTokens - costBefore.cacheWriteTokens,
    cacheReadTokens: costAfter.cacheReadTokens - costBefore.cacheReadTokens,
    checks,
    guard,
  };
}

/** The post-check block record run.ts writes to messages.hallucination_check_result. */
function parseGuard(raw: string | null | undefined): GuardBlock | null {
  if (!raw) return null;
  try {
    const g = JSON.parse(raw) as Partial<GuardBlock>;
    return {
      reason: String(g.reason ?? "ungrounded_claim"),
      ungrounded_prices: Array.isArray(g.ungrounded_prices) ? g.ungrounded_prices.map(String) : [],
      ungrounded_sqft: Array.isArray(g.ungrounded_sqft) ? g.ungrounded_sqft.map(String) : [],
      draft: typeof g.draft === "string" ? g.draft : "",
    };
  } catch {
    return null;
  }
}

interface CostSnapshot {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
}

/** Running totals for the conversation; the harness diffs before/after each turn. */
async function costSnapshot(db: Database, conversationId: string): Promise<CostSnapshot> {
  const rows = (await db.execute<Record<string, string | number | null>>(
    sql`SELECT COUNT(*)::int AS calls,
               COALESCE(SUM(anthropic_input_tokens), 0)::bigint AS input_tokens,
               COALESCE(SUM(anthropic_output_tokens), 0)::bigint AS output_tokens,
               COALESCE(SUM(anthropic_cache_read_tokens), 0)::bigint AS cache_read_tokens,
               COALESCE(SUM(anthropic_cache_creation_tokens), 0)::bigint AS cache_write_tokens,
               COALESCE(SUM(anthropic_estimated_usd), 0)::numeric AS cost_usd
        FROM cost_tracking
        WHERE conversation_id = ${conversationId}::uuid`,
  )) as unknown as Array<Record<string, string | number | null>>;
  const r = rows[0] ?? {};
  return {
    calls: Number(r.calls ?? 0),
    inputTokens: Number(r.input_tokens ?? 0),
    outputTokens: Number(r.output_tokens ?? 0),
    cacheReadTokens: Number(r.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
    costUsd: Number(r.cost_usd ?? 0),
  };
}

function extractToolsCalled(agentActionJson: unknown): string[] {
  if (!agentActionJson || typeof agentActionJson !== "object") return [];
  const calls = (agentActionJson as { tool_calls?: unknown }).tool_calls;
  if (!Array.isArray(calls)) return [];
  return calls
    .map((c) => (c && typeof c === "object" ? (c as { tool?: unknown }).tool : undefined))
    .filter((t): t is string => typeof t === "string");
}

function extractTiming(agentActionJson: unknown): TurnTiming | undefined {
  if (!agentActionJson || typeof agentActionJson !== "object") return undefined;
  const timing = (agentActionJson as { timing?: unknown }).timing;
  if (!timing || typeof timing !== "object") return undefined;
  return timing as TurnTiming;
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
