import type Database from "better-sqlite3";
import { tableExists } from "@/lib/db";
import { sanitizeIdentifier } from "@/lib/gene-query";

/**
 * Split a comma-separated metadata field into trimmed, non-empty strings.
 * Returns [] for null/undefined/empty inputs.
 */
export function splitCsv(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parse a JSON-encoded string array (e.g. publication_authors or
 * publication_sspsygene_grants). Returns [] on null or malformed JSON.
 */
export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * Parse a JSON-encoded flat string->string map (e.g. field_labels or
 * column_labels). Returns null on null, malformed JSON, or non-object values.
 */
export function parseJsonRecord(
  raw: string | null | undefined,
): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Parse `field_labels` and `column_labels` from a `data_tables` metadata row.
 */
export function parseTableLabels(meta: {
  field_labels?: string | null;
  column_labels?: string | null;
}): {
  fieldLabels: Record<string, string> | null;
  columnLabels: Record<string, string> | null;
} {
  return {
    fieldLabels: parseJsonRecord(meta.field_labels),
    columnLabels: parseJsonRecord(meta.column_labels),
  };
}

/**
 * Read a `{ key: label }` lookup map from a metadata table (e.g. `assay_types`,
 * `condition_types`, `organism_types`), tolerating missing tables on older DBs.
 */
export function readLabelMap(
  db: Database.Database,
  table: string,
  options?: { orderByKey?: boolean },
): Record<string, string> {
  const safeTable = sanitizeIdentifier(table);
  if (!tableExists(db, safeTable)) return {};
  try {
    const orderClause = options?.orderByKey ? " ORDER BY key ASC" : "";
    const rows = db
      .prepare(`SELECT key, label FROM ${safeTable}${orderClause}`)
      .all() as Array<{ key: string; label: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.label]));
  } catch (err) {
    console.error(`readLabelMap failed for ${safeTable}`, err);
    return {};
  }
}
