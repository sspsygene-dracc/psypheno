import type Database from "better-sqlite3";
import { tableExists } from "@/lib/db";
import type {
  CollatedMatrixResponse,
  MatrixColumn,
  MatrixGeneRow,
  MatrixSection,
} from "@/lib/collated-matrix-types";
import { COLLATED_METRIC, DIRECTION_METRIC } from "@/lib/collated-matrix/shared";

interface CollatedColumnRow {
  collate_group: string;
  target_gene_id: number;
  label: string;
  sum_k: number;
  n_studies: number;
}

/**
 * Collated mode: one column per readout gene, pooled across studies. Cells are
 * k/n (studies significant / studies that measured the pair); the per-study
 * breakdown is fetched lazily from /api/collated-cell on click.
 */
export function buildCollatedResponse(args: {
  db: Database.Database;
  genes: MatrixGeneRow[];
  byId: Map<number, MatrixGeneRow>;
  summaryAvailable: boolean;
  readouts: number;
  floor: number;
  topM: number;
  builtAt: string | null;
  K: number;
}): CollatedMatrixResponse {
  const {
    db,
    genes,
    byId,
    summaryAvailable,
    readouts,
    floor,
    topM,
    builtAt,
    K,
  } = args;
  const groups = db
    .prepare(
      "SELECT collate_group, label, studies FROM overview.overview_matrix_collated_groups " +
        "ORDER BY collate_group",
    )
    .all() as Array<{ collate_group: string; label: string; studies: string }>;

  const sections: MatrixSection[] = [];
  const columns: MatrixColumn[] = [];
  const studies: Array<{ study: string; label: string }> = [];
  const colStmt = db.prepare(
    "SELECT collate_group, target_gene_id, label, sum_k, n_studies " +
      "FROM overview.overview_matrix_collated_columns " +
      "WHERE collate_group = ? ORDER BY sort_rank ASC LIMIT ?",
  );
  const cellStmt = db
    .prepare(
      `SELECT c.target_gene_id, c.central_gene_id, c.k, c.n, c.n_up, c.n_down,
              c.n_inferred
         FROM (SELECT target_gene_id FROM overview.overview_matrix_collated_columns
                WHERE collate_group = ? ORDER BY sort_rank ASC LIMIT ?) kept
         CROSS JOIN overview.overview_matrix_collated_cells c
           ON c.collate_group = ? AND c.target_gene_id = kept.target_gene_id`,
    )
    .raw();

  // What each pooled phenotype column combines. Absent in older overview DBs.
  const contains = new Map<number, Array<{ source: string; column: string }>>();
  if (tableExists(db, "overview_matrix_phenotype_tests", "overview")) {
    for (const [target, source, column] of db
      .prepare(
        `SELECT DISTINCT target_gene_id, source_label, column_value
           FROM overview.overview_matrix_phenotype_tests
          ORDER BY source_label, column_value`,
      )
      .raw()
      .all() as Array<[number, string, string]>) {
      const list = contains.get(target) ?? [];
      list.push({ source, column });
      contains.set(target, list);
    }
  }

  const sectionsPerStudy = new Map<string, number>();
  for (const g of groups) {
    let groupStudies: Array<{ study: string; label: string }> = [];
    try {
      const parsed: unknown = JSON.parse(g.studies);
      if (Array.isArray(parsed)) {
        groupStudies = parsed as Array<{ study: string; label: string }>;
      }
    } catch {
      groupStudies = [];
    }
    for (const st of groupStudies) {
      if (!studies.some((s) => s.study === st.study)) studies.push(st);
      sectionsPerStudy.set(st.study, (sectionsPerStudy.get(st.study) ?? 0) + 1);
    }
    const studyNames = groupStudies.map((st) => st.label).join(", ");
    const rows = colStmt.all(g.collate_group, readouts) as CollatedColumnRow[];
    if (rows.length === 0) continue;
    const keyOf = (target: number) => `col:${g.collate_group}:${target}`;
    for (const r of rows) {
      columns.push({
        section: g.collate_group,
        key: keyOf(r.target_gene_id),
        label: r.label,
        metric: COLLATED_METRIC,
        columnIsGene: g.collate_group !== "phenotype",
        ...(g.collate_group === "phenotype"
          ? { contains: contains.get(r.target_gene_id) ?? [] }
          : {}),
        nSigGroups: r.sum_k,
        // One pseudo-"dataset" per collate group, so bands / hiding work as in
        // the per-study view.
        sourceTable: `collated:${g.collate_group}`,
        sourceLabel: `${groupStudies.length} studies`,
        sourceMediumLabel: studyNames || null,
        sourceCitation: null,
      });
    }
    sections.push({ key: g.collate_group, label: g.label, span: rows.length });
    for (const [target, geneId, k, n, nUp, nDown, nInferred] of cellStmt.all(
      g.collate_group,
      readouts,
      g.collate_group,
    ) as Array<[number, number, number, number, number, number, number]>) {
      const gene = byId.get(geneId);
      if (!gene) continue;
      gene.cells[keyOf(target)] = {
        value: n > 0 ? Math.round((k / n) * 1000) / 1000 : 0,
        k,
        n,
        nUp,
        nDown,
        ...(nInferred > 0 ? { nInferred } : {}),
      };
    }
  }

  return {
    sections,
    columns,
    genes,
    meta: {
      mode: "collated",
      summaryAvailable,
      collatedAvailable: true,
      collatedStudies: studies,
      collatedStudiesInSeveralSections: studies
        .filter((st) => (sectionsPerStudy.get(st.study) ?? 0) > 1)
        .map((st) => st.label),
      colsPerDataset: K,
      expandedColumnCount: columns.length,
      expandedColumnsAvailable: columns.length,
      expandedColumnsTruncated: false,
      minSigGroupsFloor: floor,
      materializeTopM: topM,
      materialized: true,
      builtAt,
      metrics: [
        { id: COLLATED_METRIC, domain: null },
        { id: DIRECTION_METRIC, domain: null },
      ],
    },
  };
}
