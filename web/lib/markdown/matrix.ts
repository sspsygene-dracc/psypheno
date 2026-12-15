import { tableExists, type DbState } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import { loadDatasetMetadata, loadModalities } from "@/lib/collated-matrix/shared";
import {
  fmtInt,
  fmtNum,
  formatDbBanner,
  mdTable,
  readDbStatus,
  resolveGeneSymbol,
  truncateText,
} from "@/lib/markdown/format";

export function renderMatrixMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
  opts?: { gene?: string; limit?: number },
): string {
  const { db } = state;
  const status = readDbStatus(state);
  const lines: string[] = [
    "# Psypheno Cross-Modality Overview Matrix",
    "",
    formatDbBanner(status),
    "",
  ];

  if (!status.overview.attached || !tableExists(db, "overview_matrix_genes", "overview")) {
    lines.push("Overview matrix is not materialized on this instance (`sspsygene-overview.db` absent).");
    return lines.join("\n");
  }

  const geneCountRow = db
    .prepare("SELECT COUNT(*) AS n FROM overview.overview_matrix_genes")
    .get() as { n: number };
  const modalities = loadModalities(db);
  const modalityLabels = new Map(modalities.map((m) => [m.key, m.label]));
  const destinations = loadDestinations(db);
  const { datasetMeta } = loadDatasetMetadata(db);

  lines.push(
    `- **Scope:** ${status.overview.allDestinations ? "All destinations (dev preview — includes dev/int-only tables)" : "Production-cleared datasets only"}`,
    `- **SSPsyGene panel rows:** ${fmtInt(geneCountRow.n)} central genes`,
  );

  if (tableExists(db, "overview_matrix_summary_columns", "overview")) {
    const sumCols = db
      .prepare(
        `SELECT s.modality_key, s.source_table, s.base_metric, s.sig_rule, s.n_readouts_total,
                COUNT(c.central_gene_id) AS n_genes,
                SUM(CASE WHEN c.n_sig > 0 THEN 1 ELSE 0 END) AS n_genes_sig,
                COALESCE(SUM(c.n_sig), 0) AS total_sig_hits
           FROM overview.overview_matrix_summary_columns s
           LEFT JOIN overview.overview_matrix_summary_cells c
             ON c.source_table = s.source_table
          GROUP BY s.modality_key, s.source_table, s.base_metric, s.sig_rule, s.n_readouts_total
          ORDER BY s.modality_key ASC, s.source_table ASC`,
      )
      .all() as Array<{
      modality_key: string;
      source_table: string;
      base_metric: string;
      sig_rule: string;
      n_readouts_total: number;
      n_genes: number;
      n_genes_sig: number | null;
      total_sig_hits: number;
    }>;

    const expandedCounts = new Map<string, number>();
    if (tableExists(db, "overview_matrix_expanded_columns", "overview")) {
      for (const r of db
        .prepare(
          "SELECT source_table, COUNT(*) AS n FROM overview.overview_matrix_expanded_columns GROUP BY source_table",
        )
        .all() as Array<{ source_table: string; n: number }>) {
        expandedCounts.set(r.source_table, r.n);
      }
    }

    lines.push(
      "",
      `## Included Perturbation Tables (${sumCols.length})`,
      "",
      mdTable(
        [
          "Modality",
          "Table",
          "deployTo",
          "Metric",
          "Sig Rule",
          "Panel Genes",
          "Genes w/ Hit",
          "Readouts",
          "Expanded Cols",
          "Total Sig",
        ],
        sumCols.map((r) => [
          modalityLabels.get(r.modality_key) ?? r.modality_key,
          `\`${r.source_table}\``,
          (destinations.get(r.source_table) ?? []).join(",") || "—",
          r.base_metric,
          r.sig_rule,
          fmtInt(r.n_genes),
          fmtInt(r.n_genes_sig ?? 0),
          fmtInt(r.n_readouts_total),
          fmtInt(expandedCounts.get(r.source_table) ?? 0),
          fmtInt(r.total_sig_hits),
        ]),
        ["left", "left", "left", "left", "left", "right", "right", "right", "right", "right"],
      ),
    );
  }

  // Collated cross-study groups
  if (tableExists(db, "overview_matrix_collated_groups", "overview")) {
    const groups = db
      .prepare(
        `SELECT g.collate_group, g.label, COUNT(c.target_gene_id) AS n_cols
           FROM overview.overview_matrix_collated_groups g
           LEFT JOIN overview.overview_matrix_collated_columns c
             ON c.collate_group = g.collate_group
          GROUP BY g.collate_group, g.label
          ORDER BY g.collate_group ASC`,
      )
      .all() as Array<{ collate_group: string; label: string; n_cols: number }>;
    if (groups.length > 0) {
      lines.push(
        "",
        "## Cross-Study Collated Readout Groups",
        "",
        mdTable(
          ["Group", "Label", "Materialized Readout Columns"],
          groups.map((g) => [`\`${g.collate_group}\``, g.label, fmtInt(g.n_cols)]),
          ["left", "left", "right"],
        ),
      );
    }
  }

  // Optional per-gene slice
  if (opts?.gene) {
    const resolved = resolveGeneSymbol(db, opts.gene);
    if (!resolved) {
      lines.push("", `## Gene Filter: \`${opts.gene}\``, "", "Gene not found in `central_gene`.");
      return lines.join("\n");
    }
    const label = resolved.humanSymbol ?? resolved.mouseSymbols ?? opts.gene;
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    lines.push("", `## Matrix Slice for ${label} (central_gene_id=${resolved.id})`);

    if (tableExists(db, "overview_matrix_summary_cells", "overview")) {
      const sRows = db
        .prepare(
          `SELECT s.modality_key, c.source_table, c.n_sig, c.n_measured, c.best_value, s.sig_rule
             FROM overview.overview_matrix_summary_cells c
             JOIN overview.overview_matrix_summary_columns s ON s.source_table = c.source_table
            WHERE c.central_gene_id = ?
            ORDER BY s.modality_key ASC, c.n_sig DESC, c.source_table ASC`,
        )
        .all(resolved.id) as Array<{
        modality_key: string;
        source_table: string;
        n_sig: number;
        n_measured: number;
        best_value: number;
        sig_rule: string;
      }>;
      if (sRows.length > 0) {
        lines.push(
          "",
          "### Summary View",
          "",
          mdTable(
            ["Modality", "Table", "Title", "Sig / Measured", "Strongest", "Rule"],
            sRows.map((r) => [
              modalityLabels.get(r.modality_key) ?? r.modality_key,
              `\`${r.source_table}\``,
              truncateText(datasetMeta.get(r.source_table)?.mediumLabel ?? r.source_table, 60),
              `${fmtInt(r.n_sig)} / ${fmtInt(r.n_measured)}`,
              fmtNum(r.best_value, 2),
              r.sig_rule,
            ]),
            ["left", "left", "left", "right", "right", "left"],
          ),
        );
      } else {
        lines.push("", `No summary matrix cells for ${label}.`);
      }
    }

    if (tableExists(db, "overview_matrix_expanded_cells", "overview")) {
      const eRows = db
        .prepare(
          `SELECT modality_key, source_table, column_value, value
             FROM overview.overview_matrix_expanded_cells
            WHERE central_gene_id = ?
            ORDER BY ABS(value) DESC
            LIMIT ?`,
        )
        .all(resolved.id, limit) as Array<{
        modality_key: string;
        source_table: string;
        column_value: string;
        value: number;
      }>;
      if (eRows.length > 0) {
        lines.push(
          "",
          `### Top ${eRows.length} Expanded Cells (by |value|)`,
          "",
          mdTable(
            ["Modality", "Table", "Readout", "Value"],
            eRows.map((r) => [
              modalityLabels.get(r.modality_key) ?? r.modality_key,
              `\`${r.source_table}\``,
              r.column_value,
              fmtNum(r.value, 2),
            ]),
            ["left", "left", "left", "right"],
          ),
        );
      }
    }
  }

  return lines.join("\n");
}
