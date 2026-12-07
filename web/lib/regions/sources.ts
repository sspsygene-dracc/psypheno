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
  anatomy_column?: string | null;
  anatomy_map?: Readonly<Record<string, readonly string[]>> | null;
  anatomy_map_closure?: Readonly<Record<string, readonly string[]>> | null;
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

export type SourceKey =
  | "human_postmortem"
  | "human_in_vitro"
  | "mouse_in_vivo"
  | "mouse_in_vitro"
  | "zebrafish_in_vivo";

export const SOURCES: ReadonlyArray<{
  key: SourceKey;
  label: string;
  description: string;
  inVitro?: boolean;
}> = [
  {
    key: "human_postmortem",
    label: "Human postmortem",
    description: "Human postmortem brain tissue",
  },
  {
    key: "human_in_vitro",
    label: "Human in vitro",
    description:
      "Human iPSC-derived neurons and astrocytes, brain organoids, primary fetal cultures, and cell lines — placed by intended regional identity rather than dissected tissue",
    inVitro: true,
  },
  {
    key: "mouse_in_vivo",
    label: "Mouse in vivo",
    description: "Brain tissue from living mice",
  },
  {
    key: "mouse_in_vitro",
    label: "Mouse in vitro",
    description:
      "Mouse primary neural cultures or organoids, placed by intended regional identity",
    inVitro: true,
  },
  {
    key: "zebrafish_in_vivo",
    label: "Zebrafish in vivo",
    description: "Zebrafish larvae: whole brain or whole animal",
  },
];

export const ALL_SOURCES: readonly SourceKey[] = SOURCES.map((s) => s.key);

export function isInVitroSource(key: SourceKey | null): boolean {
  return key === "human_in_vitro" || key === "mouse_in_vitro";
}

/**
 * Which source chip a dataset belongs to; null = not on the page (no anatomy
 * tag, e.g. curated resources, or a model system / species outside the known
 * sources).
 */
export function datasetSource(d: RegionDataset): SourceKey | null {
  if ((d.anatomy ?? []).length === 0) return null;
  const ms = d.model_system ?? "";
  const sp = datasetSpecies(d);
  if ((IN_VITRO_MODEL_SYSTEMS as readonly string[]).includes(ms)) {
    if (sp === "mouse") return "mouse_in_vitro";
    if (sp === "human") return "human_in_vitro";
    return null;
  }
  if (!(TISSUE_MODEL_SYSTEMS as readonly string[]).includes(ms)) return null;
  switch (sp) {
    case "human":
      return "human_postmortem";
    case "mouse":
      return "mouse_in_vivo";
    case "zebrafish":
      return "zebrafish_in_vivo";
    default:
      return null;
  }
}

export function isInVitro(d: RegionDataset): boolean {
  return isInVitroSource(datasetSource(d));
}

/** ?sources=a,b → the selected sources; absent or nothing valid = all. */
export function parseSources(v: unknown): ReadonlySet<SourceKey> {
  if (typeof v !== "string" || v === "") return new Set(ALL_SOURCES);
  const picked: SourceKey[] = [];
  for (const raw of v.split(",")) {
    if (raw === "human_tissue") {
      picked.push("human_postmortem");
    } else if (raw === "in_vitro") {
      picked.push("human_in_vitro", "mouse_in_vitro");
    } else if ((ALL_SOURCES as readonly string[]).includes(raw)) {
      picked.push(raw as SourceKey);
    }
  }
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
