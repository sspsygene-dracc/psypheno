// Hand-curated part-of links supplementing UBERON's ontology closure.
//
// Why this exists: a region matches a dataset through `anatomy_closure` (the
// tagged UBERON terms plus all their is_a / part_of ancestors). UBERON's
// Brodmann-area → lobe links are incomplete, so the closure alone gets lobes
// wrong. In the vendored release (data/ontology/uberon_terms.tsv,
// uberon-basic 2026-10-01):
//   - BA6 and BA44 are not under frontal cortex (BA4, BA9, BA45 are);
//   - BA20, BA22, BA37, BA38, BA41, BA42 are not under temporal cortex;
//   - BA1, BA2, BA3, BA5, BA7, BA39 are not under parietal lobe (BA40 is).
// A dataset tagged "temporal cortex" (gandal-2018) and one tagged with the
// temporal Brodmann areas (gandal-2022) should light up the same lobe, so we
// assign every Brodmann area we tag to its lobe here, by hand. Entries UBERON
// already has are listed too, so this table is the full assignment and reads
// on its own. Add a row when a dataset starts tagging a new Brodmann area
// (the test fails until you do). (All of them are under "cerebral cortex" in
// UBERON already, so the mouse cortex and the coarse buckets need no help.)
//
// Keys are the grouping terms (the same ids /full-datasets' Region filter
// uses); values are tagged terms that count as part of them.

export const CURATED_PART_OF: Readonly<Record<string, readonly string[]>> = {
  // frontal cortex
  "UBERON:0001870": [
    "UBERON:0013535", // BA4 (primary motor)            — in UBERON
    "UBERON:0006472", // BA6 (premotor / SMA)           — missing in UBERON
    "UBERON:0013540", // BA9 (dorsolateral prefrontal)  — in UBERON
    "UBERON:0006481", // BA44 (pars opercularis)        — missing in UBERON
    "UBERON:0006482", // BA45 (pars triangularis)       — in UBERON
  ],
  // temporal cortex
  "UBERON:0016538": [
    "UBERON:0013551", // BA20 (inferior temporal gyrus)
    "UBERON:0013553", // BA22 (superior temporal gyrus)
    "UBERON:0006478", // BA37 (occipitotemporal / fusiform)
    "UBERON:0006479", // BA38 (temporal pole)
    "UBERON:0006095", // BA41 (anterior transverse temporal)
    "UBERON:0006096", // BA42 (posterior transverse temporal)
  ],
  // parietal lobe
  "UBERON:0001872": [
    "UBERON:0006099", // BA1 (primary somatosensory)
    "UBERON:0013533", // BA2 (primary somatosensory)
    "UBERON:0006100", // BA3 (primary somatosensory)
    "UBERON:0006471", // BA5 (superior parietal)
    "UBERON:0013538", // BA7 (superior parietal / precuneus)
    "UBERON:0006480", // BA39 (angular gyrus)
    "UBERON:0013573", // BA40 (supramarginal gyrus)    — in UBERON
  ],
  // occipital lobe
  "UBERON:0002021": [
    "UBERON:8440010", // BA17 (primary visual)          — in UBERON
  ],
  // cingulate cortex
  "UBERON:0003027": [
    "UBERON:0006101", // BA24 (anterior cingulate)      — in UBERON
  ],
};

/**
 * True when a dataset tagged with `closure` falls under grouping term
 * `regionId`: the closure contains it, or contains a term CURATED_PART_OF
 * files under it.
 */
export function closureHits(
  closure: readonly string[] | undefined,
  regionId: string,
): boolean {
  if (!closure) return false;
  if (closure.includes(regionId)) return true;
  const extra = CURATED_PART_OF[regionId];
  return !!extra && extra.some((id) => closure.includes(id));
}
