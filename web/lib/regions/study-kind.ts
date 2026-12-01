import sharedSchema from "@/lib/shared-schema.json";
import type { RegionDataset } from "./sources";

export type StudyKind =
  | "perturbation"
  | "case_control"
  | "cell_type_reference"
  | "age_association"
  | "observational"
  | "other";

const VALID_STUDY_KINDS = new Set<string>(sharedSchema.study_kinds);

export const STUDY_KIND_LABELS: Record<StudyKind, string> = {
  perturbation: "Perturbation",
  case_control: "Case vs control",
  cell_type_reference: "Cell-type reference",
  age_association: "Age association",
  observational: "Observational",
  other: "Other",
};

export const STUDY_KIND_DESCRIPTIONS: Record<StudyKind, string> = {
  perturbation: "Genes were experimentally perturbed (knockout, CRISPRi/a, knockdown, ...)",
  case_control:
    "Cases (e.g. autism, schizophrenia; postmortem tissue or patient-derived lines) compared with controls; no gene was perturbed",
  cell_type_reference:
    "Marker genes of cell types (each cluster vs all other clusters); not a disease comparison",
  age_association:
    "Genes whose expression changes with donor age (observational); not a disease comparison",
  observational:
    "No manipulation and no case/control comparison (e.g. regulatory networks inferred from unperturbed cells)",
  other: "Experiment type not tagged",
};

/**
 * Per-table study kinds where the rule in studyKind() gets it wrong on
 * pre-rebuild DBs, each checked against the dataset config. The rule labels
 * all postmortem tissue "case vs control"; these postmortem tables are not
 * disease comparisons. (The genuine case-control postmortem tables,
 * psychscreen asd / bipolar / schizophrenia, gandal-2018, both gandal-2022
 * tables and velmeshev_2019, are left to the rule.)
 */
export const STUDY_KIND_OVERRIDES: Readonly<Record<string, StudyKind>> = {
  // wamsley-postmortem-autism: per-cluster marker genes, each cell-type
  // cluster vs all other clusters; a cell-type reference, not ASD vs control.
  wamsley_2024_cluster_markers: "cell_type_reference",
  // psychscreen: differential expression with donor age, not a diagnosis.
  psychscreen_age_deg: "age_association",
};

const PERTURBATION_TYPES = new Set([
  "crispr_ko",
  "crispri",
  "crispra",
  "knockdown",
  "overexpression",
  "isogenic_variant",
  "drug_treatment",
  "multiple",
]);

/**
 * Explicit `d.study_kind` (from config.yaml -> data_tables -> /api/full-datasets)
 * takes precedence when valid; otherwise falls back to STUDY_KIND_OVERRIDES
 * (for pre-rebuild DBs), then the experiment_type / model_system rule.
 */
export function studyKind(d: RegionDataset): StudyKind {
  if (d.study_kind && VALID_STUDY_KINDS.has(d.study_kind)) {
    return d.study_kind;
  }
  const o = STUDY_KIND_OVERRIDES[d.table_name];
  if (o) return o;
  const et = d.experiment_type ?? "";
  if (PERTURBATION_TYPES.has(et)) return "perturbation";
  if (d.model_system === "postmortem" || et === "patient_lines") return "case_control";
  if (et === "observational") return "observational";
  return "other";
}

/**
 * Tables whose "perturbed" gene column is not a perturbation. The gene view
 * does not count a gene in that column as perturbed: /api/gene-regions
 * leaves the table out of the perturbed matches and lists it under
 * `excluded`, so the page can say why.
 */
export const NOT_PERTURBED_TABLES: Readonly<Record<string, string>> = {
  // fleck-organoid-grn: the "tf" column holds Pando-inferred regulators from
  // multi-omic profiling of *unperturbed* organoids. The config's
  // `assay: perturbation` and `perturbed_or_target: perturbed` are a
  // mislabel: the TF is a regulator in an inferred network, nothing was
  // knocked out.
  fleck_2023_organoid_grn:
    "an inferred transcription-factor regulator in a gene-regulatory network from unperturbed organoids (Fleck 2023), not a perturbation",
};
