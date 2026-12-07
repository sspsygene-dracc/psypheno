// Brain-region navigator (/regions) facade: re-exports the split modules
// under lib/regions/* while preserving every public symbol. Pure functions,
// no server imports — the page imports this module client-side, and
// lib/__tests__/brain-regions.test.ts checks it against the vendored UBERON
// list and the dataset configs.

export { CURATED_PART_OF, closureHits } from "./regions/ontology-overrides";

export {
  BRAIN_VIEWS,
  BRAIN_VIEW_LABELS,
  REGIONS,
  findRegion,
  olsUrl,
  type BrainView,
  type RegionDef,
  type RegionKind,
} from "./regions/region-defs";

export {
  ALL_SOURCES,
  IN_VITRO_MODEL_SYSTEMS,
  SOURCES,
  TISSUE_MODEL_SYSTEMS,
  datasetSource,
  datasetSpecies,
  datasetsWithGene,
  filterBySources,
  isInVitro,
  isInVitroSource,
  parseSources,
  sourcesParam,
  splitInVitro,
  type RegionDataset,
  type SourceKey,
} from "./regions/sources";

export {
  COUNT_BINS,
  IN_VITRO_ONLY_FILL,
  IN_VITRO_STROKE,
  countFill,
  countInk,
  isSpecific,
  matrixTablesHref,
  placeOnView,
  regionFill,
  regionTallies,
  uberonClosureToRegionKeys,
  type RegionTally,
} from "./regions/mapping";

export {
  NOT_PERTURBED_TABLES,
  STUDY_KIND_DESCRIPTIONS,
  STUDY_KIND_LABELS,
  STUDY_KIND_OVERRIDES,
  studyKind,
  type StudyKind,
} from "./regions/study-kind";
