import { NextApiRequest, NextApiResponse } from "next";
import { z } from "zod";
import { columnExists, getDb, tableExists } from "@/lib/db";
import { setReadCacheHeaders } from "@/lib/cache-headers";
import { loadDestinations, restrictionLabel } from "@/lib/destinations";
import {
  compareGeneRows,
  type CollatedMatrixResponse,
  type MatrixCell,
  type MatrixColumn,
  type MatrixDatasetGroups,
  type MatrixGeneRow,
  type MatrixMode,
  type MatrixSection,
  type MetricPresence,
} from "@/lib/collated-matrix-types";

/**
 * GET /api/collated-matrix — the collated cross-modality overview table
 * ("red table", epic #220, #213).
 *
 * Reads the materialization that `sspsygene overview-matrix` writes into its own
 * file (sspsygene-overview.db, ATTACHed as `overview`) rather than aggregating
 * live. Every modality is expanded into value columns (there are no aggregated
 * "status" columns anymore); each column carries a `metric` naming its color
 * scale and each cell a `value` in that metric's units. Rows are every
 * experimentally perturbed gene.
 *
 * Query param `colsPerDataset` (K) caps how many columns each dataset shows (top
 * K by convergence / gene count). Default 25, max 200 (the build materializes
 * the top ~200 per dataset). Gene-target eligibility (FDR-significant in ≥N
 * perturbations) is fixed at build time; phenotype datasets show all columns.
 *
 * Query param `mode=summary` (#234) serves the collapsed view instead: one column
 * per dataset, whose cell counts how many of that dataset's readouts came back
 * significant for the gene. That count is materialized over *every* readout, so
 * it is not reachable by asking for `colsPerDataset=1` — K picks the same top-K
 * columns for every row, and those are already filtered to the ones that converge
 * across ≥N perturbations. Colored on log10(1 + n), since counts span 1 → ~3000.
 *
 * Degradation: when the overview DB isn't attached (never built), the matrix is
 * empty (`meta.materialized:false`) rather than 500ing.
 */

const querySchema = z.object({
  colsPerDataset: z.coerce.number().int().min(1).max(200).default(25),
  mode: z.enum(["expanded", "summary", "collated"]).default("expanded"),
  /** Collated mode: how many readout columns (most convergent first). */
  readouts: z.coerce.number().int().min(1).max(500).default(100),
  /**
   * Expanded mode: show studies that declare condition columns (one perturbed
   * gene, several genotypes / time points) as one compact column per condition.
   * On by default; `compact=0` turns it off.
   */
  compact: z
    .enum(["0", "1"])
    .default("1")
    .transform((v) => v === "1"),
});

/** Color-scale ids of a collated cell's two triangles. */
const COLLATED_METRIC = "frac_sig";
const DIRECTION_METRIC = "direction_agreement";

/** Color-scale id for a summary column — see web/lib/matrix-color-scales.ts. */
const SUMMARY_METRIC = "sig_readouts";

/**
 * Dataset band label = the "Author Year" prefix of `medium_label` (curated as
 * "<Author> <Year> - <description>"). Falls back to the short label / table name.
 */
function authorYearLabel(mediumLabel: string | null, fallback: string): string {
  const head = (mediumLabel ?? "").split(" - ")[0].trim();
  return head || fallback;
}

/**
 * Clip `text` to at most `max` characters, breaking on a word boundary and
 * marking the cut with an ellipsis. Returns `text` unchanged when it already
 * fits.
 */
function truncateOnWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.\u2013-]+$/, "")}…`;
}

/** The grouping tags of just the tables that have columns in the response. */
function groupsForColumns(
  columns: MatrixColumn[],
  all: Record<string, MatrixDatasetGroups>
): Record<string, MatrixDatasetGroups> {
  const out: Record<string, MatrixDatasetGroups> = {};
  for (const c of columns) {
    if (!(c.sourceTable in out) && all[c.sourceTable]) {
      out[c.sourceTable] = all[c.sourceTable];
    }
  }
  return out;
}

interface ModalityRow {
  key: string;
  label: string;
}

function loadModalities(db: ReturnType<typeof getDb>): ModalityRow[] {
  try {
    return db
      .prepare("SELECT key, label FROM modalities ORDER BY sort_order ASC")
      .all() as ModalityRow[];
  } catch {
    return [];
  }
}

function parseDomain(raw: string | null): [number, number] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "number" &&
      typeof parsed[1] === "number"
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    /* fall through */
  }
  return null;
}

function emptyResponse(K: number, mode: MatrixMode): CollatedMatrixResponse {
  return {
    sections: [],
    columns: [],
    genes: [],
    meta: {
      mode,
      summaryAvailable: false,
      collatedAvailable: false,
      colsPerDataset: K,
      expandedColumnCount: 0,
      expandedColumnsAvailable: 0,
      expandedColumnsTruncated: false,
      minSigGroupsFloor: 2,
      materializeTopM: 200,
      materialized: false,
      builtAt: null,
      metrics: [],
    },
  };
}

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
// `restriction` is the "Internal only" / "Dev only" marker for a table not
// cleared for prod. Only dev's all-destinations matrix (#241) contains such
// tables; their column labels carry the marker so a preview column is never
// mistaken for public data.
type DatasetMeta = {
  mediumLabel: string | null;
  citation: string | null;
  restriction: string | null;
};

const withRestriction = (label: string, meta: DatasetMeta | undefined) =>
  meta?.restriction ? `${label} (${meta.restriction})` : label;

function buildSummaryResponse(args: {
  db: ReturnType<typeof getDb>;
  genes: MatrixGeneRow[];
  byId: Map<number, MatrixGeneRow>;
  modalities: ModalityRow[];
  datasetMeta: Map<string, DatasetMeta>;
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
        "ORDER BY source_label ASC, source_table ASC"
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
      r.source_label ?? r.source_table
    )}`;
  const collisions = new Map<string, number>();
  for (const r of rows) {
    const heading = headingFor(r);
    collisions.set(heading, (collisions.get(heading) ?? 0) + 1);
  }
  const labelFor = (r: SummaryColumnRow): string =>
    withRestriction(baseLabelFor(r), datasetMeta.get(r.source_table));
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
  const summaryCols = new Set(
    (
      db
        .prepare("PRAGMA overview.table_info(overview_matrix_summary_cells)")
        .all() as Array<{ name: string }>
    ).map((c) => c.name)
  );
  const inferredSelect = summaryCols.has("n_inferred")
    ? "n_inferred, inferred_basis"
    : "0 AS n_inferred, NULL AS inferred_basis";
  for (const [sourceTable, geneId, nSig, nMeasured, best, nInferred, basis] of db
    .prepare(
      "SELECT source_table, central_gene_id, n_sig, n_measured, best_value, " +
        inferredSelect +
        " FROM overview.overview_matrix_summary_cells"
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
  };
}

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
function buildCollatedResponse(args: {
  db: ReturnType<typeof getDb>;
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
        "ORDER BY collate_group"
    )
    .all() as Array<{ collate_group: string; label: string; studies: string }>;

  const sections: MatrixSection[] = [];
  const columns: MatrixColumn[] = [];
  const studies: Array<{ study: string; label: string }> = [];
  const colStmt = db.prepare(
    "SELECT collate_group, target_gene_id, label, sum_k, n_studies " +
      "FROM overview.overview_matrix_collated_columns " +
      "WHERE collate_group = ? ORDER BY sort_rank ASC LIMIT ?"
  );
  const cellStmt = db
    .prepare(
      `SELECT c.target_gene_id, c.central_gene_id, c.k, c.n, c.n_up, c.n_down,
              c.n_inferred
         FROM (SELECT target_gene_id FROM overview.overview_matrix_collated_columns
                WHERE collate_group = ? ORDER BY sort_rank ASC LIMIT ?) kept
         CROSS JOIN overview.overview_matrix_collated_cells c
           ON c.collate_group = ? AND c.target_gene_id = kept.target_gene_id`
    )
    .raw();

  // What each pooled phenotype column combines. Absent in older overview DBs.
  const contains = new Map<number, Array<{ source: string; column: string }>>();
  if (tableExists(db, "overview_matrix_phenotype_tests", "overview")) {
    for (const [target, source, column] of db
      .prepare(
        `SELECT DISTINCT target_gene_id, source_label, column_value
           FROM overview.overview_matrix_phenotype_tests
          ORDER BY source_label, column_value`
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
      groupStudies = JSON.parse(g.studies);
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
      g.collate_group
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

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query parameters" });
  }
  const K = parsed.data.colsPerDataset;
  const mode = parsed.data.mode;
  const readouts = parsed.data.readouts;
  const compact = parsed.data.compact;

  try {
    const db = getDb();
    // The materialization lives in its own file (sspsygene-overview.db), ATTACHed
    // as `overview` by getDb(). Absent → empty matrix, never a 500.
    if (!tableExists(db, "overview_matrix_genes", "overview")) {
      setReadCacheHeaders(res);
      return res.status(200).json(emptyResponse(K, mode));
    }
    // Reported on both paths so the page can disable the Summary control against
    // an overview DB built before #234, instead of showing an empty matrix.
    const summaryAvailable = tableExists(
      db,
      "overview_matrix_summary_columns",
      "overview"
    );
    const collatedAvailable = tableExists(
      db,
      "overview_matrix_collated_columns",
      "overview"
    );
    if (mode === "summary" && !summaryAvailable) {
      const empty = emptyResponse(K, mode);
      setReadCacheHeaders(res);
      return res.status(200).json({
        ...empty,
        meta: { ...empty.meta, collatedAvailable, materialized: true },
      });
    }
    if (mode === "collated" && !collatedAvailable) {
      const empty = emptyResponse(K, mode);
      setReadCacheHeaders(res);
      return res.status(200).json({
        ...empty,
        meta: { ...empty.meta, summaryAvailable, materialized: true },
      });
    }

    const genes: MatrixGeneRow[] = (
      db
        .prepare(
          "SELECT central_gene_id, human_symbol FROM overview.overview_matrix_genes"
        )
        .all() as Array<{ central_gene_id: number; human_symbol: string | null }>
    ).map((r) => ({
      centralGeneId: r.central_gene_id,
      humanSymbol: r.human_symbol,
      cells: {} as Record<string, MatrixCell>,
    }));
    genes.sort(compareGeneRows);
    const byId = new Map(genes.map((g) => [g.centralGeneId, g]));

    const info = tableExists(db, "overview_matrix_info", "overview")
      ? new Map(
          (
            db
              .prepare("SELECT key, value FROM overview.overview_matrix_info")
              .all() as Array<{ key: string; value: string }>
          ).map((r) => [r.key, r.value])
        )
      : new Map<string, string>();
    const floor = Math.max(1, Number(info.get("min_groups_floor") ?? 2) || 2);
    const topM = Math.max(1, Number(info.get("materialize_top_m") ?? 200) || 200);

    if (mode === "collated") {
      const body = buildCollatedResponse({
        db,
        genes,
        byId,
        summaryAvailable,
        readouts,
        floor,
        topM,
        builtAt: info.get("built_at") ?? null,
        K,
      });
      setReadCacheHeaders(res);
      return res.status(200).json(body);
    }

    // Section order + labels from the modality taxonomy; any expanded modality
    // missing from it still renders (labeled by its key) after the known ones.
    const modalities = loadModalities(db);

    // Fuller dataset identity for the author-year label + band tooltip, and the
    // dataset tags the By study view can group its columns by. Tag columns a
    // DB predates read as NULL (→ "not tagged" groups) instead of failing.
    const datasetMeta = new Map<string, DatasetMeta>();
    const datasetGroups: Record<string, MatrixDatasetGroups> = {};
    const destinations = loadDestinations(db);
    const optional = (c: string) =>
      columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;
    for (const r of db
      .prepare(
        "SELECT table_name, medium_label, source, gene_species, organism_key, " +
          [optional("model_system"), optional("anatomy_region"), optional("experiment_type")].join(
            ", "
          ) +
          " FROM data_tables"
      )
      .all() as Array<{
      table_name: string;
      medium_label: string | null;
      source: string | null;
      gene_species: string | null;
      organism_key: string | null;
      model_system: string | null;
      anatomy_region: string | null;
      experiment_type: string | null;
    }>) {
      datasetMeta.set(r.table_name, {
        mediumLabel: r.medium_label,
        citation: r.source,
        restriction: restrictionLabel(destinations.get(r.table_name)),
      });
      // Species = the organism the experiment was done in. organism_key, not
      // gene_species: zebrafish tables map their genes to human orthologs, so
      // their gene_species reads "human".
      const organisms = (r.organism_key ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      datasetGroups[r.table_name] = {
        modelSystem: r.model_system,
        region: r.anatomy_region,
        species: organisms.length ? organisms : r.gene_species ? [r.gene_species] : [],
        experimentType: r.experiment_type,
      };
    }

    if (mode === "summary") {
      const body = buildSummaryResponse({
        db,
        genes,
        byId,
        modalities,
        datasetMeta,
        collatedAvailable,
        floor,
        topM,
        builtAt: info.get("built_at") ?? null,
        K,
      });
      body.datasetGroups = groupsForColumns(body.columns, datasetGroups);
      setReadCacheHeaders(res);
      return res.status(200).json(body);
    }

    // modality_key → cell-key prefix.
    const prefixByModality = (
      db
        .prepare(
          "SELECT modality_key, column_prefix FROM overview.overview_matrix_expansions"
        )
        .all() as Array<{ modality_key: string; column_prefix: string }>
    ).reduce(
      (acc, r) => acc.set(r.modality_key, r.column_prefix),
      new Map<string, string>()
    );

    const orderedModalityKeys = [
      ...modalities.filter((m) => prefixByModality.has(m.key)).map((m) => m.key),
      ...[...prefixByModality.keys()].filter(
        (k) => !modalities.some((m) => m.key === k)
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
        "ORDER BY source_label ASC"
    );
    const colStmt = db.prepare(
      "SELECT column_value, n_sig_groups, metric, metric_domain, column_is_gene " +
        "FROM overview.overview_matrix_expanded_columns " +
        "WHERE modality_key = ? AND source_table = ? ORDER BY sort_rank ASC LIMIT ?"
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
                AND c.column_value = k.column_value`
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
                    AND c.column_value = k.column_value`
          )
          .raw()
      : null;

    // Absent in overview DBs built before shared-data detection.
    const sharedStmt = tableExists(db, "overview_matrix_shared_cells", "overview")
      ? db
          .prepare(
            `SELECT central_gene_id, column_value, shared_with_label
               FROM overview.overview_matrix_shared_cells
              WHERE modality_key = ? AND source_table = ?`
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
                ORDER BY cc.source_table, cc.sort_rank`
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
               FROM overview.overview_matrix_condition_cells WHERE source_table = ?`
          )
          .raw()
      : null;
    const conditionTables = new Set(conditionRows.map((r) => r.source_table));
    if (conditionRows.length) metrics.set(SUMMARY_METRIC, null);

    for (const modalityKey of [
      ...orderedModalityKeys,
      // A modality whose only table is a compact study has no expansions row.
      ...[...new Set(conditionRows.map((r) => r.modality_key))].filter(
        (k) => !orderedModalityKeys.includes(k)
      ),
    ]) {
      const prefix =
        prefixByModality.get(modalityKey) ??
        (conditionRows.some((r) => r.modality_key === modalityKey) ? modalityKey : undefined);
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
          dsMeta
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
          st.source_table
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
            st.source_table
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
            st.source_table
          ) as Array<[number, string, string]>) {
            const cell =
              byId.get(geneId)?.cells[`${prefix}:${st.source_table}:${columnValue}`];
            if (cell) cell.sharedWith = label;
          }
        }

        sectionSpan += colRows.length;
        expandedColumnCount += colRows.length;
        expandedColumnsAvailable += st.available;
      }

      for (const table of [...conditionTables]) {
        const conds = conditionRows.filter(
          (r) => r.source_table === table && r.modality_key === modalityKey
        );
        if (conds.length === 0 || !conditionCellStmt) continue;
        const dsMeta = datasetMeta.get(table) ?? {
          mediumLabel: null,
          citation: null,
          restriction: null,
        };
        const sourceLabel = withRestriction(
          authorYearLabel(dsMeta.mediumLabel, conds[0].source_label ?? table),
          dsMeta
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
        for (const [geneId, condition, nSig, nMeasured] of conditionCellStmt.all(table) as Array<
          [number, string, number, number]
        >) {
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
      ([id, domain]) => ({ id, domain })
    );

    const body: CollatedMatrixResponse = {
      sections,
      columns,
      genes,
      meta: {
        mode,
        summaryAvailable,
        collatedAvailable,
        colsPerDataset: K,
        expandedColumnCount,
        expandedColumnsAvailable,
        expandedColumnsTruncated: expandedColumnCount < expandedColumnsAvailable,
        minSigGroupsFloor: floor,
        materializeTopM: topM,
        materialized: true,
        builtAt: info.get("built_at") ?? null,
        metrics: metricsPresent,
      },
      datasetGroups: groupsForColumns(columns, datasetGroups),
    };

    setReadCacheHeaders(res);
    return res.status(200).json(body);
  } catch (err) {
    console.error("collated-matrix handler error", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
