import { describe, expect, it } from "vitest";
import { createTurnTimer } from "../src/lib/turn-timer";

/** Fake clock: each call to `tick(ms)` advances it; `now()` reads it. */
function fakeClock(start = 1000) {
  let t = start;
  return {
    now: () => t,
    tick: (ms: number) => {
      t += ms;
    },
  };
}

describe("createTurnTimer", () => {
  it("measures each sequential stage since the previous mark", () => {
    const clock = fakeClock();
    const timer = createTurnTimer(clock.now);

    clock.tick(120);
    timer.mark("normalize");
    clock.tick(380);
    timer.mark("prechecks");
    clock.tick(5);
    timer.mark("caps");

    expect(timer.snapshot().stages).toEqual({ normalize: 120, prechecks: 380, caps: 5 });
    expect(timer.snapshot().total_ms).toBe(505);
  });

  it("accumulates model-call count and wall time, even when the call throws", async () => {
    const clock = fakeClock();
    const timer = createTurnTimer(clock.now);

    await timer.model(async () => {
      clock.tick(900);
      return "ok";
    });
    await expect(
      timer.model(async () => {
        clock.tick(300);
        throw new Error("429");
      }),
    ).rejects.toThrow("429");

    const snap = timer.snapshot();
    expect(snap.model_calls).toBe(2);
    expect(snap.model_ms).toBe(1200);
  });

  it("counts a parallel tool batch once for time but N for calls", async () => {
    const clock = fakeClock();
    const timer = createTurnTimer(clock.now);

    await timer.tools(3, async () => {
      clock.tick(250); // three tools dispatched in parallel, 250ms wall
    });

    const snap = timer.snapshot();
    expect(snap.tool_calls).toBe(3);
    expect(snap.tool_ms).toBe(250);
  });

  it("snapshot is a copy — later marks don't mutate an earlier snapshot", () => {
    const clock = fakeClock();
    const timer = createTurnTimer(clock.now);
    clock.tick(10);
    timer.mark("a");
    const first = timer.snapshot();
    clock.tick(20);
    timer.mark("b");
    expect(first.stages).toEqual({ a: 10 });
    expect(timer.snapshot().stages).toEqual({ a: 10, b: 20 });
  });

  it("rounds to one decimal place", () => {
    const clock = fakeClock();
    const timer = createTurnTimer(clock.now);
    clock.tick(12.3456);
    timer.mark("x");
    expect(timer.snapshot().stages.x).toBe(12.3);
  });
});
