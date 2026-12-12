import type Database from "better-sqlite3";
import type { NextApiResponse } from "next";
import { setReadCacheHeaders } from "@/lib/cache-headers";
import { columnExists, getMetaStatus, getOverviewStatus, tableExists } from "@/lib/db";
import { sanitizeIdentifier } from "@/lib/gene-query";

export function escapeMdCell(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  const s = String(value)
    .replace(/\r?\n+/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
  return s === "" ? "—" : s;
}

export function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function fmtInt(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

export function fmtNum(n: number | null | undefined, digits = 3): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  const abs = Math.abs(n);
  if (abs < 1e-3 || abs >= 1e5) return n.toExponential(2);
  return Number(n.toFixed(digits)).toString();
}

export function fmtPval(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  if (n === 0) return "0";
  if (n < 1e-3) return n.toExponential(2);
  if (n >= 0.9995) return "1";
  return Number(n.toPrecision(3)).toString();
}

export function fmtCellValue(value: unknown, colName?: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    const lc = (colName ?? "").toLowerCase();
    if (
      lc === "p" ||
      lc.includes("pval") ||
      lc.includes("p_val") ||
      lc.includes("padj") ||
      lc.includes("fdr") ||
      lc.includes("qval") ||
      lc.startsWith("q_")
    ) {
      return fmtPval(value);
    }
    return fmtNum(value);
  }
  const str = String(value);
  return escapeMdCell(str.length > 120 ? truncateText(str, 120) : str);
}

export function mdTable(
  headers: string[],
  rows: string[][],
  align?: Array<"left" | "right">,
): string {
  if (headers.length === 0) return "";
  const sep = headers.map((_, i) => (align?.[i] === "right" ? "---:" : "---"));
  const lines = [
    `| ${headers.map((h) => escapeMdCell(h)).join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...rows.map((r) => `| ${headers.map((_, i) => escapeMdCell(r[i] ?? "")).join(" | ")} |`),
  ];
  return lines.join("\n");
}

export function sendMarkdown(
  res: NextApiResponse,
  markdown: string,
  status = 200,
): void {
  if (status >= 200 && status < 300) {
    setReadCacheHeaders(res);
  }
  res.setHeader("Content-Type", "text/markdown; charset=utf-8");
  res.setHeader("Vary", "Accept");
  res.status(status).send(markdown.endsWith("\n") ? markdown : `${markdown}\n`);
}

export interface DbStatusSummary {
  buildUuid: string | null;
  builtAt: string | null;
  meta: { attached: boolean; stale: boolean; builtAt: string | null };
  overview: {
    attached: boolean;
    stale: boolean;
    builtAt: string | null;
    allDestinations: boolean;
  };
}

export function readDbStatus(db: Database.Database): DbStatusSummary {
  let buildUuid: string | null = null;
  let builtAt: string | null = null;
  if (tableExists(db, "build_info")) {
    try {
      const rows = db
        .prepare("SELECT key, value FROM build_info")
        .all() as Array<{ key: string; value: string }>;
      for (const r of rows) {
        if (r.key === "build_uuid") buildUuid = r.value;
        if (r.key === "built_at") builtAt = r.value;
      }
    } catch {
      /* ignore */
    }
  }
  const meta = getMetaStatus();
  const overview = getOverviewStatus();
  let allDestinations = false;
  if (overview.attached && tableExists(db, "overview_matrix_info", "overview")) {
    try {
      const row = db
        .prepare(
          "SELECT value FROM overview.overview_matrix_info WHERE key = 'all_destinations'",
        )
        .get() as { value: string } | undefined;
      allDestinations = row?.value === "1" || row?.value === "true";
    } catch {
      /* ignore */
    }
  }
  return {
    buildUuid,
    builtAt,
    meta,
    overview: { ...overview, allDestinations },
  };
}

export function formatDbBanner(status: DbStatusSummary): string {
  const parts: string[] = [];
  if (status.builtAt) parts.push(`main DB built ${status.builtAt}`);
  if (status.buildUuid) parts.push(`uuid \`${status.buildUuid.slice(0, 8)}\``);
  const metaLabel = status.meta.attached
    ? status.meta.stale
      ? "meta: STALE"
      : "meta: ok"
    : "meta: absent";
  const ovLabel = status.overview.attached
    ? status.overview.stale
      ? "overview: STALE"
      : status.overview.allDestinations
        ? "overview: ok (all-destinations preview)"
        : "overview: ok (prod-only)"
    : "overview: absent";
  parts.push(metaLabel, ovLabel);
  return `> ${parts.join(" · ")}`;
}

// Per-connection row-count cache (automatically invalidated on DB inode swap).
const tableRowCountCache = new WeakMap<object, Map<string, number>>();

export function getTableRowCount(
  db: Database.Database,
  tableName: string,
): number {
  let map = tableRowCountCache.get(db);
  if (!map) {
    map = new Map<string, number>();
    tableRowCountCache.set(db, map);
  }
  const cached = map.get(tableName);
  if (cached !== undefined) return cached;
  const safe = sanitizeIdentifier(tableName);
  if (!tableExists(db, safe)) {
    map.set(tableName, 0);
    return 0;
  }
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM "${safe}"`)
    .get() as { n: number };
  map.set(tableName, row.n);
  return row.n;
}

export interface ResolvedGene {
  id: number;
  humanSymbol: string | null;
  mouseSymbols: string | null;
  kind: string | null;
  description: string | null;
}

export function resolveGeneSymbol(
  db: Database.Database,
  rawQuery: string,
): ResolvedGene | null {
  const sym = rawQuery.trim();
  if (!sym || !tableExists(db, "central_gene")) return null;

  const hasKind = columnExists(db, "central_gene", "kind");
  const hasDesc = columnExists(db, "central_gene", "description");
  const selectCols = [
    "id",
    "human_symbol",
    "mouse_symbols",
    hasKind ? "kind" : "NULL AS kind",
    hasDesc ? "description" : "NULL AS description",
  ].join(", ");

  const mapRow = (
    r:
      | {
          id: number;
          human_symbol: string | null;
          mouse_symbols: string | null;
          kind: string | null;
          description: string | null;
        }
      | undefined,
  ): ResolvedGene | null =>
    r
      ? {
          id: r.id,
          humanSymbol: r.human_symbol,
          mouseSymbols: r.mouse_symbols,
          kind: r.kind,
          description: r.description,
        }
      : null;

  // 1. Exact case-insensitive match on human_symbol
  const humanExact = db
    .prepare(
      `SELECT ${selectCols} FROM central_gene WHERE human_symbol = ? COLLATE NOCASE LIMIT 1`,
    )
    .get(sym) as Parameters<typeof mapRow>[0];
  if (humanExact) return mapRow(humanExact);

  // 2. Exact case-insensitive match in extra_mouse_symbols
  if (tableExists(db, "extra_mouse_symbols")) {
    const mouseExact = db
      .prepare(
        `SELECT ${selectCols} FROM central_gene
          WHERE id IN (SELECT central_gene_id FROM extra_mouse_symbols WHERE symbol = ? COLLATE NOCASE)
          LIMIT 1`,
      )
      .get(sym) as Parameters<typeof mapRow>[0];
    if (mouseExact) return mapRow(mouseExact);
  }

  // 3. Exact case-insensitive match on mouse_symbols CSV
  const mouseDirect = db
    .prepare(
      `SELECT ${selectCols} FROM central_gene WHERE mouse_symbols = ? COLLATE NOCASE LIMIT 1`,
    )
    .get(sym) as Parameters<typeof mapRow>[0];
  if (mouseDirect) return mapRow(mouseDirect);

  // 4. Exact case-insensitive match in extra_gene_synonyms
  if (tableExists(db, "extra_gene_synonyms")) {
    const synExact = db
      .prepare(
        `SELECT ${selectCols} FROM central_gene
          WHERE id IN (SELECT central_gene_id FROM extra_gene_synonyms WHERE synonym = ? COLLATE NOCASE)
          LIMIT 1`,
      )
      .get(sym) as Parameters<typeof mapRow>[0];
    if (synExact) return mapRow(synExact);
  }

  return null;
}

export function firstCol(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(",")[0]?.trim();
  if (!first) return null;
  try {
    return sanitizeIdentifier(first);
  } catch {
    return null;
  }
}
