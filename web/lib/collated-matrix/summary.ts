import type Database from "better-sqlite3";
import { columnExists } from "@/lib/db";
import type {
  CollatedMatrixResponse,
  MatrixColumn,
  MatrixDatasetGroups,
  MatrixGeneRow,
  MatrixSection,
} from "@/lib/collated-matrix-types";
import {
  SUMMARY_METRIC,
  authorYearLabel,
  groupsForColumns,
  truncateOnWord,
  withRestriction,
  type DatasetMeta,
  type ModalityRow,
} from "@/lib/collated-matrix/shared";

interface SummaryColumnRow {
  source_table: string;
  modality_key: string;
  column_prefix: string;
  source_label: string | null;
  base_metric: string;
  sig_rule: string;
  n_readouts_total: number;
}

/**
 * The collapsed view (#234): one column per dataset, cell = how many of that
 * dataset's readouts were significant for the gene.
 *
 * Shape-compatible with the expanded response on purpose — the canvas, the
 * clustering and the dataset hide/unhide all keep working on a `MatrixColumn`
 * without knowing which view produced it.
 */
export function buildSummaryResponse(args: {
  db: Database.Database;
  genes: MatrixGeneRow[];
  byId: Map<number, MatrixGeneRow>;
  modalities: ModalityRow[];
  datasetMeta: Map<string, DatasetMeta>;
  datasetGroups: Record<string, MatrixDatasetGroups>;
  collatedAvailable: boolean;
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
    collatedAvailable,
    floor,
    topM,
    builtAt,
    K,
  } = args;

  const rows = db
    .prepare(
      "SELECT source_table, modality_key, column_prefix, source_label, " +
        " base_metric, sig_rule, n_readouts_total " +
        "FROM overview.overview_matrix_summary_columns " +
        "ORDER BY source_label ASC, source_table ASC",
    )
    .all() as SummaryColumnRow[];

  const labelByModality = new Map(modalities.map((m) => [m.key, m.label]));

  // Summary columns carry the same "<modality> · <author year>" heading the
  // expanded bands use (CollatedMatrix's bandLayout), so switching modes doesn't
  // rename the datasets out from under the reader.
  //
  // That pair is not always unique: Zheng 2024 ships two perturb-seq tables, and
  // as one column each they would read identically. Those get the descriptive
  // tail of `medium_label` ("<Author> <Year> - <description>") appended — the
  // prose the curator already wrote, rather than a snake_case short-label slug.
  const modalityLabelFor = (r: SummaryColumnRow): string =>
    labelByModality.get(r.modality_key) ?? r.modality_key;
  const headingFor = (r: SummaryColumnRow): string =>
    `${modalityLabelFor(r)} · ${authorYearLabel(
      datasetMeta.get(r.source_table)?.mediumLabel ?? null,
      r.source_label ?? r.source_table,
    )}`;
  const collisions = new Map<string, number>();
  for (const r of rows) {
    const heading = headingFor(r);
    collisions.set(heading, (collisions.get(heading) ?? 0) + 1);
  }
  const baseLabelFor = (r: SummaryColumnRow): string => {
    const heading = headingFor(r);
    if ((collisions.get(heading) ?? 0) <= 1) return heading;
    // These descriptions run long ("in vivo Perturb-seq Cell-Type Proportion
    // Shifts in Mouse Cortex"), and every summary column is one narrow strip, so
    // the whole header row grows to fit the tallest label. Clip at a word
    // boundary — the hover title still carries the full medium label.
    const detail = (datasetMeta.get(r.source_table)?.mediumLabel ?? "")
      .split(" - ")
      .slice(1)
      .join(" - ")
      .trim();
    if (!detail) return heading;
    return `${heading} · ${truncateOnWord(detail, 44)}`;
  };
  const labelFor = (r: SummaryColumnRow): string =>
    withRestriction(baseLabelFor(r), datasetMeta.get(r.source_table));

  // Section order from the modality taxonomy; anything not in it renders after.
  const knownKeys = modalities.map((m) => m.key);
  const presentKeys = [...new Set(rows.map((r) => r.modality_key))];
  const orderedKeys = [
    ...knownKeys.filter((k) => presentKeys.includes(k)),
    ...presentKeys.filter((k) => !knownKeys.includes(k)),
  ];

  const columns: MatrixColumn[] = [];
  const sections: MatrixSection[] = [];
  for (const modalityKey of orderedKeys) {
    const inSection = rows.filter((r) => r.modality_key === modalityKey);
    if (inSection.length === 0) continue;
    for (const r of inSection) {
      const dsMeta = datasetMeta.get(r.source_table) ?? {
        mediumLabel: null,
        citation: null,
        restriction: null,
      };
      const label = labelFor(r);
      columns.push({
        section: modalityKey,
        key: `${r.column_prefix}:${r.source_table}:__summary__`,
        label,
        metric: SUMMARY_METRIC,
        columnIsGene: false,
        nSigGroups: r.n_readouts_total,
        sourceTable: r.source_table,
        sourceLabel: label,
        sourceMediumLabel: dsMeta.mediumLabel,
        sourceCitation: dsMeta.citation,
        baseMetric: r.base_metric,
        sigRule: r.sig_rule,
      });
    }
    sections.push({
      key: modalityKey,
      label: labelByModality.get(modalityKey) ?? modalityKey,
      span: inSection.length,
    });
  }

  const keyByTable = new Map(columns.map((c) => [c.sourceTable, c.key]));
  // n_inferred / inferred_basis exist only in overview DBs built with
  // significant-only inference; older files read them as 0 / NULL.
  const inferredSelect = columnExists(
    db,
    "overview_matrix_summary_cells",
    "n_inferred",
    "overview",
  )
    ? "n_inferred, inferred_basis"
    : "0 AS n_inferred, NULL AS inferred_basis";
  for (const [sourceTable, geneId, nSig, nMeasured, best, nInferred, basis] of db
    .prepare(
      "SELECT source_table, central_gene_id, n_sig, n_measured, best_value, " +
        inferredSelect +
        " FROM overview.overview_matrix_summary_cells",
    )
    .raw()
    .all() as Array<
    [string, number, number, number, number, number, string | null]
  >) {
    const gene = byId.get(geneId);
    const key = keyByTable.get(sourceTable);
    if (!gene || key === undefined) continue;
    // log10(1 + n). Counts span 1 → ~3000 across datasets, so a linear ramp
    // would pin everything but the densest DE screens at the bottom of the bar.
    gene.cells[key] = {
      value: Math.round(Math.log10(1 + nSig) * 1000) / 1000,
      nSig,
      nMeasured,
      best,
      ...(nInferred > 0
        ? {
            nInferred,
            inferredBasis:
              basis === "library" ? ("library" as const) : ("screen" as const),
          }
        : {}),
    };
  }

  return {
    sections,
    columns,
    genes,
    meta: {
      mode: "summary",
      summaryAvailable: true,
      collatedAvailable,
      colsPerDataset: K,
      expandedColumnCount: columns.length,
      expandedColumnsAvailable: columns.length,
      expandedColumnsTruncated: false,
      minSigGroupsFloor: floor,
      materializeTopM: topM,
      materialized: true,
      builtAt,
      metrics: [{ id: SUMMARY_METRIC, domain: null }],
    },
    datasetGroups: groupsForColumns(columns, datasetGroups),
  };
}
