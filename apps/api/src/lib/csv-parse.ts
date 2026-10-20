/**
 * Minimal RFC 4180 CSV parser. Pure TypeScript, no dependencies.
 *
 * Handles:
 *   - Quoted fields with commas inside ("Marina Promenade, Tower 1")
 *   - Escaped quotes within quoted fields ("She said ""hi""")
 *   - BOM (﻿) at the very start
 *   - Both CRLF and LF line endings
 *   - Empty trailing fields
 *   - Trailing newline (with or without)
 *
 * Returns an array of arrays of strings. The caller maps the first row
 * (header) → keys and subsequent rows → records.
 *
 * Why not papaparse: 30KB dep for a one-shot listing-import use case is
 * overkill. The complexity ceiling is low — RFC 4180 covers everything we
 * need for a brokerage's PropSpace/MasterKey export.
 */

export function parseCsv(input: string): string[][] {
  if (input.length === 0) return [];

  // Strip UTF-8 BOM if present.
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        const next = text[i + 1];
        if (next === '"') {
          // Escaped double-quote inside quoted field.
          field += '"';
          i += 2;
          continue;
        }
        // End of quoted field.
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }

    if (ch === ",") {
      row.push(field);
      field = "";
      i += 1;
      continue;
    }

    if (ch === "\r") {
      // Tolerate CR alone as well as CRLF.
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
      if (text[i] === "\n") i += 1;
      continue;
    }

    if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += 1;
      continue;
    }

    field += ch;
    i += 1;
  }

  // Flush the trailing field/row if the file didn't end with a newline.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  // Drop a trailing empty row that originated from a final trailing newline.
  if (rows.length > 0) {
    const last = rows[rows.length - 1];
    if (last && last.length === 1 && last[0] === "") rows.pop();
  }

  return rows;
}

/**
 * Convenience: parse + map header → records. Returns { header, records }
 * where records is an array of {header_key: value} objects. Header keys are
 * lowercased and trimmed; values are kept as-is (callers handle their own
 * trim + cast).
 */
export function parseCsvAsRecords(input: string): {
  header: string[];
  records: Array<Record<string, string>>;
} {
  const rows = parseCsv(input);
  if (rows.length === 0) return { header: [], records: [] };
  const headerRaw = rows[0] ?? [];
  const header = headerRaw.map((h) => h.trim().toLowerCase());
  const records: Array<Record<string, string>> = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row) continue;
    // Skip wholly-empty rows (e.g., trailing whitespace lines).
    if (row.every((c) => c.trim().length === 0)) continue;
    const obj: Record<string, string> = {};
    for (let c = 0; c < header.length; c++) {
      const key = header[c];
      if (!key) continue;
      obj[key] = row[c] ?? "";
    }
    records.push(obj);
  }
  return { header, records };
}
