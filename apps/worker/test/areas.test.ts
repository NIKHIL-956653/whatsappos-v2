import { describe, expect, it, vi } from "vitest";
import { resolveAreaForSearch } from "../src/lib/areas";

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

// biome-ignore lint/suspicious/noExplicitAny: tiny stub of Database.execute
const dbWith = (fn: (q: string) => unknown): any => ({
  execute: vi.fn(async (query: unknown) => {
    // Drizzle sql`` objects stringify their fragments; join for routing.
    const text = JSON.stringify(query);
    return fn(text);
  }),
});

describe("resolveAreaForSearch (Phase 4)", () => {
  it("returns null for empty input without touching the db", async () => {
    const db = dbWith(() => []);
    expect(await resolveAreaForSearch(db, log, "b1", "")).toBeNull();
    expect(await resolveAreaForSearch(db, log, "b1", null)).toBeNull();
    expect(db.execute).not.toHaveBeenCalled();
  });

  it("maps a resolver hit to its canonical name and method", async () => {
    const db = dbWith(() => [{ canonical: "Jumeirah Beach Residence", method: "exact" }]);
    expect(await resolveAreaForSearch(db, log, "b1", "JBR")).toEqual({
      canonical: "Jumeirah Beach Residence",
      method: "exact",
    });
    const fuzzy = dbWith(() => [{ canonical: "Jumeirah Beach Residence", method: "fuzzy" }]);
    expect((await resolveAreaForSearch(fuzzy, log, "b1", "jumeira beach"))?.method).toBe("fuzzy");
  });

  it("on a miss: logs to area_alias_misses and passes the raw input through", async () => {
    const calls: string[] = [];
    const db = dbWith((q) => {
      calls.push(q);
      return [];
    });
    const out = await resolveAreaForSearch(db, log, "b1", "Atlantis The Royal");
    expect(out).toEqual({ canonical: "Atlantis The Royal", method: "none" });
    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(calls[1]).toContain("area_alias_misses");
  });

  it("fails open: a resolver error means pre-Phase-4 behaviour, not a failed search", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: stub
    const db: any = { execute: vi.fn(async () => Promise.reject(new Error("db down"))) };
    const out = await resolveAreaForSearch(db, log, "b1", "Marina");
    expect(out).toEqual({ canonical: "Marina", method: "none" });
  });
});
