import type { AnatomyTerm } from "@/lib/dataset-tags";
import type { StudyKind } from "./study-kind";

/** The subset of a /api/full-datasets entry this module reads. */
export type RegionDataset = {
  table_name: string;
  gene_species: string;
  organism_key?: string[] | null;
  model_system?: string | null;
  experiment_type?: string | null;
  study_kind?: StudyKind | null;
  anatomy?: readonly AnatomyTerm[];
  anatomy_closure?: readonly string[];
};

/** Model systems that are actual tissue. */
export const TISSUE_MODEL_SYSTEMS = ["postmortem", "in_vivo"] as const;
/** Model systems that are in vitro (their anatomy is an intended identity). */
export const IN_VITRO_MODEL_SYSTEMS = [
  "organoid",
  "primary_culture",
  "ineurons",
  "ipsc_other",
  "cell_line",
] as const;

/**
 * The species a dataset's samples come from: the table's organism_key when
 * set (a zebrafish screen can key its genes by human symbol), else the gene
 * species.
 */
export function datasetSpecies(d: RegionDataset): string {
  const keys = d.organism_key ?? [];
  return keys.length > 0 ? keys[0] : d.gene_species;
}

export type SourceKey = "human_tissue" | "mouse_in_vivo" | "zebrafish_in_vivo" | "in_vitro";

export const SOURCES: ReadonlyArray<{ key: SourceKey; label: string; description: string }> = [
  {
    key: "human_tissue",
    label: "Human tissue",
    description: "Human postmortem brain tissue",
  },
  {
    key: "mouse_in_vivo",
    label: "Mouse in vivo",
    description: "Tissue from living mice",
  },
  {
    key: "zebrafish_in_vivo",
    label: "Zebrafish in vivo",
    description: "Zebrafish larvae: whole brain or whole animal",
  },
  {
    key: "in_vitro",
    label: "In vitro",
    description:
      "iPSC-derived neurons and astrocytes, organoids, primary cultures and cell lines, placed by the identity they were patterned towards (not tissue they came from)",
  },
];

export const ALL_SOURCES: readonly SourceKey[] = SOURCES.map((s) => s.key);

/**
 * Which source chip a dataset belongs to; null = not on the page (no anatomy
 * tag, e.g. curated resources, or a model system / species outside the four
 * sources).
 */
export function datasetSource(d: RegionDataset): SourceKey | null {
  if ((d.anatomy ?? []).length === 0) return null;
  const ms = d.model_system ?? "";
  if ((IN_VITRO_MODEL_SYSTEMS as readonly string[]).includes(ms)) return "in_vitro";
  if (!(TISSUE_MODEL_SYSTEMS as readonly string[]).includes(ms)) return null;
  switch (datasetSpecies(d)) {
    case "human":
      return "human_tissue";
    case "mouse":
      return "mouse_in_vivo";
    case "zebrafish":
      return "zebrafish_in_vivo";
    default:
      return null;
  }
}

export function isInVitro(d: RegionDataset): boolean {
  return datasetSource(d) === "in_vitro";
}

/** ?sources=a,b → the selected sources; absent or nothing valid = all. */
export function parseSources(v: unknown): ReadonlySet<SourceKey> {
  if (typeof v !== "string" || v === "") return new Set(ALL_SOURCES);
  const picked = v
    .split(",")
    .filter((s): s is SourceKey => (ALL_SOURCES as readonly string[]).includes(s));
  return new Set(picked.length > 0 ? picked : ALL_SOURCES);
}

/** The ?sources= value for a selection; null when all are selected. */
export function sourcesParam(sel: ReadonlySet<SourceKey>): string | null {
  if (ALL_SOURCES.every((s) => sel.has(s))) return null;
  return ALL_SOURCES.filter((s) => sel.has(s)).join(",");
}

/** Datasets on the page whose source is selected. */
export function filterBySources<D extends RegionDataset>(
  datasets: readonly D[],
  sel: ReadonlySet<SourceKey>,
): D[] {
  return datasets.filter((d) => {
    const s = datasetSource(d);
    return s !== null && sel.has(s);
  });
}

/** Tissue vs in-vitro split of a dataset list (for the colour and the ring). */
export function splitInVitro<D extends RegionDataset>(
  ds: readonly D[],
): { tissue: D[]; inVitro: D[] } {
  const tissue: D[] = [];
  const inVitro: D[] = [];
  for (const d of ds) (isInVitro(d) ? inVitro : tissue).push(d);
  return { tissue, inVitro };
}

/** The gene view keeps only the tables the gene query matched. */
export function datasetsWithGene<D extends RegionDataset>(
  datasets: readonly D[],
  tables: { has: (table: string) => boolean },
): D[] {
  return datasets.filter((d) => tables.has(d.table_name));
}
