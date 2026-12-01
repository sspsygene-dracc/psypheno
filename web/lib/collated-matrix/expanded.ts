import type Database from "better-sqlite3";
import { tableExists } from "@/lib/db";
import type {
  CollatedMatrixResponse,
  MatrixColumn,
  MatrixDatasetGroups,
  MatrixGeneRow,
  MatrixSection,
  MetricPresence,
} from "@/lib/collated-matrix-types";
import {
  SUMMARY_METRIC,
  authorYearLabel,
  groupsForColumns,
  parseDomain,
  withRestriction,
  type DatasetMeta,
  type ModalityRow,
} from "@/lib/collated-matrix/shared";

export function buildExpandedResponse(args: {
  db: Database.Database;
  genes: MatrixGeneRow[];
  byId: Map<number, MatrixGeneRow>;
  modalities: ModalityRow[];
  datasetMeta: Map<string, DatasetMeta>;
  datasetGroups: Record<string, MatrixDatasetGroups>;
  summaryAvailable: boolean;
  collatedAvailable: boolean;
  compact: boolean;
  floor: number;
  topM: number;
  builtAt: string | null;
  K: number;
}): CollatedMatrixResponse {
  const {
    db,
    genes,
    byId,
    modalities,
    datasetMeta,
    datasetGroups,
    summaryAvailable,
    collatedAvailable,
    compact,
    floor,
    topM,
    builtAt,
    K,
  } = args;

  // modality_key → cell-key prefix.
  const prefixByModality = (
    db
      .prepare(
        "SELECT modality_key, column_prefix FROM overview.overview_matrix_expansions",
      )
      .all() as Array<{ modality_key: string; column_prefix: string }>
  ).reduce(
    (acc, r) => acc.set(r.modality_key, r.column_prefix),
    new Map<string, string>(),
  );

  const orderedModalityKeys = [
    ...modalities.filter((m) => prefixByModality.has(m.key)).map((m) => m.key),
    ...[...prefixByModality.keys()].filter(
      (k) => !modalities.some((m) => m.key === k),
    ),
  ];
  const labelByModality = new Map(modalities.map((m) => [m.key, m.label]));

  const sections: MatrixSection[] = [];
  const columns: MatrixColumn[] = [];
  const metrics = new Map<string, [number, number] | null>();
  let expandedColumnCount = 0;
  let expandedColumnsAvailable = 0;

  const srcTablesStmt = db.prepare(
    "SELECT source_table, source_label, COUNT(*) AS available " +
      "FROM overview.overview_matrix_expanded_columns " +
      "WHERE modality_key = ? GROUP BY source_table, source_label " +
      "ORDER BY source_label ASC",
  );
  const colStmt = db.prepare(
    "SELECT column_value, n_sig_groups, metric, metric_domain, column_is_gene " +
      "FROM overview.overview_matrix_expanded_columns " +
      "WHERE modality_key = ? AND source_table = ? ORDER BY sort_rank ASC LIMIT ?",
  );
  const cellStmt = db
    .prepare(
      `SELECT c.central_gene_id, c.column_value, c.value
         FROM (SELECT column_value
                 FROM overview.overview_matrix_expanded_columns
                WHERE modality_key = ? AND source_table = ?
                ORDER BY sort_rank ASC LIMIT ?) k
         CROSS JOIN overview.overview_matrix_expanded_cells c
           ON c.modality_key = ? AND c.source_table = ?
              AND c.column_value = k.column_value`,
    )
    .raw();

  // Absent in overview DBs built before significant-only inference.
  const inferredStmt = tableExists(db, "overview_matrix_inferred_cells", "overview")
    ? db
        .prepare(
          `SELECT c.central_gene_id, c.column_value, c.basis
             FROM (SELECT column_value
                     FROM overview.overview_matrix_expanded_columns
                    WHERE modality_key = ? AND source_table = ?
                    ORDER BY sort_rank ASC LIMIT ?) k
             CROSS JOIN overview.overview_matrix_inferred_cells c
               ON c.modality_key = ? AND c.source_table = ?
                  AND c.column_value = k.column_value`,
        )
        .raw()
    : null;

  // Absent in overview DBs built before shared-data detection.
  const sharedStmt = tableExists(db, "overview_matrix_shared_cells", "overview")
    ? db
        .prepare(
          `SELECT central_gene_id, column_value, shared_with_label
             FROM overview.overview_matrix_shared_cells
            WHERE modality_key = ? AND source_table = ?`,
        )
        .raw()
    : null;

  // Compact single-gene studies: condition columns, grouped by modality.
  // Absent in overview DBs built before them.
  const conditionRows =
    compact && tableExists(db, "overview_matrix_condition_columns", "overview")
      ? (db
          .prepare(
            `SELECT cc.source_table, cc.condition, cc.label, cc.n_readouts_total,
                    cc.sort_rank, sc.modality_key, sc.source_label, sc.sig_rule
               FROM overview.overview_matrix_condition_columns cc
               JOIN overview.overview_matrix_summary_columns sc
                 ON sc.source_table = cc.source_table
              ORDER BY cc.source_table, cc.sort_rank`,
          )
          .all() as Array<{
          source_table: string;
          condition: string;
          label: string;
          n_readouts_total: number;
          sort_rank: number;
          modality_key: string;
          source_label: string | null;
          sig_rule: string;
        }>)
      : [];
  const conditionCellStmt = conditionRows.length
    ? db
        .prepare(
          `SELECT central_gene_id, condition, n_sig, n_measured
             FROM overview.overview_matrix_condition_cells WHERE source_table = ?`,
        )
        .raw()
    : null;
  const conditionTables = new Set(conditionRows.map((r) => r.source_table));
  if (conditionRows.length) metrics.set(SUMMARY_METRIC, null);

  for (const modalityKey of [
    ...orderedModalityKeys,
    // A modality whose only table is a compact study has no expansions row.
    ...[...new Set(conditionRows.map((r) => r.modality_key))].filter(
      (k) => !orderedModalityKeys.includes(k),
    ),
  ]) {
    const prefix =
      prefixByModality.get(modalityKey) ??
      (conditionRows.some((r) => r.modality_key === modalityKey)
        ? modalityKey
        : undefined);
    if (prefix === undefined) continue;

    const srcTables = srcTablesStmt.all(modalityKey) as Array<{
      source_table: string;
      source_label: string | null;
      available: number;
    }>;

    let sectionSpan = 0;
    for (const st of srcTables) {
      // A compact study shows its condition block instead (below).
      if (conditionTables.has(st.source_table)) continue;
      const colRows = colStmt.all(modalityKey, st.source_table, K) as Array<{
        column_value: string;
        n_sig_groups: number;
        metric: string;
        metric_domain: string | null;
        column_is_gene: number;
      }>;
      if (colRows.length === 0) continue;

      const dsMeta = datasetMeta.get(st.source_table) ?? {
        mediumLabel: null,
        citation: null,
        restriction: null,
      };
      const sourceLabel = withRestriction(
        authorYearLabel(dsMeta.mediumLabel, st.source_label ?? st.source_table),
        dsMeta,
      );
      for (const row of colRows) {
        const domain = parseDomain(row.metric_domain);
        if (!metrics.has(row.metric)) metrics.set(row.metric, domain);
        else if (domain && !metrics.get(row.metric)) {
          metrics.set(row.metric, domain);
        }
        columns.push({
          section: modalityKey,
          key: `${prefix}:${st.source_table}:${row.column_value}`,
          label: row.column_value,
          metric: row.metric,
          columnIsGene: Boolean(row.column_is_gene),
          nSigGroups: row.n_sig_groups,
          sourceTable: st.source_table,
          sourceLabel,
          sourceMediumLabel: dsMeta.mediumLabel,
          sourceCitation: dsMeta.citation,
        });
      }

      for (const [geneId, columnValue, value] of cellStmt.all(
        modalityKey,
        st.source_table,
        K,
        modalityKey,
        st.source_table,
      ) as Array<[number, string, number]>) {
        const gene = byId.get(geneId);
        if (!gene) continue;
        gene.cells[`${prefix}:${st.source_table}:${columnValue}`] = { value };
      }
      // Significant-only sources: pairs the build inferred were tested but
      // not significant. Never overwrite a reported cell (the build doesn't
      // emit both, but a reported value must always win).
      if (inferredStmt) {
        for (const [geneId, columnValue, basis] of inferredStmt.all(
          modalityKey,
          st.source_table,
          K,
          modalityKey,
          st.source_table,
        ) as Array<[number, string, string]>) {
          const gene = byId.get(geneId);
          if (!gene) continue;
          const key = `${prefix}:${st.source_table}:${columnValue}`;
          if (gene.cells[key] !== undefined) continue;
          gene.cells[key] = {
            value: 0,
            inferred: basis === "library" ? "library" : "screen",
          };
        }
      }
      if (sharedStmt) {
        for (const [geneId, columnValue, label] of sharedStmt.all(
          modalityKey,
          st.source_table,
        ) as Array<[number, string, string]>) {
          const cell =
            byId.get(geneId)?.cells[
              `${prefix}:${st.source_table}:${columnValue}`
            ];
          if (cell) cell.sharedWith = label;
        }
      }

      sectionSpan += colRows.length;
      expandedColumnCount += colRows.length;
      expandedColumnsAvailable += st.available;
    }

    for (const table of [...conditionTables]) {
      const conds = conditionRows.filter(
        (r) => r.source_table === table && r.modality_key === modalityKey,
      );
      if (conds.length === 0 || !conditionCellStmt) continue;
      const dsMeta = datasetMeta.get(table) ?? {
        mediumLabel: null,
        citation: null,
        restriction: null,
      };
      const sourceLabel = withRestriction(
        authorYearLabel(dsMeta.mediumLabel, conds[0].source_label ?? table),
        dsMeta,
      );
      const rankOf = new Map(conds.map((r) => [r.condition, r.sort_rank]));
      const keyFor = (condition: string) =>
        `${prefix}:${table}:__condition__:${rankOf.get(condition)}`;
      for (const r of conds) {
        columns.push({
          section: modalityKey,
          key: keyFor(r.condition),
          label: r.label,
          metric: SUMMARY_METRIC,
          columnIsGene: false,
          nSigGroups: r.n_readouts_total,
          sourceTable: table,
          sourceLabel,
          sourceMediumLabel: dsMeta.mediumLabel,
          sourceCitation: dsMeta.citation,
          sigRule: r.sig_rule,
        });
      }
      for (const [geneId, condition, nSig, nMeasured] of conditionCellStmt.all(
        table,
      ) as Array<[number, string, number, number]>) {
        const gene = byId.get(geneId);
        if (!gene) continue;
        const rank = rankOf.get(condition);
        if (rank === undefined) continue;
        gene.cells[`${prefix}:${table}:__condition__:${rank}`] = {
          value: Math.round(Math.log10(1 + nSig) * 1000) / 1000,
          nSig,
          nMeasured,
        };
      }
      sectionSpan += conds.length;
      expandedColumnCount += conds.length;
      expandedColumnsAvailable += conds.length;
    }

    if (sectionSpan === 0) continue;
    sections.push({
      key: modalityKey,
      label: labelByModality.get(modalityKey) ?? modalityKey,
      span: sectionSpan,
    });
  }

  const metricsPresent: MetricPresence[] = [...metrics.entries()].map(
    ([id, domain]) => ({ id, domain }),
  );

  return {
    sections,
    columns,
    genes,
    meta: {
      mode: "expanded",
      summaryAvailable,
      collatedAvailable,
      colsPerDataset: K,
      expandedColumnCount,
      expandedColumnsAvailable,
      expandedColumnsTruncated: expandedColumnCount < expandedColumnsAvailable,
      minSigGroupsFloor: floor,
      materializeTopM: topM,
      materialized: true,
      builtAt,
      metrics: metricsPresent,
    },
    datasetGroups: groupsForColumns(columns, datasetGroups),
  };
}
