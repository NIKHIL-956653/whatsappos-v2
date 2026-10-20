/**
 * Per-turn latency instrumentation (Phase 0).
 *
 * One timer per agent turn. `mark(stage)` records the time since the previous
 * mark, so sequential stages (normalize → pre-checks → caps → agent loop →
 * post-check → send) each get their own number. Model and tool calls inside the
 * agent loop are measured separately via `model()` / `tools()` so the loop's
 * own overhead can be told apart from time spent waiting on Anthropic.
 *
 * Dependency-free on purpose: the clock is injectable for tests, and the
 * output is a plain object that goes into a log line and into
 * messages.agent_action_json, so p50/p95 per stage can be computed from the
 * DB — which is what the Phase 0 baseline and every later comparison need.
 */

export interface TurnTiming {
  /** Milliseconds per sequential stage, in the order they were marked. */
  stages: Record<string, number>;
  model_calls: number;
  /** Wall time spent inside model calls, summed. */
  model_ms: number;
  tool_calls: number;
  /** Wall time spent inside tool dispatch batches, summed (parallel batches count once). */
  tool_ms: number;
  total_ms: number;
}

export interface TurnTimer {
  mark(stage: string): void;
  model<T>(fn: () => Promise<T>): Promise<T>;
  tools<T>(count: number, fn: () => Promise<T>): Promise<T>;
  snapshot(): TurnTiming;
}

const round = (ms: number): number => Math.round(ms * 10) / 10;

export function createTurnTimer(now: () => number = () => performance.now()): TurnTimer {
  const t0 = now();
  let last = t0;
  const stages: Record<string, number> = {};
  let modelCalls = 0;
  let modelMs = 0;
  let toolCalls = 0;
  let toolMs = 0;

  return {
    mark(stage) {
      const n = now();
      stages[stage] = round(n - last);
      last = n;
    },
    async model(fn) {
      const s = now();
      try {
        return await fn();
      } finally {
        modelCalls += 1;
        modelMs += now() - s;
      }
    },
    async tools(count, fn) {
      const s = now();
      try {
        return await fn();
      } finally {
        toolCalls += count;
        toolMs += now() - s;
      }
    },
    snapshot() {
      return {
        stages: { ...stages },
        model_calls: modelCalls,
        model_ms: round(modelMs),
        tool_calls: toolCalls,
        tool_ms: round(toolMs),
        total_ms: round(now() - t0),
      };
    },
  };
}
