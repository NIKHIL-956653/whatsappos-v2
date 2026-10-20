import { describe, expect, it } from "vitest";
import { parseCsv, parseCsvAsRecords } from "../src/lib/csv-parse";

/**
 * parseCsv unit tests + parseCsvAsRecords. The DB-touching prepareImport +
 * commitImport are deferred to an integration suite (they require a real
 * Postgres connection). The pure-parser surface is what's most likely to
 * regress when brokers throw real Bayut/PF/PropSpace exports at us.
 */

describe("parseCsv — basics", () => {
  it("parses an empty input as empty rows", () => {
    expect(parseCsv("")).toEqual([]);
  });

  it("parses a single row, no trailing newline", () => {
    expect(parseCsv("a,b,c")).toEqual([["a", "b", "c"]]);
  });

  it("parses a single row with trailing newline", () => {
    expect(parseCsv("a,b,c\n")).toEqual([["a", "b", "c"]]);
  });

  it("parses two rows separated by LF", () => {
    expect(parseCsv("a,b,c\n1,2,3")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("parses two rows separated by CRLF", () => {
    expect(parseCsv("a,b,c\r\n1,2,3\r\n")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("strips a UTF-8 BOM", () => {
    expect(parseCsv("﻿a,b\n1,2")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });

  it("preserves empty trailing fields", () => {
    expect(parseCsv("a,b,c\n1,,")).toEqual([
      ["a", "b", "c"],
      ["1", "", ""],
    ]);
  });
});

describe("parseCsv — quoted fields", () => {
  it("preserves commas inside quoted fields", () => {
    expect(parseCsv('"Marina Promenade, Tower 1",Dubai Marina,2')).toEqual([
      ["Marina Promenade, Tower 1", "Dubai Marina", "2"],
    ]);
  });

  it("handles escaped quotes (RFC 4180 doubled quotes)", () => {
    expect(parseCsv('"She said ""hello"".",rest')).toEqual([['She said "hello".', "rest"]]);
  });

  it("handles newlines inside quoted fields", () => {
    expect(parseCsv('"line1\nline2",b\nx,y')).toEqual([
      ["line1\nline2", "b"],
      ["x", "y"],
    ]);
  });

  it("handles a mix of quoted and unquoted fields", () => {
    expect(parseCsv('a,"b,c",d')).toEqual([["a", "b,c", "d"]]);
  });
});

describe("parseCsvAsRecords", () => {
  it("returns empty when input is empty", () => {
    const r = parseCsvAsRecords("");
    expect(r.header).toEqual([]);
    expect(r.records).toEqual([]);
  });

  it("lowercases + trims headers", () => {
    const r = parseCsvAsRecords("  Title  , AREA \nfoo,bar");
    expect(r.header).toEqual(["title", "area"]);
    expect(r.records).toEqual([{ title: "foo", area: "bar" }]);
  });

  it("preserves value casing and whitespace", () => {
    const r = parseCsvAsRecords("title,area\nMarina Tower,Dubai Marina");
    expect(r.records[0]).toEqual({ title: "Marina Tower", area: "Dubai Marina" });
  });

  it("skips wholly-empty rows", () => {
    const r = parseCsvAsRecords("title,area\na,b\n,\nc,d");
    expect(r.records).toEqual([
      { title: "a", area: "b" },
      { title: "c", area: "d" },
    ]);
  });

  it("missing trailing fields default to empty string", () => {
    // CSV row has 1 field; header has 3.
    const r = parseCsvAsRecords("title,area,bedrooms\njust title");
    expect(r.records[0]).toEqual({ title: "just title", area: "", bedrooms: "" });
  });
});

describe("parseCsv — real-world Bayut-style export shape", () => {
  it("parses a realistic 3-listing export", () => {
    const csv = `title,area,bedrooms,price_aed,transaction,agent_email
"Marina Promenade 2BR, high floor",Dubai Marina,2,3500000,sale,layla@dubaiskyrealty.ae
"JLT 1BR fully furnished",Jumeirah Lake Towers,1,90000,rent,pranav@dubaiskyrealty.ae
"Studio with ""Burj"" view",Downtown Dubai,studio,1500000,sale,
`;
    const r = parseCsvAsRecords(csv);
    expect(r.records).toHaveLength(3);
    expect(r.records[0]?.title).toBe("Marina Promenade 2BR, high floor");
    expect(r.records[2]?.title).toBe('Studio with "Burj" view');
    expect(r.records[2]?.agent_email).toBe("");
  });
});
