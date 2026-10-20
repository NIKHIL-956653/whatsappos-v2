import { afterEach, describe, expect, it, vi } from "vitest";
import { turnNow } from "../src/lib/clock";

describe("turnNow", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns the wall clock when EVAL_FIXED_NOW is unset", () => {
    vi.stubEnv("EVAL_FIXED_NOW", undefined);
    const before = Date.now();
    const now = turnNow().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it("returns the pinned instant when EVAL_FIXED_NOW is a valid ISO date", () => {
    vi.stubEnv("EVAL_FIXED_NOW", "2026-10-20T06:00:00.000Z");
    expect(turnNow().toISOString()).toBe("2026-10-20T06:00:00.000Z");
    expect(turnNow().toISOString()).toBe("2026-10-20T06:00:00.000Z");
  });

  it("ignores an unparseable EVAL_FIXED_NOW instead of throwing", () => {
    vi.stubEnv("EVAL_FIXED_NOW", "not-a-date");
    const before = Date.now();
    expect(turnNow().getTime()).toBeGreaterThanOrEqual(before);
  });
});
