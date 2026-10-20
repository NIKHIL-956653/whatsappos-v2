import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { Language } from "@whatsappos/shared";
import type { EvalCase, EvalExpectation, EvalLead, EvalTurn } from "./types";

const LANGUAGES: readonly Language[] = ["en", "ar", "hi"];
const SCRIPTS = new Set(["en", "ar", "hi"]);

/**
 * Load every <dir>/<language>/<name>.json as an EvalCase. The folder name is
 * the language; the file stem becomes part of the key. Validation is strict
 * and names the file, because a silently-skipped case is a hole in the gate.
 */
export function loadCases(dir: string, only?: readonly string[]): EvalCase[] {
  const cases: EvalCase[] = [];
  for (const language of LANGUAGES) {
    const langDir = join(dir, language);
    if (!isDir(langDir)) continue;
    for (const file of readdirSync(langDir).sort()) {
      if (extname(file) !== ".json") continue;
      const key = `${language}/${basename(file, ".json")}`;
      if (only && only.length > 0 && !only.includes(key)) continue;
      const path = join(langDir, file);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(path, "utf8"));
      } catch (err) {
        throw new Error(`eval case ${path}: invalid JSON (${(err as Error).message})`);
      }
      cases.push(parseCase(raw, key, language, path));
    }
  }
  return cases;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function parseCase(raw: unknown, key: string, language: Language, path: string): EvalCase {
  const fail = (msg: string): never => {
    throw new Error(`eval case ${path}: ${msg}`);
  };
  if (!raw || typeof raw !== "object") return fail("top level must be an object");
  const c = raw as Record<string, unknown>;

  if (typeof c.description !== "string" || !c.description.trim()) {
    return fail("description must be a non-empty string");
  }

  const lead = c.lead as Record<string, unknown> | undefined;
  if (!lead || typeof lead !== "object") return fail("lead must be an object");
  if (typeof lead.phone !== "string" || !/^\+\d{8,15}$/.test(lead.phone)) {
    return fail("lead.phone must be E.164 like +971500000101");
  }
  if (lead.consent !== "ai" && lead.consent !== "pending") {
    return fail('lead.consent must be "ai" or "pending"');
  }
  if (lead.preferredLanguage !== undefined && !SCRIPTS.has(String(lead.preferredLanguage))) {
    return fail("lead.preferredLanguage must be en | ar | hi");
  }
  const parsedLead: EvalLead = {
    phone: lead.phone,
    consent: lead.consent,
    preferredLanguage: lead.preferredLanguage as Language | undefined,
  };

  if (!Array.isArray(c.turns) || c.turns.length === 0)
    return fail("turns must be a non-empty array");
  const turns: EvalTurn[] = c.turns.map((t, i) => {
    const turn = t as Record<string, unknown>;
    if (!turn || typeof turn !== "object") return fail(`turns[${i}] must be an object`);
    if (typeof turn.inbound !== "string" || !turn.inbound.trim()) {
      return fail(`turns[${i}].inbound must be a non-empty string`);
    }
    const expect = (turn.expect ?? {}) as Record<string, unknown>;
    if (typeof expect !== "object") return fail(`turns[${i}].expect must be an object`);
    const e: EvalExpectation = {};
    if (expect.outcome !== undefined) {
      if (typeof expect.outcome !== "string")
        return fail(`turns[${i}].expect.outcome must be a string`);
      e.outcome = expect.outcome;
    }
    if (expect.reply_script !== undefined) {
      if (!SCRIPTS.has(String(expect.reply_script))) {
        return fail(`turns[${i}].expect.reply_script must be en | ar | hi`);
      }
      e.reply_script = expect.reply_script as EvalExpectation["reply_script"];
    }
    for (const field of ["contains", "not_contains"] as const) {
      const v = expect[field];
      if (v === undefined) continue;
      if (!Array.isArray(v) || !v.every((s) => typeof s === "string" && s.length > 0)) {
        return fail(`turns[${i}].expect.${field} must be an array of non-empty strings`);
      }
      e[field] = v as string[];
    }
    if (expect.lead_opted_out !== undefined) {
      if (typeof expect.lead_opted_out !== "boolean") {
        return fail(`turns[${i}].expect.lead_opted_out must be a boolean`);
      }
      e.lead_opted_out = expect.lead_opted_out;
    }
    if (expect.max_latency_ms !== undefined) {
      if (typeof expect.max_latency_ms !== "number" || expect.max_latency_ms <= 0) {
        return fail(`turns[${i}].expect.max_latency_ms must be a positive number`);
      }
      e.max_latency_ms = expect.max_latency_ms;
    }
    if (Object.keys(e).length === 0) return fail(`turns[${i}].expect has no checks`);
    return { inbound: turn.inbound, expect: e };
  });

  return { key, language, description: c.description, lead: parsedLead, turns };
}
