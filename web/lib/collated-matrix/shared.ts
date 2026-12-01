import type Database from "better-sqlite3";
import { columnExists } from "@/lib/db";
import { loadDestinations, restrictionLabel } from "@/lib/destinations";
import { splitCsv } from "@/lib/table-metadata";
import type {
  CollatedMatrixResponse,
  MatrixCell,
  MatrixColumn,
  MatrixDatasetGroups,
  MatrixGeneRow,
  MatrixMode,
} from "@/lib/collated-matrix-types";
import { compareGeneRows } from "@/lib/collated-matrix-types";
import { tableExists } from "@/lib/db";

/** Color-scale ids of a collated cell's two triangles. */
export const COLLATED_METRIC = "frac_sig";
export const DIRECTION_METRIC = "direction_agreement";

/** Color-scale id for a summary column — see web/lib/matrix-color-scales.ts. */
export const SUMMARY_METRIC = "sig_readouts";

export interface ModalityRow {
  key: string;
  label: string;
}

// `restriction` is the "Internal only" / "Dev only" marker for a table not
// cleared for prod. Only dev's all-destinations matrix (#241) contains such
// tables; their column labels carry the marker so a preview column is never
// mistaken for public data.
export interface DatasetMeta {
  mediumLabel: string | null;
  citation: string | null;
  restriction: string | null;
}

export const withRestriction = (
  label: string,
  meta: DatasetMeta | undefined,
): string => (meta?.restriction ? `${label} (${meta.restriction})` : label);

/**
 * Dataset band label = the "Author Year" prefix of `medium_label` (curated as
 * "<Author> <Year> - <description>"). Falls back to the short label / table name.
 */
export function authorYearLabel(
  mediumLabel: string | null,
  fallback: string,
): string {
  const head = (mediumLabel ?? "").split(" - ")[0].trim();
  return head || fallback;
}

/**
 * Clip `text` to at most `max` characters, breaking on a word boundary and
 * marking the cut with an ellipsis. Returns `text` unchanged when it already
 * fits.
 */
export function truncateOnWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > 0 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.\u2013-]+$/, "")}…`;
}

/** The grouping tags of just the tables that have columns in the response. */
export function groupsForColumns(
  columns: MatrixColumn[],
  all: Record<string, MatrixDatasetGroups>,
): Record<string, MatrixDatasetGroups> {
  const out: Record<string, MatrixDatasetGroups> = {};
  for (const c of columns) {
    if (!(c.sourceTable in out) && all[c.sourceTable]) {
      out[c.sourceTable] = all[c.sourceTable];
    }
  }
  return out;
}

export function loadModalities(db: Database.Database): ModalityRow[] {
  try {
    return db
      .prepare("SELECT key, label FROM modalities ORDER BY sort_order ASC")
      .all() as ModalityRow[];
  } catch {
    return [];
  }
}

export function loadDatasetMetadata(db: Database.Database): {
  datasetMeta: Map<string, DatasetMeta>;
  datasetGroups: Record<string, MatrixDatasetGroups>;
} {
  const datasetMeta = new Map<string, DatasetMeta>();
  const datasetGroups: Record<string, MatrixDatasetGroups> = {};
  const destinations = loadDestinations(db);
  const optional = (c: string) =>
    columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;

  for (const r of db
    .prepare(
      "SELECT table_name, medium_label, source, gene_species, organism_key, " +
        [
          optional("model_system"),
          optional("anatomy_region"),
          optional("experiment_type"),
        ].join(", ") +
        " FROM data_tables",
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
    const organisms = splitCsv(r.organism_key);
    datasetGroups[r.table_name] = {
      modelSystem: r.model_system,
      region: r.anatomy_region,
      species: organisms.length
        ? organisms
        : r.gene_species
          ? [r.gene_species]
          : [],
      experimentType: r.experiment_type,
    };
  }

  return { datasetMeta, datasetGroups };
}

export function parseDomain(raw: string | null): [number, number] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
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

export function emptyResponse(
  K: number,
  mode: MatrixMode,
): CollatedMatrixResponse {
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

export function loadGenesAndInfo(db: Database.Database): {
  genes: MatrixGeneRow[];
  byId: Map<number, MatrixGeneRow>;
  floor: number;
  topM: number;
  builtAt: string | null;
} {
  const genes: MatrixGeneRow[] = (
    db
      .prepare(
        "SELECT central_gene_id, human_symbol FROM overview.overview_matrix_genes",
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
        ).map((r) => [r.key, r.value]),
      )
    : new Map<string, string>();

  return {
    genes,
    byId,
    floor: Math.max(1, Number(info.get("min_groups_floor") ?? 2) || 2),
    topM: Math.max(1, Number(info.get("materialize_top_m") ?? 200) || 200),
    builtAt: info.get("built_at") ?? null,
  };
}
