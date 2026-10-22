import { describe, expect, it } from "vitest";
import {
  type GroundingRecord,
  bidiIsolate,
  formatAed,
  formatSqft,
  groundingRecordsFromToolOutput,
  renderGroundedReply,
} from "../src/agent/grounding";
import { extractAreaMentions, extractPriceMentions } from "../src/agent/numeric";

const mg1: GroundingRecord = {
  kind: "listing",
  id: "00000000-0000-0000-0000-0000000001a1",
  refNo: "DSR-MG1-2BR-001",
  name: "Marina Gate 1 — 2 Bedroom",
  priceAed: 2_350_000,
  sqft: 1280,
  bedrooms: "2",
  bathrooms: "2.5",
};
const mg2: GroundingRecord = {
  kind: "listing",
  id: "00000000-0000-0000-0000-0000000001a2",
  refNo: "DSR-MG2-2BR-002",
  name: "Marina Gate 2 — 2 Bedroom (Sea View)",
  priceAed: 2_700_000,
  sqft: 1410,
  bedrooms: "2",
  bathrooms: "3",
};
const proj: GroundingRecord = {
  kind: "project",
  id: "00000000-0000-0000-0000-0000000000p1",
  refNo: null,
  name: "Emaar Beachfront Phase 4",
  priceAed: 1_600_000,
  sqft: null,
  bedrooms: "1-3BR",
  bathrooms: null,
};

describe("renderGroundedReply — the happy path", () => {
  it("substitutes price and sqft by ref, case-insensitively, formatted per language", () => {
    const out = renderGroundedReply(
      "*Marina Gate 2* — {{listing:dsr-mg2-2br-002:price}}, {{listing:DSR-MG2-2BR-002:sqft}}.",
      [mg1, mg2],
      "en",
    );
    expect(out.unresolved).toEqual([]);
    expect(out.body).toBe("*Marina Gate 2* — AED 2,700,000, 1,410 sqft.");
    expect(out.usedRecordIds).toEqual([mg2.id]);
  });

  it("resolves by UUID too, and whitespace inside the braces is tolerated", () => {
    const out = renderGroundedReply(
      "Price: {{ listing : 00000000-0000-0000-0000-0000000001a1 : price }}",
      [mg1],
      "en",
    );
    expect(out.unresolved).toEqual([]);
    expect(out.body).toBe("Price: AED 2,350,000");
  });

  it("renders Arabic with the dirham after the number, bidi-isolated", () => {
    const out = renderGroundedReply(
      "السعر: {{listing:DSR-MG2-2BR-002:price}}، المساحة {{listing:DSR-MG2-2BR-002:sqft}}.",
      [mg2],
      "ar",
    );
    expect(out.unresolved).toEqual([]);
    expect(out.body).toContain("⁨2,700,000 درهم⁩");
    expect(out.body).toContain("⁨1,410 قدم مربع⁩");
  });

  it("the eval/guard numeric parser reads straight through the bidi isolates", () => {
    const ar = renderGroundedReply(
      "السعر {{listing:DSR-MG2-2BR-002:price}} والمساحة {{listing:DSR-MG2-2BR-002:sqft}}",
      [mg2],
      "ar",
    ).body;
    expect(extractPriceMentions(ar).map((m) => m.valueAed)).toEqual([2_700_000]);
    expect(extractAreaMentions(ar).map((m) => m.valueSqft)).toEqual([1410]);
  });

  it("covers every listing field and project starting_price/name", () => {
    const out = renderGroundedReply(
      [
        "{{listing:DSR-MG2-2BR-002:name}} ({{listing:DSR-MG2-2BR-002:ref}}):",
        "{{listing:DSR-MG2-2BR-002:bedrooms}} bed, {{listing:DSR-MG2-2BR-002:bathrooms}} bath.",
        "Off-plan: {{project:00000000-0000-0000-0000-0000000000p1:name}} from {{project:00000000-0000-0000-0000-0000000000p1:starting_price}}.",
      ].join("\n"),
      [mg2, proj],
      "en",
    );
    expect(out.unresolved).toEqual([]);
    expect(out.body).toBe(
      [
        "Marina Gate 2 — 2 Bedroom (Sea View) (DSR-MG2-2BR-002):",
        "2 bed, 3 bath.",
        "Off-plan: Emaar Beachfront Phase 4 from AED 1,600,000.",
      ].join("\n"),
    );
  });

  it("when the same key appears twice, the last record wins (freshest fetch)", () => {
    const stale = { ...mg2, priceAed: 2_650_000 };
    const out = renderGroundedReply("{{listing:DSR-MG2-2BR-002:price}}", [stale, mg2], "en");
    expect(out.body).toBe("AED 2,700,000");
  });
});

describe("renderGroundedReply — failure modes (each one blocks the send)", () => {
  it("a listing the tools never returned does not resolve", () => {
    const out = renderGroundedReply("{{listing:DSR-MG9-9BR-999:price}}", [mg1, mg2], "en");
    expect(out.resolved).toEqual([]);
    expect(out.unresolved).toHaveLength(1);
    expect(out.unresolved[0]).toMatchObject({ reason: "unknown_ref" });
    expect(out.unresolved[0]?.hint).toContain("DSR-MG9-9BR-999");
    // Body keeps the placeholder so nothing invented can leak out.
    expect(out.body).toContain("{{listing:DSR-MG9-9BR-999:price}}");
  });

  it("an unknown field and a missing value are distinct, actionable failures", () => {
    const noSqft = { ...proj };
    const out = renderGroundedReply(
      "{{listing:DSR-MG2-2BR-002:price_aed}} and {{project:00000000-0000-0000-0000-0000000000p1:sqft}}",
      [mg2, noSqft],
      "en",
    );
    expect(out.unresolved.map((u) => u.reason)).toEqual(["unknown_field", "unknown_field"]);
    const missing = renderGroundedReply(
      "{{listing:DSR-MG1-2BR-001:sqft}}",
      [{ ...mg1, sqft: null }],
      "en",
    );
    expect(missing.unresolved.map((u) => u.reason)).toEqual(["missing_value"]);
  });

  it("malformed brace blobs are caught as stray_braces with a format hint", () => {
    const out = renderGroundedReply("The price is {{price}} for {{listing:MG2}}", [mg2], "en");
    expect(out.unresolved.map((u) => u.reason)).toEqual(["stray_braces", "stray_braces"]);
    expect(out.unresolved[0]?.hint).toContain("{{listing:<id or ref from a tool result>");
  });

  it("kind mismatch does not resolve: a project key is not a listing key", () => {
    const out = renderGroundedReply(
      "{{listing:00000000-0000-0000-0000-0000000000p1:price}}",
      [proj],
      "en",
    );
    expect(out.unresolved.map((u) => u.reason)).toEqual(["unknown_ref"]);
  });

  it("plain text with no placeholders passes through untouched", () => {
    const text = "مرحبا! كيف أساعدك اليوم؟";
    const out = renderGroundedReply(text, [mg1], "ar");
    expect(out).toMatchObject({ body: text, resolved: [], unresolved: [], usedRecordIds: [] });
  });
});

describe("formatting", () => {
  it("formatAed / formatSqft per language", () => {
    expect(formatAed(2_700_000, "en")).toBe("AED 2,700,000");
    expect(formatAed(2_700_000, "hi")).toBe("AED 2,700,000");
    expect(formatAed(2_700_000, "ar")).toBe(bidiIsolate("2,700,000 درهم"));
    expect(formatSqft(1410, "en")).toBe("1,410 sqft");
    expect(formatSqft(1410, "ar")).toBe(bidiIsolate("1,410 قدم مربع"));
  });
});

describe("groundingRecordsFromToolOutput", () => {
  it("reads listings[], a bare listing row (snake or camel), and projects[]", () => {
    const list = groundingRecordsFromToolOutput({
      listings: [
        {
          id: "a",
          ref_no: "R-1",
          title: "T1",
          price_aed: 100,
          sqft: 10,
          bedrooms: "2",
          bathrooms: "2",
        },
      ],
    });
    expect(list).toEqual([
      {
        kind: "listing",
        id: "a",
        refNo: "R-1",
        name: "T1",
        building: null,
        area: null,
        description: null,
        amenities: null,
        parkingSpaces: null,
        furnished: null,
        priceAed: 100,
        sqft: 10,
        bedrooms: "2",
        bathrooms: "2",
      },
    ]);
    const single = groundingRecordsFromToolOutput({
      id: "b",
      refNo: "R-2",
      title: "T2",
      priceAed: 200,
      sqft: null,
      bedrooms: null,
      bathrooms: null,
    });
    expect(single[0]).toMatchObject({ kind: "listing", id: "b", refNo: "R-2", priceAed: 200 });
    const projects = groundingRecordsFromToolOutput({
      projects: [
        { id: "p", project_name: "P1", starting_price_aed: "1600000", bedroom_options: "1-3BR" },
      ],
    });
    expect(projects[0]).toMatchObject({
      kind: "project",
      id: "p",
      name: "P1",
      priceAed: 1_600_000,
      bedrooms: "1-3BR",
    });
  });

  it("ignores junk shapes", () => {
    expect(groundingRecordsFromToolOutput(null)).toEqual([]);
    expect(groundingRecordsFromToolOutput("x")).toEqual([]);
    expect(groundingRecordsFromToolOutput({ error: "interactive_disabled" })).toEqual([]);
    expect(groundingRecordsFromToolOutput({ listings: [{ title: "no id" }] })).toEqual([]);
  });
});
