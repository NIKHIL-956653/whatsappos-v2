import { describe, expect, it } from "vitest";
import { CONTEXT_WINDOW, KEEP_RECENT, needsSummaryRefresh } from "../src/agent/summary";

describe("needsSummaryRefresh (Phase 5, F6)", () => {
  it("never refreshes while the whole conversation fits the brain's window", () => {
    for (let n = 0; n <= CONTEXT_WINDOW; n++) expect(needsSummaryRefresh(n, n)).toBe(false);
  });

  it("refreshes once the unsummarised tail would outgrow the window", () => {
    // 21 messages, nothing summarised yet: the oldest is about to fall out of view.
    expect(needsSummaryRefresh(CONTEXT_WINDOW + 1, CONTEXT_WINDOW + 1)).toBe(true);
    // After a refresh the tail is KEEP_RECENT long; nothing due until it grows back.
    expect(needsSummaryRefresh(CONTEXT_WINDOW + 1, KEEP_RECENT)).toBe(false);
    expect(needsSummaryRefresh(40, CONTEXT_WINDOW - 1)).toBe(false);
    expect(needsSummaryRefresh(40, CONTEXT_WINDOW)).toBe(true);
  });

  it("keeps the most recent messages out of the summary", () => {
    expect(KEEP_RECENT).toBeLessThan(CONTEXT_WINDOW);
  });
});
