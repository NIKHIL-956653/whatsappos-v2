import type { Language } from "@whatsappos/shared";

/**
 * Grounded rendering (Phase 3, Option B).
 *
 * Until now the model wrote prices and sizes as literal digits and a guard
 * checked them afterwards — hallucination was caught, not prevented. Now the
 * model writes a placeholder — {{listing:DSR-MG2-2BR-002:price}} — and this
 * module substitutes the value from the records the turn's tools actually
 * returned. The model physically cannot state a wrong price: a reference to
 * a listing it never looked up does not resolve, and an unresolved
 * placeholder fails validation instead of reaching the lead.
 *
 * Pure module: no I/O, no model calls. run.ts supplies the records (tool
 * outputs + inventory snapshot) and decides what a failure does (regenerate
 * once, then escalate). The layer-1 numeric guard in post-checks.ts stays on
 * as the backstop behind this.
 */

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** One thing a placeholder may reference: a listing or an off-plan project. */
export interface GroundingRecord {
  kind: "listing" | "project";
  /** UUID as the tool returned it. */
  id: string;
  /** Listing ref_no (e.g. "DSR-MG2-2BR-002"); projects have none. */
  refNo?: string | null;
  /** Listing title or project name. */
  name?: string | null;
  /** Building name when the tool returned one; the numeric guard checks it. */
  building?: string | null;
  /**
   * Area/community exactly as the tool returned it ("Jumeirah Beach
   * Residence"). Phase 4B found the gap: the checker flagged a TRUE "Bahar
   * is in JBR" because no field carried the area — the location was only in
   * the DB, never in the evidence.
   */
  area?: string | null;
  /**
   * Qualitative evidence for the entailment check (Phase 3 layer 2): the
   * listing description, and amenities/parking/furnishing when the tool
   * returned them (get_listing_details does; search rows carry description
   * only). Serialised amenities keep the record JSON-plain.
   */
  description?: string | null;
  amenities?: string | null;
  parkingSpaces?: number | null;
  furnished?: boolean | null;
  /** Listing price, or the project's starting price, in whole AED. */
  priceAed?: number | null;
  sqft?: number | null;
  bedrooms?: string | null;
  bathrooms?: string | null;
}

/**
 * Normalise a tool result into GroundingRecords: `listings[]`
 * (get_matching_listings, search_listings_semantic), a single listing row
 * (get_listing_details, camelCase or snake_case), and off-plan `projects[]`.
 * The superset of what run.ts's listingsFromToolOutput collected for the
 * numeric guard; PR 2 derives that guard's sets from these records.
 */
export function groundingRecordsFromToolOutput(out: unknown): GroundingRecord[] {
  if (!out || typeof out !== "object") return [];
  const o = out as Record<string, unknown>;
  const num = (v: unknown): number | null => {
    if (v == null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const str = (v: unknown): string | null => (v == null ? null : String(v));
  const fromListing = (l: Record<string, unknown>): GroundingRecord | null => {
    if (l.id == null) return null;
    return {
      kind: "listing",
      id: String(l.id),
      refNo: str(l.ref_no ?? l.refNo),
      name: str(l.title),
      building: str(l.building),
      area: str(l.area),
      description: str(l.description),
      amenities: l.amenities == null ? null : JSON.stringify(l.amenities),
      parkingSpaces: num(l.parking_spaces ?? l.parkingSpaces),
      furnished: typeof l.furnished === "boolean" ? l.furnished : null,
      priceAed: num(l.priceAed ?? l.price_aed),
      sqft: num(l.sqft),
      bedrooms: str(l.bedrooms),
      bathrooms: str(l.bathrooms),
    };
  };
  const result: GroundingRecord[] = [];
  if (Array.isArray(o.listings)) {
    for (const l of o.listings) {
      const g = l && typeof l === "object" ? fromListing(l as Record<string, unknown>) : null;
      if (g) result.push(g);
    }
  } else if (o.id != null && (o.priceAed !== undefined || o.price_aed !== undefined)) {
    const g = fromListing(o);
    if (g) result.push(g);
  }
  if (Array.isArray(o.projects)) {
    for (const p of o.projects) {
      if (!p || typeof p !== "object") continue;
      const pr = p as Record<string, unknown>;
      if (pr.id == null) continue;
      result.push({
        kind: "project",
        id: String(pr.id),
        refNo: null,
        name: str(pr.project_name ?? pr.projectName),
        building: str(pr.project_name ?? pr.projectName),
        area: str(pr.area),
        priceAed: num(pr.starting_price_aed ?? pr.startingPriceAed),
        sqft: null,
        bedrooms: str(pr.bedroom_options ?? pr.bedroomOptions),
        bathrooms: null,
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Placeholder grammar
// ---------------------------------------------------------------------------

/**
 * {{listing:<key>:<field>}} / {{project:<key>:<field>}} — <key> is the
 * record's id or ref_no exactly as a tool returned it (ref matching ignores
 * case); names and titles are NOT keys, they are ambiguous. Whitespace
 * around separators is tolerated: the model under-specifies format more
 * often than it invents listings.
 */
export const PLACEHOLDER_RE =
  /\{\{\s*(listing|project)\s*:\s*([^:{}]+?)\s*:\s*([A-Za-z_]+)\s*\}\}/g;

const LISTING_FIELDS = ["price", "sqft", "bedrooms", "bathrooms", "name", "ref"] as const;
const PROJECT_FIELDS = ["starting_price", "name"] as const;
export type ListingField = (typeof LISTING_FIELDS)[number];
export type ProjectField = (typeof PROJECT_FIELDS)[number];

export interface ResolvedPlaceholder {
  raw: string;
  kind: "listing" | "project";
  recordId: string;
  field: string;
  value: string;
}

export interface UnresolvedPlaceholder {
  raw: string;
  reason: "unknown_ref" | "unknown_field" | "missing_value" | "stray_braces";
  /** What the model should fix, fed back on the regeneration attempt. */
  hint: string;
}

export interface RenderResult {
  /** Text with every resolvable placeholder substituted. */
  body: string;
  resolved: ResolvedPlaceholder[];
  unresolved: UnresolvedPlaceholder[];
  /** ids of the records actually used — feeds grounded_listing_ids exactly. */
  usedRecordIds: string[];
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

/**
 * Western digits with comma grouping in every language — the Dubai market
 * convention (the pilot's own Arabic replies wrote "2,700,000 درهم"), and it
 * keeps the eval parser's job easy. Currency goes where the language puts
 * it: "AED 2,700,000" in English and Hindi, "درهم" after the number in
 * Arabic.
 */
export function formatAed(value: number, language: Language): string {
  const n = Math.round(value).toLocaleString("en-US");
  return language === "ar" ? bidiIsolate(`${n} درهم`) : `AED ${n}`;
}

export function formatSqft(value: number, language: Language): string {
  const n = Math.round(value).toLocaleString("en-US");
  if (language === "ar") return bidiIsolate(`${n} قدم مربع`);
  return `${n} sqft`;
}

/**
 * Wrap a number-bearing run in FIRST STRONG ISOLATE … POP DIRECTIONAL
 * ISOLATE so RTL text can't visually reorder "1,410 قدم مربع" around
 * neighbouring Arabic (§7c). Invisible characters; WhatsApp renders them
 * correctly and the eval's numeric parser reads through them (tested).
 */
export function bidiIsolate(text: string): string {
  return `⁨${text}⁩`;
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------

/**
 * Substitute every placeholder in `text` from `records`. When two records
 * share a key (the same listing from two tool calls), the LAST one wins —
 * the most recent fetch is the freshest. Unresolved placeholders are left
 * in the body verbatim; the caller must treat a non-empty `unresolved` as a
 * validation failure, never send the body.
 */
export function renderGroundedReply(
  text: string,
  records: readonly GroundingRecord[],
  language: Language,
): RenderResult {
  // Key → record, last write wins.
  const byKey = new Map<string, GroundingRecord>();
  for (const r of records) {
    byKey.set(`${r.kind}\u0000${r.id.toLowerCase()}`, r);
    if (r.refNo) byKey.set(`${r.kind}\u0000${r.refNo.toLowerCase()}`, r);
  }

  const resolved: ResolvedPlaceholder[] = [];
  const unresolved: UnresolvedPlaceholder[] = [];
  const used = new Set<string>();

  const body = text.replace(
    PLACEHOLDER_RE,
    (raw, kindRaw: string, keyRaw: string, fieldRaw: string) => {
      const kind = kindRaw as "listing" | "project";
      const field = fieldRaw.toLowerCase();
      const record = byKey.get(`${kind}\u0000${keyRaw.toLowerCase()}`);
      if (!record) {
        unresolved.push({
          raw,
          reason: "unknown_ref",
          hint: `${raw}: no ${kind} with id or ref "${keyRaw}" was returned by this turn's tools. Reference only ids/refs from tool results.`,
        });
        return raw;
      }
      const fields: readonly string[] = kind === "listing" ? LISTING_FIELDS : PROJECT_FIELDS;
      if (!fields.includes(field)) {
        unresolved.push({
          raw,
          reason: "unknown_field",
          hint: `${raw}: "${field}" is not a field. ${kind} fields: ${fields.join(", ")}.`,
        });
        return raw;
      }
      const value = fieldValue(record, field, language);
      if (value === null) {
        unresolved.push({
          raw,
          reason: "missing_value",
          hint: `${raw}: that record has no ${field}. State only what the tool returned.`,
        });
        return raw;
      }
      resolved.push({ raw, kind, recordId: record.id, field, value });
      used.add(record.id);
      return value;
    },
  );

  // Anything brace-like left over that the grammar didn't match is a
  // malformed attempt ("{{price}}", "{{listing:MG2}}") — same failure class.
  for (const m of body.matchAll(/\{\{[^{}]*\}\}|\{\{|\}\}/g)) {
    if (unresolved.some((u) => m[0].includes(u.raw) || u.raw.includes(m[0]))) continue;
    unresolved.push({
      raw: m[0],
      reason: "stray_braces",
      hint: `"${m[0]}" is not a valid placeholder. Format: {{listing:<id or ref from a tool result>:price|sqft|bedrooms|bathrooms|name|ref}} or {{project:<id>:starting_price|name}}.`,
    });
  }

  return { body, resolved, unresolved, usedRecordIds: [...used] };
}

function fieldValue(r: GroundingRecord, field: string, language: Language): string | null {
  switch (field) {
    case "price":
    case "starting_price":
      return r.priceAed == null ? null : formatAed(r.priceAed, language);
    case "sqft":
      return r.sqft == null ? null : formatSqft(r.sqft, language);
    case "bedrooms":
      return r.bedrooms ?? null;
    case "bathrooms":
      return r.bathrooms ?? null;
    case "name":
      return r.name ?? null;
    case "ref":
      return r.refNo ?? null;
    default:
      return null;
  }
}
