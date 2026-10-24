import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCases, parseCase } from "../src/eval/cases";

let dir: string;

const valid = {
  description: "Arabic buyer",
  lead: { phone: "+971500999201", consent: "ai", preferredLanguage: "ar" },
  turns: [
    { inbound: "مرحبا", expect: { outcome: "replied", reply_script: "ar" } },
    { inbound: "توقف", expect: { lead_opted_out: true } },
  ],
};

describe("eval cases", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "wos-eval-cases-"));
    for (const lang of ["en", "ar", "hi"]) mkdirSync(join(dir, lang));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("loads <lang>/<name>.json with the folder as language and the stem in the key", () => {
    writeFileSync(join(dir, "ar", "stop.json"), JSON.stringify(valid));
    writeFileSync(
      join(dir, "en", "hello.json"),
      JSON.stringify({ ...valid, lead: { ...valid.lead, preferredLanguage: undefined } }),
    );
    writeFileSync(join(dir, "en", "notes.txt"), "ignored");
    const cases = loadCases(dir);
    expect(cases.map((c) => c.key)).toEqual(["en/hello", "ar/stop"]);
    expect(cases[1]?.language).toBe("ar");
    expect(cases[1]?.lead.preferredLanguage).toBe("ar");
    expect(cases[0]?.lead.preferredLanguage).toBeUndefined();
    expect(cases[1]?.turns[1]?.expect).toEqual({ lead_opted_out: true });
  });

  it("filters with `only`", () => {
    writeFileSync(join(dir, "ar", "stop.json"), JSON.stringify(valid));
    writeFileSync(join(dir, "en", "hello.json"), JSON.stringify(valid));
    expect(loadCases(dir, ["ar/stop"]).map((c) => c.key)).toEqual(["ar/stop"]);
    expect(loadCases(dir, [])).toHaveLength(2);
  });

  it("names the file in every validation error", () => {
    const bad = (patch: Record<string, unknown>) => () =>
      parseCase({ ...valid, ...patch }, "en/x", "en", "cases/en/x.json");
    expect(bad({ description: "" })).toThrow("cases/en/x.json: description");
    expect(bad({ lead: { phone: "0501234567", consent: "ai" } })).toThrow(
      "lead.phone must be E.164",
    );
    expect(bad({ lead: { phone: "+971501234567", consent: "maybe" } })).toThrow("lead.consent");
    // menu_sent is the awaiting-answer state (consent_choice='pending').
    expect(() =>
      parseCase(
        { ...valid, lead: { ...valid.lead, consent: "menu_sent" } },
        "ar/x",
        "ar",
        "ar/x.json",
      ),
    ).not.toThrow();
    expect(bad({ turns: [] })).toThrow("turns must be a non-empty array");
    expect(bad({ turns: [{ inbound: "hi", expect: {} }] })).toThrow(
      "turns[0].expect has no checks",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { reply_script: "fr" } }] })).toThrow(
      "reply_script must be en | ar | hi",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { max_latency_ms: -1 } }] })).toThrow(
      "max_latency_ms must be a positive number",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { contains: ["ok", 3] } }] })).toThrow(
      "contains must be an array of non-empty strings",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { sqft_include: [0] } }] })).toThrow(
      "sqft_include must be an array of positive numbers",
    );
  });

  it("rejects a misspelt check instead of silently skipping it", () => {
    const withExpect = (expect: Record<string, unknown>) => () =>
      parseCase({ ...valid, turns: [{ inbound: "hi", expect }] }, "en/x", "en", "cases/en/x.json");
    expect(withExpect({ outcome: "replied", price_include: [2700000] })).toThrow(
      'turns[0].expect has unknown check "price_include"',
    );
    expect(withExpect({ prices_include: [2700000], sqft_include: [1410] })).not.toThrow();
  });

  it("parses lead.step and lead.profile, and validates them", () => {
    const withProfile = parseCase(
      {
        ...valid,
        lead: {
          ...valid.lead,
          step: "matching",
          profile: { budgetMax: 2_000_000, area: "Dubai Marina", bedrooms: "2", financing: "cash" },
        },
        turns: [
          {
            inbound: "price?",
            expect: {
              prices_in: [2_700_000],
              tools_called: ["get_listing_details"],
              escalated: false,
            },
          },
        ],
      },
      "en/x",
      "en",
      "cases/en/x.json",
    );
    expect(withProfile.lead.step).toBe("matching");
    expect(withProfile.lead.profile?.budgetMax).toBe(2_000_000);
    expect(withProfile.turns[0]?.expect).toEqual({
      prices_in: [2_700_000],
      tools_called: ["get_listing_details"],
      escalated: false,
    });

    const bad = (patch: Record<string, unknown>) => () =>
      parseCase({ ...valid, ...patch }, "en/x", "en", "cases/en/x.json");
    expect(bad({ lead: { ...valid.lead, step: "dormant" } })).toThrow("lead.step must be");
    expect(bad({ lead: { ...valid.lead, profile: { budgetMax: -1 } } })).toThrow(
      "lead.profile.budgetMax must be a positive number",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { tools_called: ["Get Listings"] } }] })).toThrow(
      "tools_called must be an array of tool names",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { prices_in: ["2M"] } }] })).toThrow(
      "prices_in must be an array of positive numbers",
    );
    expect(bad({ turns: [{ inbound: "hi", expect: { escalated: "yes" } }] })).toThrow(
      "escalated must be a boolean",
    );
  });

  it("parses lead.history and validates it", () => {
    const withHistory = parseCase(
      {
        ...valid,
        lead: {
          ...valid.lead,
          history: [
            { direction: "inbound", body: "hi", language: "en" },
            { direction: "outbound", body: "hello!" },
          ],
        },
      },
      "en/x",
      "en",
      "cases/en/x.json",
    );
    expect(withHistory.lead.history).toEqual([
      { direction: "inbound", body: "hi", language: "en" },
      { direction: "outbound", body: "hello!", language: undefined },
    ]);
    const bad = (patch: Record<string, unknown>) => () =>
      parseCase({ ...valid, ...patch }, "en/x", "en", "cases/en/x.json");
    expect(bad({ lead: { ...valid.lead, history: [{ direction: "system", body: "x" }] } })).toThrow(
      "history[0].direction",
    );
    expect(bad({ lead: { ...valid.lead, history: [{ direction: "inbound", body: "" }] } })).toThrow(
      "history[0].body",
    );
    expect(
      bad({
        lead: { ...valid.lead, history: [{ direction: "inbound", body: "x", language: "fr" }] },
      }),
    ).toThrow("history[0].language");
  });

  it("rejects invalid JSON with the path", () => {
    writeFileSync(join(dir, "hi", "broken.json"), "{ not json");
    expect(() => loadCases(dir)).toThrow(/broken\.json: invalid JSON/);
  });
});
