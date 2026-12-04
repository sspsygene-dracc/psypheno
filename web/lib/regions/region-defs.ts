// Views and region → UBERON definitions for /regions, kept apart from
// the SVG geometry in web/public/regions/.

/** A brain drawing the datasets are mapped onto. Human is the default. */
export type BrainView = "human" | "mouse";

export const BRAIN_VIEWS: readonly BrainView[] = ["human", "mouse"];

export const BRAIN_VIEW_LABELS: Record<BrainView, string> = {
  human: "Human brain",
  mouse: "Mouse brain",
};

/**
 * drawn  — a shape in the view's drawing(s);
 * coarse — a bucket next to the drawing for datasets tagged above the drawn
 *          level (e.g. "cerebral cortex" on the lobe drawing): listed, not
 *          painted onto every region it spans;
 * none   — "Not region-specific": no brain term at all (whole organism,
 *          non-brain tissue / cell line). Catch-all, always last.
 */
export type RegionKind = "drawn" | "coarse" | "none";

export type RegionDef = {
  /** Shape key in the drawings, and the ?region= value. */
  key: string;
  label: string;
  kind: RegionKind;
  /** The region's own UBERON term (shown, linked to OLS). */
  uberon: string;
  /**
   * Grouping terms: a dataset whose closure hits any of these (closureHits,
   * so CURATED_PART_OF applies) is placed here.
   */
  match: readonly string[];
  /**
   * Terms that count only when tagged verbatim — for broad terms whose
   * closure would sweep in too much.
   */
  exact?: readonly string[];
  /**
   * Coarse buckets: the drawn regions the bucket spans. They list its
   * datasets as "broader", and hovering the bucket outlines them.
   */
  covers?: readonly string[];
  /**
   * Drawn regions: other drawn regions this one lies inside (mouse
   * hippocampus in the cortex); their datasets are "broader" here.
   */
  inside?: readonly string[];
  /**
   * REGION_GROUPS id (lib/dataset-tags.ts) for the /full-datasets?region=
   * link; absent = no link (the "not region-specific" bucket).
   */
  filterGroup?: string;
  /** One-line note in the region panel (what the shape / bucket stands for). */
  note?: string;
};

const BRAIN = "UBERON:0000955";
const FOREBRAIN = "UBERON:0001890";
const CEREBRAL_CORTEX = "UBERON:0000956";
const CEREBRAL_HEMISPHERE = "UBERON:0001869";
const HINDBRAIN = "UBERON:0002028";
const WHOLE_ORGANISM = "UBERON:0000468";

const HUMAN_LOBES = ["frontal", "parietal", "temporal", "occipital", "cingulate", "insula"];
const HUMAN_FOREBRAIN = [
  ...HUMAN_LOBES,
  "hippocampus",
  "striatum",
  "thalamus",
  "hypothalamus",
];
const HUMAN_DRAWN = [...HUMAN_FOREBRAIN, "midbrain", "cerebellum", "hindbrain"];

const NOT_REGION_SPECIFIC: RegionDef = {
  key: "none",
  label: "Not region-specific",
  kind: "none",
  uberon: WHOLE_ORGANISM,
  match: [],
  note:
    "Anatomy without any brain term: whole-animal readouts (e.g. zebrafish larval behaviour) and any non-brain tissue. These can't be placed on a brain region.",
};

const HUMAN_REGIONS: RegionDef[] = [
  {
    key: "frontal",
    label: "Frontal lobe",
    kind: "drawn",
    uberon: "UBERON:0001870",
    match: ["UBERON:0001870", "UBERON:0016525"],
    filterGroup: "UBERON:0001870",
    note: "Frontal cortex incl. prefrontal (BA9), motor / premotor (BA4, BA6) and Broca's area (BA44, BA45).",
  },
  {
    key: "parietal",
    label: "Parietal lobe",
    kind: "drawn",
    uberon: "UBERON:0001872",
    match: ["UBERON:0001872"],
    filterGroup: "UBERON:0001872",
    note: "Incl. somatosensory cortex (BA1–3), superior parietal (BA5, BA7), angular and supramarginal gyri (BA39, BA40).",
  },
  {
    key: "temporal",
    label: "Temporal lobe",
    kind: "drawn",
    uberon: "UBERON:0016538",
    match: ["UBERON:0016538", "UBERON:0001871"],
    filterGroup: "UBERON:0016538",
    note: "Incl. auditory cortex (BA41, BA42), superior / inferior temporal gyri (BA22, BA20), fusiform (BA37) and temporal pole (BA38).",
  },
  {
    key: "occipital",
    label: "Occipital lobe",
    kind: "drawn",
    uberon: "UBERON:0002021",
    match: ["UBERON:0002021"],
    filterGroup: "UBERON:0002021",
    note: "Incl. primary visual cortex (BA17), mostly on the medial surface.",
  },
  {
    key: "cingulate",
    label: "Cingulate cortex",
    kind: "drawn",
    uberon: "UBERON:0003027",
    match: ["UBERON:0003027"],
    filterGroup: "UBERON:0003027",
    note: "Medial surface; incl. anterior cingulate cortex (BA24).",
  },
  {
    key: "insula",
    label: "Insula",
    kind: "drawn",
    uberon: "UBERON:0002022",
    match: ["UBERON:0002022"],
    filterGroup: "UBERON:0002022",
  },
  {
    key: "hippocampus",
    label: "Hippocampal formation",
    kind: "drawn",
    uberon: "UBERON:0002421",
    match: ["UBERON:0002421"],
    filterGroup: "UBERON:0002421",
    note: "Hippocampus (CA1–CA4, dentate gyrus, subiculum); visible in the Allen coronal sections.",
  },
  {
    key: "striatum",
    label: "Striatum",
    kind: "drawn",
    uberon: "UBERON:0002435",
    match: ["UBERON:0002435"],
    filterGroup: "UBERON:0002435",
    note: "Caudate nucleus, putamen, and nucleus accumbens; visible in the Allen coronal sections.",
  },
  {
    key: "thalamus",
    label: "Thalamus",
    kind: "drawn",
    uberon: "UBERON:0001897",
    match: ["UBERON:0001897"],
    filterGroup: "UBERON:0001897",
    note: "Dorsal thalamus and epithalamus; visible in the midsagittal and coronal sections.",
  },
  {
    key: "hypothalamus",
    label: "Hypothalamus",
    kind: "drawn",
    uberon: "UBERON:0001898",
    match: ["UBERON:0001898"],
    filterGroup: "UBERON:0001898",
    note: "Ventral diencephalon; visible in the midsagittal and coronal sections.",
  },
  {
    key: "midbrain",
    label: "Midbrain",
    kind: "drawn",
    uberon: "UBERON:0001891",
    match: ["UBERON:0001891"],
    filterGroup: "UBERON:0001891",
    note: "Mesencephalon (tectum, tegmentum, substantia nigra, VTA); visible in midsagittal and coronal sections.",
  },
  {
    key: "cerebellum",
    label: "Cerebellum",
    kind: "drawn",
    uberon: "UBERON:0002037",
    match: ["UBERON:0002037"],
    filterGroup: "UBERON:0002037",
    note: "Cerebellar cortex and deep cerebellar nuclei.",
  },
  {
    key: "hindbrain",
    label: "Pons and medulla",
    kind: "drawn",
    uberon: HINDBRAIN,
    // Not closureHits(hindbrain): UBERON puts the cerebellum in the hindbrain,
    // and the cerebellum is drawn separately.
    match: ["UBERON:0000988", "UBERON:0001896"],
    exact: [HINDBRAIN, "UBERON:0002298"],
    filterGroup: HINDBRAIN,
    note: "Brainstem below the midbrain: pons and medulla oblongata.",
  },
  // Datasets tagged above a drawn structure go in a coarse bucket, narrowest first.
  {
    key: "cortex",
    label: "Cerebral cortex, no lobe given",
    kind: "coarse",
    uberon: CEREBRAL_CORTEX,
    match: [CEREBRAL_CORTEX],
    exact: [CEREBRAL_HEMISPHERE],
    covers: HUMAN_LOBES,
    filterGroup: CEREBRAL_CORTEX,
    note:
      "Tagged “cerebral cortex” without a lobe (e.g. whole-cortex samples or cortical organoids). Not counted in any single lobe.",
  },
  {
    key: "forebrain",
    label: "Forebrain, no subregion given",
    kind: "coarse",
    uberon: FOREBRAIN,
    match: [FOREBRAIN],
    covers: HUMAN_FOREBRAIN,
    filterGroup: FOREBRAIN,
    note:
      "Tagged forebrain or telencephalon without a finer structure (e.g. forebrain-patterned organoids or neurons).",
  },
  {
    key: "brain",
    label: "Whole brain / no region given",
    kind: "coarse",
    uberon: BRAIN,
    match: [BRAIN],
    covers: HUMAN_DRAWN,
    filterGroup: BRAIN,
    note:
      "Tagged “brain”: whole-brain samples and neural cultures without a regional identity.",
  },
  NOT_REGION_SPECIFIC,
];

const MOUSE_DRAWN = [
  "olfactory_bulb",
  "cortex",
  "hippocampus",
  "striatum",
  "thalamus",
  "hypothalamus",
  "midbrain",
  "cerebellum",
  "hindbrain",
];
const MOUSE_FOREBRAIN = MOUSE_DRAWN.slice(0, 6);

const MOUSE_REGIONS: RegionDef[] = [
  {
    key: "olfactory_bulb",
    label: "Olfactory bulb",
    kind: "drawn",
    uberon: "UBERON:0002264",
    match: ["UBERON:0002264"],
    filterGroup: "UBERON:0002264",
  },
  {
    key: "cortex",
    label: "Cerebral cortex",
    kind: "drawn",
    uberon: CEREBRAL_CORTEX,
    match: [CEREBRAL_CORTEX],
    filterGroup: CEREBRAL_CORTEX,
    note:
      "The mouse drawing has no lobes: human datasets from any cortical lobe or Brodmann area count here. UBERON files the hippocampal formation under the cerebral cortex, so hippocampus datasets count here too.",
  },
  {
    key: "hippocampus",
    label: "Hippocampal formation",
    kind: "drawn",
    uberon: "UBERON:0002421",
    match: ["UBERON:0002421"],
    inside: ["cortex"],
    filterGroup: "UBERON:0002421",
  },
  {
    key: "striatum",
    label: "Striatum",
    kind: "drawn",
    uberon: "UBERON:0002435",
    match: ["UBERON:0002435"],
    filterGroup: "UBERON:0002435",
  },
  {
    key: "thalamus",
    label: "Thalamus",
    kind: "drawn",
    uberon: "UBERON:0001897",
    match: ["UBERON:0001897"],
    filterGroup: "UBERON:0001897",
  },
  {
    key: "hypothalamus",
    label: "Hypothalamus",
    kind: "drawn",
    uberon: "UBERON:0001898",
    match: ["UBERON:0001898"],
    filterGroup: "UBERON:0001898",
  },
  {
    key: "midbrain",
    label: "Midbrain",
    kind: "drawn",
    uberon: "UBERON:0001891",
    match: ["UBERON:0001891"],
    filterGroup: "UBERON:0001891",
  },
  {
    key: "cerebellum",
    label: "Cerebellum",
    kind: "drawn",
    uberon: "UBERON:0002037",
    match: ["UBERON:0002037"],
    filterGroup: "UBERON:0002037",
  },
  {
    key: "hindbrain",
    label: "Pons and medulla",
    kind: "drawn",
    uberon: HINDBRAIN,
    // Not closureHits(hindbrain): UBERON puts the cerebellum in the hindbrain,
    // and the cerebellum is drawn separately.
    match: ["UBERON:0000988", "UBERON:0001896"],
    exact: [HINDBRAIN, "UBERON:0002298"],
    filterGroup: HINDBRAIN,
  },
  {
    key: "forebrain",
    label: "Forebrain, no subregion given",
    kind: "coarse",
    uberon: FOREBRAIN,
    match: [FOREBRAIN],
    covers: MOUSE_FOREBRAIN,
    filterGroup: FOREBRAIN,
    note:
      "Tagged forebrain, telencephalon or cerebral hemisphere without a finer structure (e.g. forebrain-patterned neurons, telencephalic organoids).",
  },
  {
    key: "brain",
    label: "Whole brain / no region given",
    kind: "coarse",
    uberon: BRAIN,
    match: [BRAIN],
    covers: MOUSE_DRAWN,
    filterGroup: BRAIN,
    note:
      "Tagged “brain”: whole-brain samples (mouse, zebrafish) and neural cells without a regional identity (e.g. NGN2 iNeurons).",
  },
  NOT_REGION_SPECIFIC,
];

export const REGIONS: Readonly<Record<BrainView, readonly RegionDef[]>> = {
  human: HUMAN_REGIONS,
  mouse: MOUSE_REGIONS,
};

export function findRegion(view: BrainView, key: string): RegionDef | undefined {
  return REGIONS[view].find((r) => r.key === key);
}

export function olsUrl(uberon: string): string {
  return `https://www.ebi.ac.uk/ols4/ontologies/uberon/classes?obo_id=${encodeURIComponent(uberon)}`;
}
