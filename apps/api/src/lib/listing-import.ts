import { type Database, agents, eq, sql } from "@whatsappos/db";

/**
 * Listing CSV import — validation + transformation.
 *
 * Validates each parsed row, resolves agent_email/agent_phone → agents.id,
 * and detects duplicates against existing listings (skip-with-warning).
 * Returns a structured preview the dashboard renders for the admin to
 * review BEFORE the COMMIT step actually inserts.
 *
 * See ARCHITECTURE.md § Listing CSV import.
 */

export const REQUIRED_HEADERS = ["title", "area", "bedrooms", "price_aed", "transaction"] as const;

export const ROW_LIMIT = 1000;

export const ALLOWED_BEDROOMS = new Set(["studio", "1", "2", "3", "4", "5", "5+"]);

export const ALLOWED_STATUS = new Set(["active", "reserved", "sold", "off_market"]);

export interface PreparedListingRow {
  // 1-indexed row number in the source CSV (header is row 1, data starts row 2).
  csvRow: number;
  values: {
    refNo: string | null;
    title: string;
    area: string;
    building: string | null;
    bedrooms: string;
    bathrooms: number | null;
    sqft: number | null;
    priceAed: number;
    transaction: "sale" | "rent";
    rentPeriod: string | null;
    description: string | null;
    agentId: string | null;
    furnished: boolean;
    parkingSpaces: number | null;
    listingUrl: string | null;
    status: "active" | "reserved" | "sold" | "off_market";
    trakheesiPermit: string | null;
  };
  warnings: string[];
}

export interface ImportPreview {
  /** Rows that pass validation and are NOT duplicates — safe to insert. */
  insertable: PreparedListingRow[];
  /** Rows that match an existing listing on (title, area, bedrooms, price). */
  duplicates: Array<{ csvRow: number; existingId: string; reason: string }>;
  /** Rows with hard validation errors — won't be inserted. */
  errors: Array<{ csvRow: number; reason: string }>;
}

/**
 * Top-level error on the whole CSV (header missing, row cap, etc.).
 * Distinct from per-row errors above. Returned via Result-style union.
 */
export type ImportPrepResult = { ok: true; preview: ImportPreview } | { ok: false; reason: string };

export async function prepareImport(
  db: Database,
  brokerageId: string,
  records: Array<Record<string, string>>,
  header: string[],
): Promise<ImportPrepResult> {
  if (records.length === 0) return { ok: false, reason: "CSV has no data rows." };
  if (records.length > ROW_LIMIT) {
    return {
      ok: false,
      reason: `CSV has ${records.length} rows; the limit per import is ${ROW_LIMIT}.`,
    };
  }
  for (const required of REQUIRED_HEADERS) {
    if (!header.includes(required)) {
      return { ok: false, reason: `CSV is missing required header: "${required}".` };
    }
  }

  // Pre-load this brokerage's agents so we can map agent_email/phone → id
  // without N+1 queries against the DB.
  const agentRows = await db
    .select({ id: agents.id, email: agents.email, phone: agents.phone })
    .from(agents)
    .where(eq(agents.brokerageId, brokerageId));
  const agentByEmail = new Map<string, string>();
  const agentByPhone = new Map<string, string>();
  for (const a of agentRows) {
    if (a.email) agentByEmail.set(a.email.trim().toLowerCase(), a.id);
    if (a.phone) agentByPhone.set(a.phone.trim(), a.id);
  }

  // Pre-load this brokerage's existing listings for dedup. We compare on
  // a synthetic key (title|area|bedrooms|price) — exact match means dup.
  const existingRows = (await db.execute<{
    id: string;
    title: string;
    area: string;
    bedrooms: string;
    price_aed: string;
  }>(
    sql`SELECT id, title, area, bedrooms, price_aed::text
        FROM listings WHERE brokerage_id = ${brokerageId}::uuid`,
  )) as unknown as Array<{
    id: string;
    title: string;
    area: string;
    bedrooms: string;
    price_aed: string;
  }>;
  const existingByKey = new Map<string, string>();
  for (const r of existingRows) {
    existingByKey.set(dedupKey(r.title, r.area, r.bedrooms, Number(r.price_aed)), r.id);
  }

  const preview: ImportPreview = { insertable: [], duplicates: [], errors: [] };

  // Track in-CSV duplicates too — if the same listing appears twice in the
  // CSV, only the first instance is insertable; the second is a dup.
  const seenInThisCsv = new Set<string>();

  for (let i = 0; i < records.length; i++) {
    const csvRow = i + 2; // header row is row 1
    const r = records[i];
    if (!r) continue;
    const prepared = prepareRow(r, csvRow, agentByEmail, agentByPhone);
    if ("error" in prepared) {
      preview.errors.push({ csvRow, reason: prepared.error });
      continue;
    }
    const key = dedupKey(
      prepared.values.title,
      prepared.values.area,
      prepared.values.bedrooms,
      prepared.values.priceAed,
    );
    const existingId = existingByKey.get(key);
    if (existingId) {
      preview.duplicates.push({
        csvRow,
        existingId,
        reason: "matches an existing listing on title + area + bedrooms + price",
      });
      continue;
    }
    if (seenInThisCsv.has(key)) {
      preview.duplicates.push({
        csvRow,
        existingId: "(earlier row in this CSV)",
        reason: "duplicate of an earlier row in this CSV",
      });
      continue;
    }
    seenInThisCsv.add(key);
    preview.insertable.push(prepared);
  }

  return { ok: true, preview };
}

/**
 * Insert all the insertable rows in one transaction. Returns the number
 * inserted. Caller is responsible for showing the import summary.
 */
export async function commitImport(
  db: Database,
  brokerageId: string,
  insertable: PreparedListingRow[],
): Promise<number> {
  if (insertable.length === 0) return 0;
  await db.transaction(async (tx) => {
    for (const row of insertable) {
      const v = row.values;
      await tx.execute(
        sql`INSERT INTO listings (brokerage_id, ref_no, title, area, building, bedrooms,
                                   bathrooms, sqft, price_aed, transaction, rent_period,
                                   description, agent_id, furnished, parking_spaces,
                                   listing_url, status, trakheesi_permit)
            VALUES (${brokerageId}::uuid, ${v.refNo}, ${v.title}, ${v.area}, ${v.building},
                    ${v.bedrooms}, ${v.bathrooms}, ${v.sqft}, ${v.priceAed}, ${v.transaction},
                    ${v.transaction === "rent" ? v.rentPeriod : null}, ${v.description},
                    ${v.agentId ? sql`${v.agentId}::uuid` : null}, ${v.furnished},
                    ${v.parkingSpaces}, ${v.listingUrl}, ${v.status}, ${v.trakheesiPermit})`,
      );
    }
  });
  return insertable.length;
}

function dedupKey(title: string, area: string, bedrooms: string, price: number): string {
  return [
    title.trim().toLowerCase(),
    area.trim().toLowerCase(),
    bedrooms.toLowerCase(),
    price,
  ].join("|");
}

interface PrepareRowError {
  error: string;
}

function prepareRow(
  r: Record<string, string>,
  csvRow: number,
  agentByEmail: Map<string, string>,
  agentByPhone: Map<string, string>,
): PreparedListingRow | PrepareRowError {
  const get = (k: string) => (r[k] ?? "").trim();
  const warnings: string[] = [];

  const title = get("title");
  const area = get("area");
  const bedroomsRaw = get("bedrooms").toLowerCase();
  const priceRaw = get("price_aed");
  const transactionRaw = get("transaction").toLowerCase();

  if (!title) return { error: `row ${csvRow}: title is required` };
  if (!area) return { error: `row ${csvRow}: area is required` };
  if (!bedroomsRaw) return { error: `row ${csvRow}: bedrooms is required` };
  if (!priceRaw) return { error: `row ${csvRow}: price_aed is required` };
  if (!transactionRaw) return { error: `row ${csvRow}: transaction is required` };

  if (!ALLOWED_BEDROOMS.has(bedroomsRaw)) {
    return {
      error: `row ${csvRow}: bedrooms must be one of (studio, 1, 2, 3, 4, 5, 5+); got "${bedroomsRaw}"`,
    };
  }
  if (transactionRaw !== "sale" && transactionRaw !== "rent") {
    return {
      error: `row ${csvRow}: transaction must be "sale" or "rent"; got "${transactionRaw}"`,
    };
  }

  const price = Number(priceRaw.replace(/[, ]/g, ""));
  if (!Number.isFinite(price) || price <= 0) {
    return { error: `row ${csvRow}: price_aed must be a positive number; got "${priceRaw}"` };
  }

  // Optional numerics — warn-and-null on bad input.
  const bathrooms = parseOptionalNumber(get("bathrooms"));
  if (bathrooms === "bad") {
    warnings.push("bathrooms not numeric — set to null");
  }
  const sqft = parseOptionalInt(get("sqft"));
  if (sqft === "bad") {
    warnings.push("sqft not an integer — set to null");
  }
  const parking = parseOptionalInt(get("parking_spaces"));
  if (parking === "bad") {
    warnings.push("parking_spaces not an integer — set to null");
  }

  // Agent resolution: email first, then phone.
  let agentId: string | null = null;
  const email = get("agent_email").toLowerCase();
  const phone = get("agent_phone");
  if (email) {
    agentId = agentByEmail.get(email) ?? null;
    if (!agentId) warnings.push(`agent_email "${email}" matches no agent — set to null`);
  } else if (phone) {
    agentId = agentByPhone.get(phone) ?? null;
    if (!agentId) warnings.push(`agent_phone "${phone}" matches no agent — set to null`);
  }

  // Furnished: parse loose booleans.
  const furnishedRaw = get("furnished").toLowerCase();
  let furnished = false;
  if (furnishedRaw === "true" || furnishedRaw === "yes" || furnishedRaw === "1") furnished = true;
  else if (
    furnishedRaw &&
    furnishedRaw !== "false" &&
    furnishedRaw !== "no" &&
    furnishedRaw !== "0"
  ) {
    warnings.push(`furnished "${furnishedRaw}" not recognized — defaulted to false`);
  }

  // Status with default.
  const statusRaw = get("status").toLowerCase() || "active";
  let status: "active" | "reserved" | "sold" | "off_market" = "active";
  if (ALLOWED_STATUS.has(statusRaw)) {
    status = statusRaw as "active" | "reserved" | "sold" | "off_market";
  } else if (statusRaw !== "active") {
    warnings.push(
      `status "${statusRaw}" not recognized (allowed: active, reserved, sold, off_market) — defaulted to active`,
    );
  }

  return {
    csvRow,
    values: {
      refNo: get("ref_no") || null,
      title,
      area,
      building: get("building") || null,
      bedrooms: bedroomsRaw,
      bathrooms: bathrooms === "bad" ? null : bathrooms,
      sqft: sqft === "bad" ? null : sqft,
      priceAed: price,
      transaction: transactionRaw,
      rentPeriod: transactionRaw === "rent" ? get("rent_period") || null : null,
      description: get("description") || null,
      agentId,
      furnished,
      parkingSpaces: parking === "bad" ? null : parking,
      listingUrl: get("listing_url") || null,
      status,
      trakheesiPermit: get("trakheesi_permit") || null,
    },
    warnings,
  };
}

function parseOptionalNumber(v: string): number | null | "bad" {
  if (!v) return null;
  const n = Number(v.replace(/[, ]/g, ""));
  if (!Number.isFinite(n)) return "bad";
  return n;
}

function parseOptionalInt(v: string): number | null | "bad" {
  const n = parseOptionalNumber(v);
  if (n === null || n === "bad") return n;
  return Math.round(n);
}
