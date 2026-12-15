import type Database from "better-sqlite3";
import { columnExists, tableExists, type DbState } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import {
  buildOrderByClause,
  parseDisplayColumns,
  parseLinkTablesForDirection,
  pickDefaultSortColumn,
  sanitizeIdentifier,
  type SearchDirection,
} from "@/lib/gene-query";
import {
  firstCol,
  fmtCellValue,
  fmtInt,
  fmtNum,
  fmtPval,
  formatDbBanner,
  mdTable,
  readDbStatus,
  resolveGeneSymbol,
  truncateText,
} from "@/lib/markdown/format";

interface GeneTableMeta {
  table_name: string;
  medium_label: string | null;
  short_label: string | null;
  assay: string | null;
  organism: string | null;
  display_columns: string;
  link_tables: string | null;
  pvalue_column: string | null;
  fdr_column: string | null;
  effect_column: string | null;
}

interface TableHitSummary {
  tableName: string;
  label: string;
  assay: string;
  destinations: string;
  direction: SearchDirection;
  rowCount: number;
  sigCount: number | null;
  minP: number | null;
  minFdr: number | null;
  minEff: number | null;
  maxEff: number | null;
  upCount: number | null;
  downCount: number | null;
  topCols: string[];
  topRows: Array<Record<string, unknown>>;
  sortCol: string | null;
}

function queryTableForGene(
  db: Database.Database,
  meta: GeneTableMeta,
  direction: SearchDirection,
  centralGeneId: number,
  destinations: Map<string, string[]>,
  topLimit: number,
): TableHitSummary | null {
  const linkTables = parseLinkTablesForDirection(meta.link_tables ?? "", direction).filter(
    (lt) => tableExists(db, lt),
  );
  if (linkTables.length === 0) return null;

  const safeTable = sanitizeIdentifier(meta.table_name);
  if (!tableExists(db, safeTable)) return null;

  const unionSql = linkTables
    .map((lt) => `SELECT id FROM "${lt}" WHERE central_gene_id = ?`)
    .join(" UNION ");
  const params = linkTables.map(() => centralGeneId);

  const countRow = db
    .prepare(`SELECT COUNT(*) AS n FROM (${unionSql})`)
    .get(...params) as { n: number };
  if (countRow.n === 0) return null;

  const displayCols = parseDisplayColumns(meta.display_columns);
  const pCol = firstCol(meta.pvalue_column);
  const fCol = firstCol(meta.fdr_column);
  const eCol = firstCol(meta.effect_column);

  const hasP = pCol !== null && columnExists(db, safeTable, pCol);
  const hasF = fCol !== null && columnExists(db, safeTable, fCol);
  const hasE = eCol !== null && columnExists(db, safeTable, eCol);

  const sigCol = hasF ? fCol! : hasP ? pCol! : null;

  const statSql = `
    SELECT
      ${hasP ? `MIN(CASE WHEN typeof(b."${pCol}") IN ('integer','real') THEN b."${pCol}" END)` : "NULL"} AS min_p,
      ${hasF ? `MIN(CASE WHEN typeof(b."${fCol}") IN ('integer','real') THEN b."${fCol}" END)` : "NULL"} AS min_fdr,
      ${sigCol ? `SUM(CASE WHEN typeof(b."${sigCol}") IN ('integer','real') AND b."${sigCol}" < 0.05 THEN 1 ELSE 0 END)` : "NULL"} AS sig_n,
      ${hasE ? `MIN(CASE WHEN typeof(b."${eCol}") IN ('integer','real') THEN b."${eCol}" END)` : "NULL"} AS min_e,
      ${hasE ? `MAX(CASE WHEN typeof(b."${eCol}") IN ('integer','real') THEN b."${eCol}" END)` : "NULL"} AS max_e,
      ${hasE ? `SUM(CASE WHEN typeof(b."${eCol}") IN ('integer','real') AND b."${eCol}" > 0 THEN 1 ELSE 0 END)` : "NULL"} AS up_n,
      ${hasE ? `SUM(CASE WHEN typeof(b."${eCol}") IN ('integer','real') AND b."${eCol}" < 0 THEN 1 ELSE 0 END)` : "NULL"} AS down_n
    FROM "${safeTable}" b
    INNER JOIN (${unionSql}) m ON b.id = m.id
  `;
  const st = db.prepare(statSql).get(...params) as {
    min_p: number | null;
    min_fdr: number | null;
    sig_n: number | null;
    min_e: number | null;
    max_e: number | null;
    up_n: number | null;
    down_n: number | null;
  };

  const sortColRaw = pickDefaultSortColumn({
    fdr_column: meta.fdr_column,
    pvalue_column: meta.pvalue_column,
  });
  const sortCol =
    sortColRaw && displayCols.includes(sortColRaw)
      ? sanitizeIdentifier(sortColRaw)
      : null;
  const orderBy = sortCol
    ? buildOrderByClause({ column: sortCol, mode: "asc", tableAlias: "b" })
    : "";

  const previewCols = displayCols.slice(0, 10);
  const colList = previewCols.map((c) => `b."${c}"`).join(", ");
  const topRows =
    previewCols.length > 0 && topLimit > 0
      ? (db
          .prepare(
            `SELECT ${colList}
               FROM "${safeTable}" b
              INNER JOIN (${unionSql}) m ON b.id = m.id
              ${orderBy}
              LIMIT ?`,
          )
          .all(...params, topLimit) as Array<Record<string, unknown>>)
      : [];

  return {
    tableName: safeTable,
    label: meta.medium_label ?? meta.short_label ?? safeTable,
    assay: meta.assay ?? "—",
    destinations: (destinations.get(safeTable) ?? []).join(",") || "—",
    direction,
    rowCount: countRow.n,
    sigCount: st.sig_n,
    minP: st.min_p,
    minFdr: st.min_fdr,
    minEff: st.min_e,
    maxEff: st.max_e,
    upCount: st.up_n,
    downCount: st.down_n,
    topCols: previewCols,
    topRows,
    sortCol,
  };
}

export function renderGeneMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
  opts: {
    gene: string;
    direction?: "all" | "perturbed" | "target";
    table?: string;
    limit?: number;
  },
): string | null {
  const { db } = state;
  const resolved = resolveGeneSymbol(db, opts.gene);
  if (!resolved) return null;

  const status = readDbStatus(state);
  const direction = opts.direction ?? "all";
  const topLimit = Math.min(Math.max(opts.limit ?? 5, 0), 50);
  const destinations = loadDestinations(db);

  const effectSelect = columnExists(db, "data_tables", "effect_column")
    ? "effect_column"
    : "NULL AS effect_column";

  const whereTable = opts.table ? "WHERE table_name = ?" : "";
  const metas = (
    opts.table
      ? db
          .prepare(
            `SELECT table_name, medium_label, short_label, assay, organism,
                    display_columns, link_tables, pvalue_column, fdr_column, ${effectSelect}
               FROM data_tables ${whereTable}`,
          )
          .all(sanitizeIdentifier(opts.table))
      : db
          .prepare(
            `SELECT table_name, medium_label, short_label, assay, organism,
                    display_columns, link_tables, pvalue_column, fdr_column, ${effectSelect}
               FROM data_tables ORDER BY table_name ASC`,
          )
          .all()
  ) as GeneTableMeta[];

  const displayName = resolved.humanSymbol ?? resolved.mouseSymbols ?? opts.gene;
  const lines: string[] = [
    `# Gene: ${displayName}`,
    "",
    formatDbBanner(status),
    "",
    `- **Central Gene ID:** \`${resolved.id}\` | **Human:** ${resolved.humanSymbol ?? "—"} | **Mouse:** ${resolved.mouseSymbols ?? "—"} | **Kind:** ${resolved.kind ?? "gene"}`,
  ];
  if (resolved.description) {
    lines.push(`- **Summary:** ${truncateText(resolved.description, 320)}`);
  }

  // Overview matrix summary slice for this gene
  if (
    status.overview.attached &&
    tableExists(db, "overview_matrix_summary_cells", "overview")
  ) {
    const ovRows = db
      .prepare(
        `SELECT c.source_table, s.modality_key, s.sig_rule, c.n_sig, c.n_measured, c.best_value
           FROM overview.overview_matrix_summary_cells c
           JOIN overview.overview_matrix_summary_columns s
             ON s.source_table = c.source_table
          WHERE c.central_gene_id = ?
          ORDER BY s.modality_key ASC, c.n_sig DESC, c.source_table ASC`,
      )
      .all(resolved.id) as Array<{
      source_table: string;
      modality_key: string;
      sig_rule: string;
      n_sig: number;
      n_measured: number;
      best_value: number;
    }>;
    if (ovRows.length > 0) {
      lines.push(
        "",
        `## Overview Matrix Summary (${ovRows.length} perturbation tables)`,
        "",
        mdTable(
          ["Modality", "Table", "deployTo", "Sig / Measured", "Rule", "Strongest"],
          ovRows.map((r) => [
            r.modality_key,
            `\`${r.source_table}\``,
            (destinations.get(r.source_table) ?? []).join(",") || "—",
            `${fmtInt(r.n_sig)} / ${fmtInt(r.n_measured)}`,
            r.sig_rule,
            fmtNum(r.best_value, 2),
          ]),
          ["left", "left", "left", "right", "left", "right"],
        ),
      );
    }
  }

  const dirs: SearchDirection[] =
    direction === "all" ? ["perturbed", "target"] : [direction];

  for (const dir of dirs) {
    const hits: TableHitSummary[] = [];
    for (const m of metas) {
      const hit = queryTableForGene(
        db,
        m,
        dir,
        resolved.id,
        destinations,
        topLimit,
      );
      if (hit) hits.push(hit);
    }

    const heading =
      dir === "perturbed"
        ? `## As Perturbed Gene (${hits.length} tables)`
        : `## As Measured / Target Gene (${hits.length} tables)`;

    lines.push("", heading, "");
    if (hits.length === 0) {
      lines.push(`No datasets match \`${displayName}\` in the \`${dir}\` role.`);
      continue;
    }

    lines.push(
      mdTable(
        ["Table", "Assay", "deployTo", "Rows", "< 0.05", "Min p", "Min FDR", "Effect Range", "Up / Down"],
        hits.map((h) => [
          `\`${h.tableName}\``,
          h.assay,
          h.destinations,
          fmtInt(h.rowCount),
          h.sigCount !== null ? fmtInt(h.sigCount) : "—",
          fmtPval(h.minP),
          fmtPval(h.minFdr),
          h.minEff !== null || h.maxEff !== null
            ? `${fmtNum(h.minEff)} .. ${fmtNum(h.maxEff)}`
            : "—",
          h.upCount !== null && h.downCount !== null
            ? `${fmtInt(h.upCount)} / ${fmtInt(h.downCount)}`
            : "—",
        ]),
        ["left", "left", "left", "right", "right", "right", "right", "right", "right"],
      ),
    );

    if (topLimit > 0) {
      for (const h of hits) {
        if (h.topRows.length === 0) continue;
        lines.push(
          "",
          `### \`${h.tableName}\` (${truncateText(h.label, 80)} — ${fmtInt(h.rowCount)} rows, top ${h.topRows.length}${h.sortCol ? ` by \`${h.sortCol}\`` : ""})`,
          "",
          mdTable(
            h.topCols,
            h.topRows.map((row) => h.topCols.map((c) => fmtCellValue(row[c], c))),
          ),
        );
      }
    }
  }

  return lines.join("\n");
}
