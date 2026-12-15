import type Database from "better-sqlite3";
import { columnExists, tableExists, type DbState } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import { parseTags, tagSelectSql, type RawTagColumns } from "@/lib/dataset-tags";
import {
  buildOrderByClause,
  parseDisplayColumns,
  parseLinkTablesForDirection,
  parseSourceColumnsForDirection,
  pickDefaultSortColumn,
  sanitizeIdentifier,
} from "@/lib/gene-query";
import { parseDatasetLinks } from "@/lib/links";
import {
  parseJsonStringArray,
  parseTableLabels,
  splitCsv,
} from "@/lib/table-metadata";
import {
  firstCol,
  fmtCellValue,
  fmtInt,
  fmtNum,
  fmtPval,
  formatDbBanner,
  getTableRowCount,
  mdTable,
  readDbStatus,
  truncateText,
} from "@/lib/markdown/format";

interface CatalogRow extends RawTagColumns {
  table_name: string;
  short_label: string | null;
  medium_label: string | null;
  long_label: string | null;
  description: string | null;
  assay: string | null;
  organism: string | null;
  organism_key: string | null;
  pvalue_column: string | null;
  fdr_column: string | null;
  effect_column: string | null;
  link_tables: string | null;
  publication_first_author: string | null;
  publication_year: number | null;
  publication_doi: string | null;
  publication_sspsygene_grants: string | null;
}

export function renderDatasetsCatalogMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
  opts?: { filter?: string; destination?: string },
): string {
  const { db } = state;
  const status = readDbStatus(state);
  const tagColumns = tagSelectSql((c) => columnExists(db, "data_tables", c));
  const optional = (c: string) =>
    columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;

  const rows = db
    .prepare(
      `SELECT table_name, short_label, medium_label, long_label, description,
              assay, organism, ${optional("organism_key")},
              pvalue_column, fdr_column, ${optional("effect_column")},
              link_tables,
              publication_first_author, publication_year, publication_doi,
              publication_sspsygene_grants, ${tagColumns}
         FROM data_tables
        ORDER BY table_name ASC`,
    )
    .all() as CatalogRow[];

  const destinations = loadDestinations(db);
  const matrixTables = new Set<string>();
  if (
    status.overview.attached &&
    tableExists(db, "overview_matrix_summary_columns", "overview")
  ) {
    try {
      for (const r of db
        .prepare("SELECT source_table FROM overview.overview_matrix_summary_columns")
        .all() as Array<{ source_table: string }>) {
        matrixTables.add(r.source_table);
      }
    } catch {
      /* ignore */
    }
  }

  const filterLc = opts?.filter?.trim().toLowerCase() ?? "";
  const destFilter = opts?.destination?.trim().toLowerCase() ?? "";

  const filtered = rows.filter((r) => {
    const dests = destinations.get(r.table_name) ?? [];
    if (destFilter && !dests.includes(destFilter)) return false;
    if (!filterLc) return true;
    const hay = [
      r.table_name,
      r.medium_label ?? "",
      r.assay ?? "",
      r.organism ?? "",
      r.publication_first_author ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(filterLc);
  });

  let totalRows = 0;
  const tableRows: string[][] = [];
  for (const r of filtered) {
    const n = getTableRowCount(db, r.table_name);
    totalRows += n;
    const dests = destinations.get(r.table_name);
    const destStr = dests ? dests.join(",") : "—";
    const tags = parseTags(r);
    const statsCols = [
      r.effect_column ? `eff:${r.effect_column}` : null,
      r.pvalue_column ? `p:${r.pvalue_column}` : null,
      r.fdr_column ? `fdr:${r.fdr_column}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    tableRows.push([
      `\`${r.table_name}\``,
      truncateText(r.medium_label ?? r.short_label ?? r.table_name, 70),
      destStr,
      r.assay ?? "—",
      splitCsv(r.organism_key).join(",") || "—",
      tags.model_system ?? "—",
      fmtInt(n),
      statsCols || "—",
      matrixTables.has(r.table_name) ? "yes" : "no",
    ]);
  }

  const lines: string[] = [
    "# Psypheno Datasets Catalog",
    "",
    formatDbBanner(status),
    "",
    `Showing **${filtered.length}** of **${rows.length}** loaded tables (**${fmtInt(totalRows)}** total rows).`,
    "Inspect any table in detail with `/api/text/dataset?table=<table_name>` or `/full-datasets?table=<table_name>&format=md`.",
    "",
    mdTable(
      [
        "Table",
        "Title",
        "deployTo",
        "Assay",
        "Species",
        "System",
        "Rows",
        "Stats Columns",
        "Matrix",
      ],
      tableRows,
      [
        "left",
        "left",
        "left",
        "left",
        "left",
        "left",
        "right",
        "left",
        "left",
      ],
    ),
  ];

  return lines.join("\n");
}

interface DetailRow extends RawTagColumns {
  table_name: string;
  short_label: string | null;
  medium_label: string | null;
  long_label: string | null;
  description: string | null;
  source: string | null;
  assay: string | null;
  organism: string | null;
  organism_key: string | null;
  categories: string | null;
  links: string | null;
  display_columns: string;
  scalar_columns: string | null;
  gene_columns: string | null;
  gene_species: string | null;
  link_tables: string | null;
  pvalue_column: string | null;
  fdr_column: string | null;
  effect_column: string | null;
  field_labels: string | null;
  column_labels: string | null;
  publication_title: string | null;
  publication_first_author: string | null;
  publication_last_author: string | null;
  publication_author_count: number | null;
  publication_authors: string | null;
  publication_year: number | null;
  publication_journal: string | null;
  publication_doi: string | null;
  publication_pmid: string | null;
  publication_sspsygene_grants: string | null;
}

interface StatProfile {
  column: string;
  role: string;
  nonNull: number;
  nullCount: number;
  min: number | null;
  max: number | null;
  sig05: number | null;
  posCount: number | null;
  negCount: number | null;
  zeroCount: number | null;
  outOfRange: number | null;
}

function profileNumericColumn(
  db: Database.Database,
  safeTable: string,
  col: string,
  role: "pvalue" | "fdr" | "effect",
): StatProfile | null {
  const safeCol = sanitizeIdentifier(col);
  if (!columnExists(db, safeTable, safeCol)) return null;
  const isProb = role === "pvalue" || role === "fdr";
  const sql = `
    SELECT
      SUM(CASE WHEN "${safeCol}" IS NOT NULL AND typeof("${safeCol}") IN ('integer','real') THEN 1 ELSE 0 END) AS non_null,
      SUM(CASE WHEN "${safeCol}" IS NULL OR typeof("${safeCol}") NOT IN ('integer','real') THEN 1 ELSE 0 END) AS null_count,
      MIN(CASE WHEN typeof("${safeCol}") IN ('integer','real') THEN "${safeCol}" END) AS min_val,
      MAX(CASE WHEN typeof("${safeCol}") IN ('integer','real') THEN "${safeCol}" END) AS max_val,
      ${
        isProb
          ? `SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND "${safeCol}" < 0.05 THEN 1 ELSE 0 END) AS sig05,
             SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND "${safeCol}" = 0 THEN 1 ELSE 0 END) AS zero_count,
             SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND ("${safeCol}" < 0 OR "${safeCol}" > 1) THEN 1 ELSE 0 END) AS out_of_range,
             NULL AS pos_count, NULL AS neg_count`
          : `NULL AS sig05,
             SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND "${safeCol}" = 0 THEN 1 ELSE 0 END) AS zero_count,
             NULL AS out_of_range,
             SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND "${safeCol}" > 0 THEN 1 ELSE 0 END) AS pos_count,
             SUM(CASE WHEN typeof("${safeCol}") IN ('integer','real') AND "${safeCol}" < 0 THEN 1 ELSE 0 END) AS neg_count`
      }
    FROM "${safeTable}"
  `;
  const row = db.prepare(sql).get() as {
    non_null: number | null;
    null_count: number | null;
    min_val: number | null;
    max_val: number | null;
    sig05: number | null;
    zero_count: number | null;
    out_of_range: number | null;
    pos_count: number | null;
    neg_count: number | null;
  };
  return {
    column: safeCol,
    role,
    nonNull: row.non_null ?? 0,
    nullCount: row.null_count ?? 0,
    min: row.min_val,
    max: row.max_val,
    sig05: row.sig05,
    posCount: row.pos_count,
    negCount: row.neg_count,
    zeroCount: row.zero_count,
    outOfRange: row.out_of_range,
  };
}

export function renderDatasetDetailMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
  rawTableName: string,
  opts?: { limit?: number },
): string | null {
  const { db } = state;
  const safeTable = sanitizeIdentifier(rawTableName);
  const tagColumns = tagSelectSql((c) => columnExists(db, "data_tables", c));
  const optional = (c: string) =>
    columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;

  const meta = db
    .prepare(
      `SELECT table_name, short_label, medium_label, long_label, description, source,
              assay, organism, ${optional("organism_key")}, categories, links,
              display_columns, scalar_columns, gene_columns, gene_species, link_tables,
              pvalue_column, fdr_column, ${optional("effect_column")},
              field_labels, column_labels,
              ${optional("publication_title")},
              publication_first_author, publication_last_author,
              publication_author_count, publication_authors,
              publication_year, publication_journal, publication_doi,
              ${optional("publication_pmid")}, publication_sspsygene_grants,
              ${tagColumns}
         FROM data_tables
        WHERE table_name = ?`,
    )
    .get(safeTable) as DetailRow | undefined;

  if (!meta) return null;

  const status = readDbStatus(state);
  const destinations = loadDestinations(db).get(safeTable) ?? [];
  const tags = parseTags(meta);
  const { fieldLabels, columnLabels } = parseTableLabels(meta);
  const displayCols = parseDisplayColumns(meta.display_columns);
  const scalarCols = new Set(splitCsv(meta.scalar_columns));
  const perturbedCols = new Set(
    parseSourceColumnsForDirection(meta.link_tables ?? "", "perturbed"),
  );
  const targetCols = new Set(
    parseSourceColumnsForDirection(meta.link_tables ?? "", "target"),
  );
  const rowCount = getTableRowCount(db, safeTable);

  const lines: string[] = [
    `# Dataset: \`${safeTable}\``,
    "",
    formatDbBanner(status),
    "",
    `- **Title:** ${meta.medium_label ?? meta.short_label ?? safeTable}`,
  ];
  if (meta.long_label) lines.push(`- **Long title:** ${meta.long_label}`);
  lines.push(
    `- **deployTo:** ${destinations.length > 0 ? destinations.join(", ") : "—"}`,
    `- **Rows:** ${fmtInt(rowCount)}`,
    `- **Assay:** ${meta.assay ?? "—"} | **Organism:** ${meta.organism ?? "—"} (${splitCsv(meta.organism_key).join(", ") || "—"})`,
    `- **Tags:** model_system=\`${tags.model_system ?? "—"}\`, experiment_type=\`${tags.experiment_type ?? "—"}\`, stage=\`${tags.stage ?? "—"}\`${tags.stage_detail ? ` (${tags.stage_detail})` : ""}`,
  );
  if (tags.anatomy.length > 0) {
    lines.push(
      `- **Anatomy:** ${tags.anatomy.map((a) => `${a.label} (${a.id})`).join(", ")}`,
    );
  }
  const grants = parseJsonStringArray(meta.publication_sspsygene_grants);
  const pubParts = [
    meta.publication_first_author,
    meta.publication_year ? String(meta.publication_year) : null,
    meta.publication_journal,
    meta.publication_doi ? `doi:${meta.publication_doi}` : null,
    meta.publication_pmid ? `PMID:${meta.publication_pmid}` : null,
  ].filter(Boolean);
  if (meta.publication_title) {
    lines.push(`- **Publication:** ${meta.publication_title} (${pubParts.join(" · ")})`);
  } else if (pubParts.length > 0) {
    lines.push(`- **Publication:** ${pubParts.join(" · ")}`);
  }
  if (grants.length > 0) {
    lines.push(`- **SSPsyGene grants:** ${grants.join(", ")}`);
  }
  if (meta.source) {
    lines.push(`- **Source:** ${meta.source.replace(/\s+/g, " ").trim()}`);
  }
  const links = parseDatasetLinks(meta.links);
  if (links.length > 0) {
    lines.push(
      `- **Links:** ${links.map((l) => `[${l.label ?? l.url}](${l.url})`).join(" · ")}`,
    );
  }
  if (meta.description) {
    lines.push("", "## Description", "", meta.description.replace(/\s+/g, " ").trim());
  }

  // Gene link coverage
  const linkRows: string[][] = [];
  for (const dir of ["perturbed", "target"] as const) {
    for (const lt of parseLinkTablesForDirection(meta.link_tables ?? "", dir)) {
      if (!tableExists(db, lt)) {
        linkRows.push([dir, `\`${lt}\``, "MISSING TABLE", "—"]);
        continue;
      }
      const stat = db
        .prepare(
          `SELECT COUNT(*) AS n_links, COUNT(DISTINCT id) AS n_rows, COUNT(DISTINCT central_gene_id) AS n_genes FROM "${lt}"`,
        )
        .get() as { n_links: number; n_rows: number; n_genes: number };
      const pct = rowCount > 0 ? `${((stat.n_rows / rowCount) * 100).toFixed(1)}%` : "—";
      linkRows.push([
        dir,
        `\`${lt}\``,
        `${fmtInt(stat.n_rows)} / ${fmtInt(rowCount)} (${pct})`,
        fmtInt(stat.n_genes),
      ]);
    }
  }
  if (linkRows.length > 0) {
    lines.push(
      "",
      "## Gene Link Coverage",
      "",
      mdTable(["Direction", "Link Table", "Linked Rows", "Distinct Central Genes"], linkRows, [
        "left",
        "left",
        "right",
        "right",
      ]),
    );
  }

  // Statistical column profile
  const profiles: StatProfile[] = [];
  const effCol = firstCol(meta.effect_column);
  if (effCol) {
    const p = profileNumericColumn(db, safeTable, effCol, "effect");
    if (p) profiles.push(p);
  }
  for (const pCol of splitCsv(meta.pvalue_column)) {
    try {
      const p = profileNumericColumn(db, safeTable, pCol, "pvalue");
      if (p) profiles.push(p);
    } catch {
      /* skip invalid */
    }
  }
  for (const fCol of splitCsv(meta.fdr_column)) {
    try {
      const p = profileNumericColumn(db, safeTable, fCol, "fdr");
      if (p) profiles.push(p);
    } catch {
      /* skip invalid */
    }
  }
  if (profiles.length > 0) {
    lines.push(
      "",
      "## Statistical Summary",
      "",
      mdTable(
        ["Column", "Role", "Non-null", "Null", "Min", "Max", "< 0.05", "Up / Down", "Flags"],
        profiles.map((p) => {
          const flags: string[] = [];
          if (p.nonNull === 0) flags.push("ALL_NULL");
          if (p.outOfRange && p.outOfRange > 0) flags.push(`OUT_OF_RANGE(${p.outOfRange})`);
          if (p.role === "pvalue" && p.zeroCount && p.zeroCount > 0) {
            flags.push(`p==0(${fmtInt(p.zeroCount)})`);
          }
          if (p.min !== null && p.max !== null && p.min === p.max && p.nonNull > 1) {
            flags.push("CONSTANT");
          }
          const fmtStat = p.role === "effect" ? fmtNum : fmtPval;
          return [
            `\`${p.column}\``,
            p.role,
            fmtInt(p.nonNull),
            fmtInt(p.nullCount),
            fmtStat(p.min),
            fmtStat(p.max),
            p.sig05 !== null ? fmtInt(p.sig05) : "—",
            p.posCount !== null && p.negCount !== null
              ? `${fmtInt(p.posCount)} / ${fmtInt(p.negCount)}`
              : "—",
            flags.length > 0 ? flags.join(", ") : "ok",
          ];
        }),
        ["left", "left", "right", "right", "right", "right", "right", "right", "left"],
      ),
    );
  }

  // Overview matrix & export status
  const integrationNotes: string[] = [];
  if (
    status.overview.attached &&
    tableExists(db, "overview_matrix_summary_columns", "overview")
  ) {
    const ovRow = db
      .prepare(
        `SELECT modality_key, base_metric, sig_rule, n_readouts_total
           FROM overview.overview_matrix_summary_columns
          WHERE source_table = ?`,
      )
      .get(safeTable) as
      | {
          modality_key: string;
          base_metric: string;
          sig_rule: string;
          n_readouts_total: number;
        }
      | undefined;
    if (ovRow) {
      const geneStat = db
        .prepare(
          `SELECT COUNT(*) AS n_genes, SUM(CASE WHEN n_sig > 0 THEN 1 ELSE 0 END) AS n_genes_sig
             FROM overview.overview_matrix_summary_cells
            WHERE source_table = ?`,
        )
        .get(safeTable) as { n_genes: number; n_genes_sig: number | null };
      integrationNotes.push(
        `- **Overview matrix:** included in modality \`${ovRow.modality_key}\` (metric \`${ovRow.base_metric}\`, rule \`${ovRow.sig_rule}\`, ${fmtInt(ovRow.n_readouts_total)} readouts, ${fmtInt(geneStat.n_genes)} SSPsyGene panel genes, ${fmtInt(geneStat.n_genes_sig ?? 0)} with >=1 sig hit)`,
      );
    } else {
      integrationNotes.push("- **Overview matrix:** not included");
    }
  }
  if (tableExists(db, "export_files") && columnExists(db, "export_files", "path")) {
    const expRow = db
      .prepare(
        "SELECT path, size FROM export_files WHERE path IN (?, ?) LIMIT 1",
      )
      .get(`tables/${safeTable}.tsv`, `tables/${safeTable}.csv`) as
      | { path: string; size: number | null }
      | undefined;
    if (expRow) {
      const mb =
        expRow.size !== null
          ? `${(expRow.size / (1024 * 1024)).toFixed(2)} MB`
          : "—";
      integrationNotes.push(
        `- **Static export:** \`${expRow.path}\` (${mb})`,
      );
    } else {
      integrationNotes.push("- **Static export:** MISSING in `export_files`");
    }
  }
  if (integrationNotes.length > 0) {
    lines.push("", "## Integration Status", "", ...integrationNotes);
  }

  // Schema & fieldLabels audit
  let missingFieldLabels = 0;
  const schemaRows: string[][] = displayCols.map((col) => {
    const roles: string[] = [];
    if (perturbedCols.has(col)) roles.push("gene:perturbed");
    if (targetCols.has(col)) roles.push("gene:target");
    if (scalarCols.has(col)) roles.push("numeric");
    if (roles.length === 0) roles.push("text");
    const label = fieldLabels?.[col] ?? fieldLabels?.[col.toLowerCase()] ?? null;
    if (!label) missingFieldLabels++;
    const header = columnLabels?.[col] ?? columnLabels?.[col.toLowerCase()] ?? "—";
    return [
      `\`${col}\``,
      roles.join(", "),
      header,
      label ? truncateText(label, 120) : "**MISSING**",
    ];
  });
  lines.push(
    "",
    `## Columns & fieldLabels (${displayCols.length - missingFieldLabels}/${displayCols.length} documented)`,
    "",
    mdTable(["Column", "Type / Role", "Header Label", "fieldLabel"], schemaRows),
  );

  // Top rows preview
  const limit = Math.min(Math.max(opts?.limit ?? 15, 1), 100);
  const sortCol = pickDefaultSortColumn({
    fdr_column: meta.fdr_column,
    pvalue_column: meta.pvalue_column,
  });
  const safeSortCol =
    sortCol && displayCols.includes(sortCol) ? sanitizeIdentifier(sortCol) : null;
  const orderClause = safeSortCol
    ? buildOrderByClause({ column: safeSortCol, mode: "asc" })
    : "";
  const previewCols = displayCols.slice(0, 14);
  if (tableExists(db, safeTable) && previewCols.length > 0) {
    const colList = previewCols.map((c) => `"${c}"`).join(", ");
    const sampleRows = db
      .prepare(`SELECT ${colList} FROM "${safeTable}" ${orderClause} LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    const colNote =
      previewCols.length < displayCols.length
        ? ` (showing first ${previewCols.length} of ${displayCols.length} columns)`
        : "";
    lines.push(
      "",
      `## Top ${sampleRows.length} Rows${safeSortCol ? ` (sorted by \`${safeSortCol}\` ASC)` : ""}${colNote}`,
      "",
      mdTable(
        previewCols,
        sampleRows.map((r) => previewCols.map((c) => fmtCellValue(r[c], c))),
      ),
    );
  }

  return lines.join("\n");
}
