import { describe, expect, it, vi } from "vitest";
import { RRF_K, hybridSearchListings, rrfFuse } from "../src/lib/retrieval";

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  ref_no: `REF-${id}`,
  title: `Listing ${id}`,
  area: "Dubai Marina",
  building: null,
  bedrooms: "2",
  bathrooms: 2,
  sqft: 1000,
  price_aed: 2_000_000,
  transaction: "sale",
  status: "active",
  description: null,
  ...extra,
});

describe("rrfFuse", () => {
  it("a listing both legs agree on outranks either leg's solo top hit", () => {
    // Vector says [a, b], trigram says [b, c]: b appears in both.
    const fused = rrfFuse([
      [{ id: "a" }, { id: "b" }],
      [{ id: "b" }, { id: "c" }],
    ]);
    expect(fused.map((f) => f.id)).toEqual(["b", "a", "c"]);
    expect(fused[0]?.legs).toBe(2);
    expect(fused[0]?.rrf_score).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1));
  });

  it("scores by 1/(k+rank) with ranks starting at 1", () => {
    const fused = rrfFuse([[{ id: "a" }, { id: "b" }, { id: "c" }]], 60);
    expect(fused[0]?.rrf_score).toBeCloseTo(1 / 61);
    expect(fused[1]?.rrf_score).toBeCloseTo(1 / 62);
    expect(fused[2]?.rrf_score).toBeCloseTo(1 / 63);
  });

  it("one empty leg degrades to the other leg's ranking unchanged", () => {
    const fused = rrfFuse([[], [{ id: "x" }, { id: "y" }]]);
    expect(fused.map((f) => f.id)).toEqual(["x", "y"]);
    expect(fused.every((f) => f.legs === 1)).toBe(true);
  });

  it("breaks exact ties deterministically by id", () => {
    // Same rank in parallel legs → identical scores.
    const fused = rrfFuse([[{ id: "zz" }], [{ id: "aa" }]]);
    expect(fused.map((f) => f.id)).toEqual(["aa", "zz"]);
  });

  it("keeps the first-seen row data for duplicates", () => {
    const fused = rrfFuse([
      [{ id: "a", title: "from vector" } as { id: string; title: string }],
      [{ id: "a", title: "from trigram" } as { id: string; title: string }],
    ]);
    expect(fused).toHaveLength(1);
    expect(fused[0]?.title).toBe("from vector");
  });
});

describe("hybridSearchListings", () => {
  // biome-ignore lint/suspicious/noExplicitAny: tiny stub of Database.execute
  const dbWith = (fn: (text: string) => unknown): any => ({
    execute: vi.fn(async (query: unknown) => fn(JSON.stringify(query))),
  });

  it("fuses both legs and reports hybrid with per-leg hit counts", async () => {
    const db = dbWith((text) =>
      text.includes("<=>") ? [row("v1"), row("both")] : [row("both"), row("t1")],
    );
    const out = await hybridSearchListings(db, log, {
      brokerageId: "b1",
      query: "sea view with two parking spots",
      embedFn: async () => [0.1, 0.2],
    });
    expect(out.retrieval).toEqual({ method: "hybrid", vector_hits: 2, trigram_hits: 2 });
    // "both" is in both legs, so it wins over each leg's solo hit.
    expect(out.listings.map((l) => l.id)).toEqual(["both", "v1", "t1"]);
    expect(out.listings[0]?.legs).toBe(2);
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  it("runs trigram-only when the query cannot be embedded, and never throws", async () => {
    const db = dbWith((text) => {
      if (text.includes("<=>")) throw new Error("vector leg must not run without an embedding");
      return [row("t1")];
    });
    const out = await hybridSearchListings(db, log, {
      brokerageId: "b1",
      query: "إطلالة على البحر",
      embedFn: async () => null,
    });
    expect(out.retrieval.method).toBe("trigram_only");
    expect(out.retrieval.vector_hits).toBe(0);
    expect(out.listings.map((l) => l.id)).toEqual(["t1"]);
    expect(db.execute).toHaveBeenCalledTimes(1);
  });

  it("caps the fused result at the limit and normalizes numeric columns", async () => {
    const six = ["a", "b", "c", "d", "e", "f"].map((id) =>
      row(id, { sqft: "1410", price_aed: "2700000" }),
    );
    const db = dbWith(() => six);
    const out = await hybridSearchListings(db, log, {
      brokerageId: "b1",
      query: "anything",
      limit: 5,
      embedFn: async () => [0.5],
    });
    expect(out.listings).toHaveLength(5);
    expect(out.listings[0]?.sqft).toBe(1410);
    expect(out.listings[0]?.priceAed).toBe(2_700_000);
  });
});
