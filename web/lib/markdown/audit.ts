import type Database from "better-sqlite3";
import { columnExists, tableExists, type DbState } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import {
  parseDisplayColumns,
  parseLinkTablesForDirection,
  sanitizeIdentifier,
} from "@/lib/gene-query";
import { parseTableLabels, splitCsv } from "@/lib/table-metadata";
import {
  firstCol,
  fmtInt,
  formatDbBanner,
  getTableRowCount,
  mdTable,
  readDbStatus,
} from "@/lib/markdown/format";

export type AuditSeverity = "PASS" | "WARN" | "FAIL";

export interface TableAuditResult {
  tableName: string;
  destinations: string[];
  rows: number;
  fieldLabelCoverage: string;
  missingFieldLabels: string[];
  exportOk: boolean;
  inOverviewMatrix: boolean;
  severity: AuditSeverity;
  findings: Array<{ severity: "WARN" | "FAIL"; message: string }>;
}

const fullAuditCache = new WeakMap<object, TableAuditResult[]>();

interface AuditMetaRow {
  table_name: string;
  medium_label: string | null;
  description: string | null;
  display_columns: string;
  link_tables: string | null;
  pvalue_column: string | null;
  fdr_column: string | null;
  effect_column: string | null;
  field_labels: string | null;
  column_labels: string | null;
}

function auditOneTable(
  db: Database.Database,
  meta: AuditMetaRow,
  destinations: Map<string, string[]>,
  exportTables: Set<string>,
  hasExportTable: boolean,
  overviewTables: Set<string>,
): TableAuditResult {
  const safeTable = sanitizeIdentifier(meta.table_name);
  const findings: Array<{ severity: "WARN" | "FAIL"; message: string }> = [];
  const dests = destinations.get(safeTable) ?? [];
  const displayCols = parseDisplayColumns(meta.display_columns);
  const { fieldLabels } = parseTableLabels(meta);

  if (!tableExists(db, safeTable)) {
    findings.push({ severity: "FAIL", message: "SQLite table is missing" });
    return {
      tableName: safeTable,
      destinations: dests,
      rows: 0,
      fieldLabelCoverage: `0/${displayCols.length}`,
      missingFieldLabels: displayCols,
      exportOk: false,
      inOverviewMatrix: overviewTables.has(safeTable),
      severity: "FAIL",
      findings,
    };
  }

  const rows = getTableRowCount(db, safeTable);
  if (rows === 0) {
    findings.push({ severity: "FAIL", message: "0 rows loaded" });
  }
  if (!meta.medium_label || !meta.medium_label.trim()) {
    findings.push({ severity: "WARN", message: "missing mediumLabel" });
  }
  if (!meta.description || !meta.description.trim()) {
    findings.push({ severity: "WARN", message: "missing description" });
  }
  if (tableExists(db, "dataset_destinations") && dests.length === 0) {
    findings.push({ severity: "FAIL", message: "missing deployTo entry in dataset_destinations" });
  }

  // Check fieldLabels coverage
  const missingFieldLabels = displayCols.filter(
    (c) => !(fieldLabels && (fieldLabels[c] || fieldLabels[c.toLowerCase()])),
  );
  if (missingFieldLabels.length > 0) {
    const sample = missingFieldLabels.slice(0, 5).join(", ");
    const more =
      missingFieldLabels.length > 5 ? ` (+${missingFieldLabels.length - 5} more)` : "";
    findings.push({
      severity: "WARN",
      message: `${missingFieldLabels.length}/${displayCols.length} display columns lack fieldLabels: ${sample}${more}`,
    });
  }

  // Check link tables
  for (const dir of ["perturbed", "target"] as const) {
    for (const lt of parseLinkTablesForDirection(meta.link_tables ?? "", dir)) {
      if (!tableExists(db, lt)) {
        findings.push({ severity: "FAIL", message: `missing ${dir} link table ${lt}` });
      } else if (rows > 0) {
        const linked = db
          .prepare(`SELECT COUNT(DISTINCT id) AS n FROM "${lt}"`)
          .get() as { n: number };
        if (linked.n === 0) {
          findings.push({
            severity: "FAIL",
            message: `${dir} link table ${lt} resolved 0 rows`,
          });
        }
      }
    }
  }

  // Check statistical columns
  const checkProbCol = (colRaw: string, label: string) => {
    let safeCol: string;
    try {
      safeCol = sanitizeIdentifier(colRaw);
    } catch {
      findings.push({ severity: "FAIL", message: `invalid ${label} identifier: ${colRaw}` });
      return;
    }
    if (!columnExists(db, safeTable, safeCol)) {
      findings.push({ severity: "FAIL", message: `${label} column ${safeCol} not found in table` });
      return;
    }
    const st = db
      .prepare(
        `SELECT
           SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') THEN 1 ELSE 0 END) AS n_num,
           SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND ("${safeCol}" < 0 OR "${safeCol}" > 1) THEN 1 ELSE 0 END) AS n_bad
         FROM "${safeTable}"`,
      )
      .get() as { n_num: number | null; n_bad: number | null };
    if ((st.n_num ?? 0) === 0 && rows > 0) {
      findings.push({ severity: "FAIL", message: `${label} column ${safeCol} has 0 numeric values` });
    }
    if ((st.n_bad ?? 0) > 0) {
      findings.push({
        severity: "FAIL",
        message: `${label} column ${safeCol} has ${fmtInt(st.n_bad)} values outside [0, 1]`,
      });
    }
  };

  for (const pCol of splitCsv(meta.pvalue_column)) {
    checkProbCol(pCol, "pvalue_column");
  }
  for (const fCol of splitCsv(meta.fdr_column)) {
    checkProbCol(fCol, "fdr_column");
  }

  const effCol = firstCol(meta.effect_column);
  if (effCol) {
    if (!columnExists(db, safeTable, effCol)) {
      findings.push({
        severity: "FAIL",
        message: `effect_column ${effCol} not found in table`,
      });
    } else if (rows > 0) {
      const st = db
        .prepare(
          `SELECT
             SUM(CASE WHEN typeof("${effCol}") IN ('integer','real') THEN 1 ELSE 0 END) AS n_num,
             MIN(CASE WHEN typeof("${effCol}") IN ('integer','real') THEN "${effCol}" END) AS min_v,
             MAX(CASE WHEN typeof("${effCol}") IN ('integer','real') THEN "${effCol}" END) AS max_v
           FROM "${safeTable}"`,
        )
        .get() as { n_num: number | null; min_v: number | null; max_v: number | null };
      if ((st.n_num ?? 0) === 0) {
        findings.push({
          severity: "FAIL",
          message: `effect_column ${effCol} has 0 numeric values`,
        });
      } else if (
        st.n_num !== null &&
        st.n_num > 1 &&
        st.min_v !== null &&
        st.min_v === st.max_v
      ) {
        findings.push({
          severity: "WARN",
          message: `effect_column ${effCol} is constant (${st.min_v})`,
        });
      }
    }
  }

  const exportOk = !hasExportTable || exportTables.has(safeTable);
  if (!exportOk) {
    findings.push({ severity: "WARN", message: "missing entry in export_files" });
  }

  const severity: AuditSeverity = findings.some((f) => f.severity === "FAIL")
    ? "FAIL"
    : findings.some((f) => f.severity === "WARN")
      ? "WARN"
      : "PASS";

  return {
    tableName: safeTable,
    destinations: dests,
    rows,
    fieldLabelCoverage: `${displayCols.length - missingFieldLabels.length}/${displayCols.length}`,
    missingFieldLabels,
    exportOk,
    inOverviewMatrix: overviewTables.has(safeTable),
    severity,
    findings,
  };
}

export function runAudit(
  db: Database.Database,
  singleTable?: string,
): TableAuditResult[] {
  const destinations = loadDestinations(db);
  const hasExportTable =
    tableExists(db, "export_files") && columnExists(db, "export_files", "path");
  const exportTables = new Set<string>();
  if (hasExportTable) {
    for (const r of db
      .prepare("SELECT path FROM export_files WHERE path LIKE 'tables/%'")
      .all() as Array<{ path: string }>) {
      const stem = r.path.replace(/^tables\//, "").replace(/\.(tsv|csv)(\.gz)?$/, "");
      if (stem) exportTables.add(stem);
    }
  }
  const overviewTables = new Set<string>();
  if (tableExists(db, "overview_matrix_summary_columns", "overview")) {
    try {
      for (const r of db
        .prepare("SELECT source_table FROM overview.overview_matrix_summary_columns")
        .all() as Array<{ source_table: string }>) {
        overviewTables.add(r.source_table);
      }
    } catch {
      /* ignore */
    }
  }

  const effectSelect = columnExists(db, "data_tables", "effect_column")
    ? "effect_column"
    : "NULL AS effect_column";

  if (singleTable) {
    const safe = sanitizeIdentifier(singleTable);
    const meta = db
      .prepare(
        `SELECT table_name, medium_label, description, display_columns, link_tables,
                pvalue_column, fdr_column, ${effectSelect}, field_labels, column_labels
           FROM data_tables
          WHERE table_name = ?`,
      )
      .get(safe) as AuditMetaRow | undefined;
    if (!meta) return [];
    return [
      auditOneTable(
        db,
        meta,
        destinations,
        exportTables,
        hasExportTable,
        overviewTables,
      ),
    ];
  }

  const cached = fullAuditCache.get(db);
  if (cached) return cached;

  const metas = db
    .prepare(
      `SELECT table_name, medium_label, description, display_columns, link_tables,
              pvalue_column, fdr_column, ${effectSelect}, field_labels, column_labels
         FROM data_tables
        ORDER BY table_name ASC`,
    )
    .all() as AuditMetaRow[];

  const results = metas.map((m) =>
    auditOneTable(db, m, destinations, exportTables, hasExportTable, overviewTables),
  );
  fullAuditCache.set(db, results);
  return results;
}

export function renderAuditMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
  opts?: { table?: string; problemsOnly?: boolean },
): string {
  const { db } = state;
  const status = readDbStatus(state);
  const results = runAudit(db, opts?.table);

  if (opts?.table && results.length === 0) {
    return `# Psypheno Audit\n\nTable \`${opts.table}\` not found in \`data_tables\`.`;
  }

  const globalFlags: Array<{ severity: "WARN" | "FAIL"; message: string }> = [];
  if (!status.overview.attached) {
    globalFlags.push({
      severity: "WARN",
      message: "overview-matrix DB (`sspsygene-overview.db`) is not attached",
    });
  } else if (status.overview.stale) {
    globalFlags.push({
      severity: "WARN",
      message: "overview-matrix DB is STALE relative to main DB build_uuid",
    });
  }
  if (!status.meta.attached) {
    globalFlags.push({
      severity: "WARN",
      message: "meta-analysis DB (`sspsygene-meta.db`) is not attached",
    });
  } else if (status.meta.stale) {
    globalFlags.push({
      severity: "WARN",
      message: "meta-analysis DB is STALE relative to main DB build_uuid",
    });
  }

  const nPass = results.filter((r) => r.severity === "PASS").length;
  const nWarn = results.filter((r) => r.severity === "WARN").length;
  const nFail = results.filter((r) => r.severity === "FAIL").length;
  const totalRows = results.reduce((acc, r) => acc + r.rows, 0);

  const lines: string[] = [
    opts?.table
      ? `# Psypheno QA Audit: \`${opts.table}\``
      : "# Psypheno Live Data QA Audit",
    "",
    formatDbBanner(status),
    "",
    `**Summary:** ${results.length} table(s) (${fmtInt(totalRows)} rows) — **${nPass} PASS**, **${nWarn} WARN**, **${nFail} FAIL**.`,
  ];

  if (globalFlags.length > 0) {
    lines.push("", "## Global / Derived DB Checks", "");
    for (const f of globalFlags) {
      lines.push(`- **${f.severity}:** ${f.message}`);
    }
  }

  const flagged = results.filter((r) => r.findings.length > 0);
  if (flagged.length > 0) {
    lines.push("", `## Findings (${flagged.length} table(s))`, "");
    for (const r of flagged) {
      for (const f of r.findings) {
        lines.push(`- **${f.severity}** \`${r.tableName}\`: ${f.message}`);
      }
    }
  } else {
    lines.push("", "## Findings", "", "No table-level issues detected.");
  }

  const shown = opts?.problemsOnly ? flagged : results;
  lines.push(
    "",
    `## Table Scorecard (${shown.length} shown)`,
    "",
    mdTable(
      ["Status", "Table", "deployTo", "Rows", "fieldLabels", "Export", "Matrix", "Issues"],
      shown.map((r) => [
        r.severity,
        `\`${r.tableName}\``,
        r.destinations.join(",") || "—",
        fmtInt(r.rows),
        r.fieldLabelCoverage,
        r.exportOk ? "ok" : "MISSING",
        r.inOverviewMatrix ? "yes" : "no",
        r.findings.length > 0 ? String(r.findings.length) : "0",
      ]),
      ["left", "left", "left", "right", "right", "left", "left", "right"],
    ),
  );

  return lines.join("\n");
}
