// Quantitative regional signal definitions and colour helpers for /regions.
// Pure functions, no server imports — shared between /api/region-signal, the
// /regions page components, and unit tests.
//
// Scientific rigor principle:
//   - Only map a measurement onto an atlas shape when the anatomical
//     correspondence is documented and non-overlapping.
//   - Never invent measurements for unassayed cortical parcels (they render in
//     neutral grey with an explicit "not assayed" readout).
//   - Never fold multi-region / pan-brain cell classes into a single structure;
//     keep them separate and highlight the structures they span on hover.

import {
  COVERAGE_BINS,
  RAMP_BREADTH,
  RAMP_DIRECTION_MUTED,
  RAMP_DIVERGING,
  rampAt,
  rgbCss,
  type RGB,
} from "@/lib/palette";
import type { BrainView } from "./region-defs";

// ── Human: Gandal 2022 per-Brodmann-area bulk cortex DE ──────────────────

export type GandalContrast = "asd" | "dup15q";

export type GandalAreaDef = {
  /** Stable key, e.g. "ba9", "ba44_45". */
  key: string;
  /** Short badge label, e.g. "BA9". */
  shortLabel: string;
  /** Full anatomical description matching Gandal et al. Nature 2022. */
  label: string;
  /** Enclosing lobe key in web/lib/regions/region-defs.ts (HUMAN_REGIONS). */
  lobeKey: "frontal" | "parietal" | "temporal" | "occipital" | "cingulate";
  /** Column prefix in gandal_2022_bulk_de_per_region (e.g. "ba9" -> asd_ba9_logfc). */
  colPrefix: string;
  /**
   * Disjoint DKT cortical parcels (`data-dkt` in human-{lateral,medial}.svg)
   * used as an approximate surface projection of this Brodmann area.
   * Empty when ggsegDKT lacks a distinct parcel (e.g. BA38 temporal pole).
   */
  dktParcels: readonly string[];
  /** Explicit anatomical caveat shown in tooltips and inspector. */
  mappingNote: string;
};

/**
 * The 11 Brodmann areas assayed in Gandal et al. Nature 2022 bulk RNA-seq
 * (`gandal_2022_bulk_de_per_region`), ordered anterior → posterior by lobe.
 *
 * NOTE: DKT (Desikan-Killiany-Tourville) is a gyral/sulcal atlas, whereas
 * Brodmann areas are cytoarchitectonic. Each parcel list below is strictly
 * disjoint so no DKT parcel is double-assigned; unassayed DKT parcels remain
 * neutral grey. BA38 (temporal pole) has no dedicated parcel in ggsegDKT, so
 * it is shown in the exact 11-area strip and Temporal lobe inspector rather
 * than painted onto an unrelated parcel.
 */
export const GANDAL_AREAS: readonly GandalAreaDef[] = [
  {
    key: "ba9",
    shortLabel: "BA9",
    label: "BA9 · Dorsolateral prefrontal cortex",
    lobeKey: "frontal",
    colPrefix: "ba9",
    dktParcels: ["rostralmiddlefrontal", "superiorfrontal"],
    mappingNote:
      "Approximate DKT projection onto rostral middle + superior frontal gyri (which also include parts of BA8/10/46).",
  },
  {
    key: "ba44_45",
    shortLabel: "BA44/45",
    label: "BA44/45 · Broca's area (inferior frontal gyrus)",
    lobeKey: "frontal",
    colPrefix: "ba44_45",
    dktParcels: ["parsopercularis", "parstriangularis"],
    mappingNote: "Pars opercularis (BA44) and pars triangularis (BA45).",
  },
  {
    key: "ba4_6",
    shortLabel: "BA4/6",
    label: "BA4/6 · Primary motor & premotor cortex",
    lobeKey: "frontal",
    colPrefix: "ba4_6",
    dktParcels: ["precentral", "paracentral", "caudalmiddlefrontal"],
    mappingNote:
      "Precentral & paracentral gyri (BA4) and caudal middle frontal gyrus (premotor BA6).",
  },
  {
    key: "ba24",
    shortLabel: "BA24",
    label: "BA24 · Anterior cingulate cortex",
    lobeKey: "cingulate",
    colPrefix: "ba24",
    dktParcels: ["rostralanteriorcingulate", "caudalanteriorcingulate"],
    mappingNote: "Rostral and caudal anterior cingulate cortex (medial surface).",
  },
  {
    key: "ba3_1_2_5",
    shortLabel: "BA3/1/2/5",
    label: "BA3/1/2/5 · Primary somatosensory cortex",
    lobeKey: "parietal",
    colPrefix: "ba3_1_2_5",
    dktParcels: ["postcentral"],
    mappingNote:
      "Postcentral gyrus (BA3/1/2); BA5 extends into anterior superior parietal lobule (grouped with BA7 on DKT).",
  },
  {
    key: "ba7",
    shortLabel: "BA7",
    label: "BA7 · Superior parietal lobule & precuneus",
    lobeKey: "parietal",
    colPrefix: "ba7",
    dktParcels: ["superiorparietal", "precuneus"],
    mappingNote:
      "Superior parietal lobule and medial precuneus (anterior superior parietal also overlaps BA5).",
  },
  {
    key: "ba39_40",
    shortLabel: "BA39/40",
    label: "BA39/40 · Angular & supramarginal gyri",
    lobeKey: "parietal",
    colPrefix: "ba39_40",
    dktParcels: ["inferiorparietal", "supramarginal"],
    mappingNote: "Inferior parietal (angular, BA39) and supramarginal (BA40) gyri.",
  },
  {
    key: "ba41_42_22",
    shortLabel: "BA41/42/22",
    label: "BA41/42/22 · Auditory & superior temporal cortex",
    lobeKey: "temporal",
    colPrefix: "ba41_42_22",
    dktParcels: ["transversetemporal", "superiortemporal"],
    mappingNote: "Transverse temporal (Heschl's gyrus, BA41/42) and superior temporal gyrus (BA22).",
  },
  {
    key: "ba20_37",
    shortLabel: "BA20/37",
    label: "BA20/37 · Inferior temporal & fusiform cortex",
    lobeKey: "temporal",
    colPrefix: "ba20_37",
    dktParcels: ["inferiortemporal", "fusiform"],
    mappingNote: "Inferior temporal gyrus (BA20) and fusiform gyrus (BA37).",
  },
  {
    key: "ba38",
    shortLabel: "BA38",
    label: "BA38 · Temporal pole",
    lobeKey: "temporal",
    colPrefix: "ba38",
    dktParcels: [],
    mappingNote:
      "ggsegDKT has no separate temporalpole parcel; shown in the Brodmann profile chart and Temporal lobe inspector.",
  },
  {
    key: "ba17",
    shortLabel: "BA17",
    label: "BA17 · Primary visual cortex (V1)",
    lobeKey: "occipital",
    colPrefix: "ba17",
    dktParcels: ["pericalcarine"],
    mappingNote: "Pericalcarine cortex along the calcarine sulcus (medial surface).",
  },
];

/** Map DKT parcel slug -> Gandal Brodmann area definition (only assayed parcels). */
export const DKT_TO_GANDAL_AREA: ReadonlyMap<string, GandalAreaDef> = new Map(
  GANDAL_AREAS.flatMap((a) => a.dktParcels.map((p) => [p, a] as const)),
);

/** Map Gandal single-cell `region` column values -> human lobe keys. */
export const GANDAL_SC_REGION_TO_LOBE: Readonly<Record<string, string>> = {
  PFC: "frontal",
  Parietal: "parietal",
  Occipital: "occipital",
};

/** Readable display names for ggsegDKT cortical parcel slugs. */
export const DKT_PARCEL_LABELS: Readonly<Record<string, string>> = {
  caudalanteriorcingulate: "Caudal anterior cingulate",
  caudalmiddlefrontal: "Caudal middle frontal",
  cuneus: "Cuneus",
  entorhinal: "Entorhinal cortex",
  fusiform: "Fusiform gyrus",
  inferiorparietal: "Inferior parietal",
  inferiortemporal: "Inferior temporal",
  insula: "Insula",
  isthmuscingulate: "Isthmus cingulate",
  lateraloccipital: "Lateral occipital",
  lateralorbitofrontal: "Lateral orbitofrontal",
  lingual: "Lingual gyrus",
  medialorbitofrontal: "Medial orbitofrontal",
  middletemporal: "Middle temporal",
  paracentral: "Paracentral lobule",
  parahippocampal: "Parahippocampal gyrus",
  parsopercularis: "Pars opercularis",
  parsorbitalis: "Pars orbitalis",
  parstriangularis: "Pars triangularis",
  pericalcarine: "Pericalcarine cortex",
  postcentral: "Postcentral gyrus",
  posteriorcingulate: "Posterior cingulate",
  precentral: "Precentral gyrus",
  precuneus: "Precuneus",
  rostralanteriorcingulate: "Rostral anterior cingulate",
  rostralmiddlefrontal: "Rostral middle frontal",
  superiorfrontal: "Superior frontal",
  superiorparietal: "Superior parietal",
  superiortemporal: "Superior temporal",
  supramarginal: "Supramarginal gyrus",
  transversetemporal: "Transverse temporal",
};

export function formatDktParcel(slug: string): string {
  return DKT_PARCEL_LABELS[slug] ?? slug;
}

// ── Mouse: Shi 2026 whole-brain in vivo Perturb-seq (22 ABC cell classes) ─

export type ShiClassPlacement =
  | {
      cellType: string;
      placement: "region";
      /** Drawn mouse region key in MOUSE_REGIONS. */
      regionKey:
        | "olfactory_bulb"
        | "cortex"
        | "hippocampus"
        | "striatum"
        | "thalamus"
        | "hypothalamus"
        | "midbrain"
        | "cerebellum"
        | "hindbrain";
      note: string;
    }
  | {
      cellType: string;
      placement: "multi";
      /** Drawn mouse regions this cell class spans (highlighted on hover, never double-counted). */
      spans: readonly string[];
      note: string;
    };

/**
 * Exhaustive anatomical classification of all 22 Allen Brain Cell Atlas
 * neuronal classes profiled in Shi et al. 2026 (`shi_2026_deseq2`).
 *
 * Only classes whose constituent Allen CCF structures fall wholly within one
 * drawn region of `mouse-sagittal.svg` have `placement: "region"`. Classes
 * spanning multiple drawn structures (or including unassigned structures such
 * as Pallidum / Pineal, or pan-brain interneurons) have `placement: "multi"`
 * so they are displayed transparently without false attribution or double
 * counting.
 */
export const SHI_CELL_CLASSES: readonly ShiClassPlacement[] = [
  // Unambiguous single-region classes (11)
  {
    cellType: "L2-3 Intratelencephalic Cortex Glutamatergic",
    placement: "region",
    regionKey: "cortex",
    note: "Superficial cortical excitatory pyramidal neurons (Isocortex).",
  },
  {
    cellType: "L4-5 Intratelencephalic Cortex Glutamatergic",
    placement: "region",
    regionKey: "cortex",
    note: "Mid-layer cortical intratelencephalic excitatory neurons (Isocortex).",
  },
  {
    cellType: "L5-6 Intratelencephalic Glutamatergic",
    placement: "region",
    regionKey: "cortex",
    note: "Deep-layer cortical intratelencephalic excitatory neurons (Isocortex).",
  },
  {
    cellType: "L5 Extratelencephalic Cortex Glutamatergic",
    placement: "region",
    regionKey: "cortex",
    note: "Layer 5 extratelencephalic projection neurons (Isocortex).",
  },
  {
    cellType: "CTX-CGE GABAergic",
    placement: "region",
    regionKey: "cortex",
    note: "CGE-derived cortical GABAergic interneurons.",
  },
  {
    cellType: "CA3 CA2-FC DG Glutamatergic",
    placement: "region",
    regionKey: "hippocampus",
    note: "Hippocampal CA3, CA2/fasciola cinerea, and dentate gyrus excitatory neurons (HPF).",
  },
  {
    cellType: "CNU-LGE LSX GABAergic",
    placement: "region",
    regionKey: "striatum",
    note: "LGE-derived striatal medium spiny neurons and lateral septal complex (Allen STR).",
  },
  {
    cellType: "MH-LH Thalamus Glutamatergic",
    placement: "region",
    regionKey: "thalamus",
    note: "Medial and lateral habenula (epithalamus, under Allen TH).",
  },
  {
    cellType: "Thalamus Prkcd Grin2c Glutamatergic",
    placement: "region",
    regionKey: "thalamus",
    note: "Thalamic relay excitatory neurons (Allen TH).",
  },
  {
    cellType: "Midbrain Glutamatergic",
    placement: "region",
    regionKey: "midbrain",
    note: "Midbrain excitatory neurons (Allen MB).",
  },
  {
    cellType: "Cerebellum GABAergic",
    placement: "region",
    regionKey: "cerebellum",
    note: "Cerebellar GABAergic neurons (Purkinje / interneurons; Allen CB).",
  },

  // Multi-region / span-crossing / pan-brain classes (11)
  {
    cellType: "L2-3 Intratelencephalic ENT PPP RSP Glutamatergic",
    placement: "multi",
    spans: ["cortex", "hippocampus"],
    note: "Spans retrosplenial isocortex (RSP) and retrohippocampal entorhinal/presubiculum (ENT/PPP, under Allen HPF).",
  },
  {
    cellType: "L2-3 Intratelencephalic PIR AON ENT Glutamatergic",
    placement: "multi",
    spans: ["cortex", "hippocampus"],
    note: "Spans olfactory cortex (PIR/AON) and entorhinal cortex (ENT, under Allen HPF).",
  },
  {
    cellType: "NP-CT-L6b-OB Glutamatergic",
    placement: "multi",
    spans: ["cortex", "olfactory_bulb"],
    note: "Combines deep cortical excitatory neurons (NP/CT/L6b) with olfactory bulb (OB) glutamatergic neurons.",
  },
  {
    cellType: "MEA LA CA1 DG Glutamatergic",
    placement: "multi",
    spans: ["hippocampus", "striatum", "cortex"],
    note: "Combines hippocampal (CA1, DG) with amygdalar nuclei (MEA under STR; LA under CTXsp).",
  },
  {
    cellType: "CNU-MGE GABAergic",
    placement: "multi",
    spans: ["striatum"],
    note: "Cerebral nuclei MGE GABAergic neurons span both striatum and pallidum (pallidum is unassigned in this sagittal view).",
  },
  {
    cellType: "CNU-HYa Hypothalamus GABAergic",
    placement: "multi",
    spans: ["striatum", "hypothalamus"],
    note: "Spans cerebral nuclei (CNU / BNST) and anterior hypothalamus (HYa).",
  },
  {
    cellType: "CNU-HYa Hypothalamus MM Glutamatergic",
    placement: "multi",
    spans: ["striatum", "hypothalamus"],
    note: "Spans cerebral nuclei (CNU) and hypothalamus including mammillary body (MM).",
  },
  {
    cellType: "Midbrain Pons Medulla GABAergic",
    placement: "multi",
    spans: ["midbrain", "hindbrain"],
    note: "Spans midbrain (MB) and pons/medulla (HB).",
  },
  {
    cellType: "Pons Medulla Pineal Glutamatergic",
    placement: "multi",
    spans: ["hindbrain"],
    note: "Spans pons/medulla (HB) plus pineal gland.",
  },
  {
    cellType: "Parvalbumin GABAergic",
    placement: "multi",
    spans: [],
    note: "Pan-brain parvalbumin-expressing interneurons (distributed across cortex, hippocampus, striatum, etc.).",
  },
  {
    cellType: "Somatostatin GABAergic",
    placement: "multi",
    spans: [],
    note: "Pan-brain somatostatin-expressing interneurons (distributed across cortex, hippocampus, striatum, hypothalamus, etc.).",
  },
];

export const SHI_CLASS_MAP: ReadonlyMap<string, ShiClassPlacement> = new Map(
  SHI_CELL_CLASSES.map((c) => [c.cellType, c]),
);

// ── Synchronized Anatomical Structure Hierarchy (Allen-style left rail) ──

export type StructureNode = {
  id: string;
  label: string;
  /** Clicking selects this region key (drawn or coarse) when set. */
  regionKey?: string;
  /** Optional Brodmann area key (human signal mode drill-down). */
  areaKey?: string;
  /** Nested anatomical children. */
  children?: readonly StructureNode[];
};

export const BRAIN_HIERARCHY: Readonly<Record<BrainView, readonly StructureNode[]>> = {
  human: [
    {
      id: "h-brain",
      label: "Whole brain",
      regionKey: "brain",
      children: [
        {
          id: "h-forebrain",
          label: "Forebrain",
          regionKey: "forebrain",
          children: [
            {
              id: "h-cortex",
              label: "Cerebral cortex",
              regionKey: "cortex",
              children: [
                {
                  id: "h-frontal",
                  label: "Frontal lobe",
                  regionKey: "frontal",
                  children: [
                    { id: "h-ba9", label: "BA9 · DLPFC", regionKey: "frontal", areaKey: "ba9" },
                    { id: "h-ba44_45", label: "BA44/45 · Broca's", regionKey: "frontal", areaKey: "ba44_45" },
                    { id: "h-ba4_6", label: "BA4/6 · Motor", regionKey: "frontal", areaKey: "ba4_6" },
                  ],
                },
                {
                  id: "h-parietal",
                  label: "Parietal lobe",
                  regionKey: "parietal",
                  children: [
                    { id: "h-ba3_1_2_5", label: "BA3/1/2/5 · S1", regionKey: "parietal", areaKey: "ba3_1_2_5" },
                    { id: "h-ba7", label: "BA7 · Sup. par.", regionKey: "parietal", areaKey: "ba7" },
                    { id: "h-ba39_40", label: "BA39/40 · Ang/SMG", regionKey: "parietal", areaKey: "ba39_40" },
                  ],
                },
                {
                  id: "h-temporal",
                  label: "Temporal lobe",
                  regionKey: "temporal",
                  children: [
                    { id: "h-ba41_42_22", label: "BA41/42/22 · STG", regionKey: "temporal", areaKey: "ba41_42_22" },
                    { id: "h-ba20_37", label: "BA20/37 · ITG/Fus", regionKey: "temporal", areaKey: "ba20_37" },
                    { id: "h-ba38", label: "BA38 · Temp. pole", regionKey: "temporal", areaKey: "ba38" },
                  ],
                },
                {
                  id: "h-occipital",
                  label: "Occipital lobe",
                  regionKey: "occipital",
                  children: [
                    { id: "h-ba17", label: "BA17 · V1", regionKey: "occipital", areaKey: "ba17" },
                  ],
                },
                {
                  id: "h-cingulate",
                  label: "Cingulate cortex",
                  regionKey: "cingulate",
                  children: [
                    { id: "h-ba24", label: "BA24 · ACC", regionKey: "cingulate", areaKey: "ba24" },
                  ],
                },
                {
                  id: "h-insula",
                  label: "Insula",
                  regionKey: "insula",
                },
              ],
            },
            { id: "h-hpf", label: "Hippocampal formation", regionKey: "hippocampus" },
            { id: "h-str", label: "Striatum", regionKey: "striatum" },
            { id: "h-th", label: "Thalamus", regionKey: "thalamus" },
            { id: "h-hy", label: "Hypothalamus", regionKey: "hypothalamus" },
          ],
        },
        { id: "h-mb", label: "Midbrain", regionKey: "midbrain" },
        {
          id: "h-hb-group",
          label: "Hindbrain",
          children: [
            { id: "h-cb", label: "Cerebellum", regionKey: "cerebellum" },
            { id: "h-hb", label: "Pons & medulla", regionKey: "hindbrain" },
          ],
        },
      ],
    },
  ],
  mouse: [
    {
      id: "m-brain",
      label: "Whole brain",
      regionKey: "brain",
      children: [
        {
          id: "m-forebrain",
          label: "Forebrain",
          regionKey: "forebrain",
          children: [
            { id: "m-ob", label: "Olfactory bulb", regionKey: "olfactory_bulb" },
            { id: "m-ctx", label: "Cerebral cortex", regionKey: "cortex" },
            { id: "m-hpf", label: "Hippocampal formation", regionKey: "hippocampus" },
            { id: "m-str", label: "Striatum", regionKey: "striatum" },
            { id: "m-th", label: "Thalamus", regionKey: "thalamus" },
            { id: "m-hy", label: "Hypothalamus", regionKey: "hypothalamus" },
          ],
        },
        { id: "m-mb", label: "Midbrain", regionKey: "midbrain" },
        {
          id: "m-hb-group",
          label: "Hindbrain",
          children: [
            { id: "m-cb", label: "Cerebellum", regionKey: "cerebellum" },
            { id: "m-hb", label: "Pons & medulla", regionKey: "hindbrain" },
          ],
        },
      ],
    },
  ],
};

// ── Signal colour mapping (strictly derived from lib/palette.ts) ─────────

/** Neutral fill for regions / parcels not assayed by the active dataset. */
export const UNASSAYED_FILL = "#f3f4f6";
/** Neutral fill for 0 DEGs / 0 datasets (reuses COVERAGE_BINS[0]). */
export const ZERO_SIGNAL_FILL = COVERAGE_BINS[0].fill;

/** Symmetric clamp (|log2FC|) for the human Gandal 2022 diverging RdBu ramp. */
export const LOGFC_CLAMP = 0.75;

/** Relative luminance of an RGB triple (WCAG 2.1), for choosing readable ink. */
function relLuminance([r, g, b]: RGB): number {
  const lin = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

export function inkForRgb(rgb: RGB): string {
  return relLuminance(rgb) < 0.36 ? "#ffffff" : "#1f2937";
}

/** Diverging RdBu colour for a log2FC value (blue = down, red = up). */
export function divergingLogFcPaint(
  log2fc: number | null,
  maxAbs = LOGFC_CLAMP,
): { fill: string; ink: string } {
  if (log2fc === null || !Number.isFinite(log2fc)) {
    return { fill: UNASSAYED_FILL, ink: "#1f2937" };
  }
  const t = 0.5 + 0.5 * Math.max(-1, Math.min(1, log2fc / maxAbs));
  const rgb = rampAt(RAMP_DIVERGING, t);
  return { fill: rgbCss(rgb), ink: inkForRgb(rgb) };
}

/**
 * Sequential Purples colour for # significant DEGs (Shi 2026 mouse perturbation
 * breadth), log10-scaled so both small (1–5 DEGs) and large (100+ DEGs) effects
 * remain distinguishable. 0 DEGs renders as neutral grey.
 */
export const DEG_SCALE_MAX = 200;

export function degCountPaint(nDegs: number): { fill: string; ink: string } {
  if (!Number.isFinite(nDegs) || nDegs <= 0) {
    return { fill: ZERO_SIGNAL_FILL, ink: "#1f2937" };
  }
  // Start at t = 0.22 for 1 DEG so a non-zero hit visibly separates from grey/white.
  const norm = Math.log10(1 + nDegs) / Math.log10(1 + DEG_SCALE_MAX);
  const t = 0.22 + 0.78 * Math.min(1, norm);
  const rgb = rampAt(RAMP_BREADTH, t);
  return { fill: rgbCss(rgb), ink: inkForRgb(rgb) };
}

/**
 * Sequential Purples colour matching the Cross-Modality Matrix `frac_sig` scale
 * (k / n = share of studies in a region reporting a significant effect).
 * Unassayed (n = 0) renders as neutral light grey; tested with 0 significant
 * hits (k = 0, n > 0) renders as ZERO_SIGNAL_FILL so "tested, 0 sig" stays
 * distinguishable from "not tested".
 */
export function fracSigPaint(
  k: number,
  n: number,
): { fill: string; ink: string } {
  if (!Number.isFinite(n) || n <= 0) {
    return { fill: UNASSAYED_FILL, ink: "#1f2937" };
  }
  if (!Number.isFinite(k) || k <= 0) {
    return { fill: ZERO_SIGNAL_FILL, ink: "#1f2937" };
  }
  const frac = Math.max(0, Math.min(1, k / n));
  // Anchor above 0.28 so any non-zero hit visibly stands apart from grey.
  const t = 0.28 + 0.72 * frac;
  const rgb = rampAt(RAMP_BREADTH, t);
  return { fill: rgbCss(rgb), ink: inkForRgb(rgb) };
}

/**
 * Diverging muted RdBu colour matching the Cross-Modality Matrix
 * `direction_agreement` scale: score = (nUp - nDown) / (nUp + nDown) in [-1, 1].
 * Blue = consistent down, red = consistent up, neutral grey = mixed or no direction.
 */
export function directionAgreementPaint(
  score: number | null,
): { fill: string; ink: string } {
  if (score === null || !Number.isFinite(score)) {
    return { fill: UNASSAYED_FILL, ink: "#1f2937" };
  }
  const t = 0.5 + 0.5 * Math.max(-1, Math.min(1, score));
  const rgb = rampAt(RAMP_DIRECTION_MUTED, t);
  return { fill: rgbCss(rgb), ink: inkForRgb(rgb) };
}

/** Cortical lobe keys on the human brain (used when mouse isocortex maps onto human cortex). */
export const HUMAN_CORTICAL_LOBE_KEYS: ReadonlySet<string> = new Set([
  "frontal",
  "parietal",
  "temporal",
  "occipital",
  "cingulate",
  "insula",
]);

/** Map a Shi 2026 mouse region key to the homologous human drawn region key(s). */
export function shiRegionToHumanKeys(shiRegionKey: string): readonly string[] {
  if (shiRegionKey === "cortex") return [...HUMAN_CORTICAL_LOBE_KEYS];
  if (shiRegionKey === "olfactory_bulb") return [];
  return [shiRegionKey];
}

/** Explicit Perturbed -> Target example queries shown in the Try: bar. */
export type SignalExampleQuery = {
  label: string;
  perturbed: string | null;
  target: string | null;
  hint: string;
};

/** Example queries for Dataset coverage (default mode): varied cortical target patterns + multi-region pairs. */
export const COVERAGE_EXAMPLE_QUERIES: readonly SignalExampleQuery[] = [
  {
    label: "→ NRXN1",
    perturbed: null,
    target: "NRXN1",
    hint: "Measured NRXN1: dense multi-lobe human cortex + subcortical coverage",
  },
  {
    label: "→ C4A",
    perturbed: null,
    target: "C4A",
    hint: "Measured C4A: lighter pan-cortical coverage across all 5 lobes",
  },
  {
    label: "→ CCL26",
    perturbed: null,
    target: "CCL26",
    hint: "Measured CCL26: frontal & temporal lobes only",
  },
  {
    label: "SIN3A → APLP1",
    perturbed: "SIN3A",
    target: "APLP1",
    hint: "Perturbed SIN3A → measured APLP1 across thalamus, midbrain, cerebellum & cortex",
  },
  {
    label: "CIC → PAFAH1B3",
    perturbed: "CIC",
    target: "PAFAH1B3",
    hint: "Perturbed CIC → measured PAFAH1B3 across thalamus, midbrain, striatum, cortex & forebrain",
  },
];

/** Example Perturbed → Target pairs for Effects across studies: varied regions & up/down directions. */
export const SIGNAL_EXAMPLE_QUERIES: readonly SignalExampleQuery[] = [
  {
    label: "ZBTB7A → ATP1B2",
    perturbed: "ZBTB7A",
    target: "ATP1B2",
    hint: "Upregulated across 15 Shi 2026 classes (thalamus, midbrain, cerebellum, hippocampus & cortex)",
  },
  {
    label: "SRSF1 → PSIP1",
    perturbed: "SRSF1",
    target: "PSIP1",
    hint: "Upregulated across 20 Shi 2026 classes (thalamus, midbrain, cerebellum, striatum & cortex)",
  },
  {
    label: "SIN3A → APLP1",
    perturbed: "SIN3A",
    target: "APLP1",
    hint: "Multi-study upregulated pair (thalamus, midbrain, cerebellum & cortex across Shi 2026 + Zheng 2026)",
  },
  {
    label: "CIC → PAFAH1B3",
    perturbed: "CIC",
    target: "PAFAH1B3",
    hint: "Multi-study upregulated pair (thalamus, midbrain, striatum, cortex & forebrain; no cerebellum)",
  },
  {
    label: "YY1 → WSB1",
    perturbed: "YY1",
    target: "WSB1",
    hint: "Downregulated across thalamus, midbrain, cerebellum & cortex (blue in Direction view)",
  },
];

/** Backwards-compatible alias kept for existing tests. */
export const SIGNAL_EXAMPLE_GENES: ReadonlyArray<{
  symbol: string;
  role: "perturbed" | "target";
  hint: string;
}> = [
  { symbol: "SETD1A", role: "perturbed", hint: "Perturbed SETD1A across studies" },
  { symbol: "SCN2A", role: "perturbed", hint: "Perturbed SCN2A across studies" },
  { symbol: "SHANK3", role: "perturbed", hint: "Perturbed SHANK3 across studies" },
  { symbol: "CNR1", role: "target", hint: "Measured target CNR1 across studies" },
  { symbol: "SERPINA3", role: "target", hint: "Measured target SERPINA3 across studies" },
];
