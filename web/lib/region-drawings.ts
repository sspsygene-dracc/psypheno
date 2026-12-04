// Registry of the /regions drawings. The geometry lives in vendored SVG files
// under web/public/regions/ (provenance and the file contract in
// web/public/regions/README.txt); what each shape *means* lives in
// lib/brain-regions.ts.

import type { BrainView } from "@/lib/brain-regions";

export type RegionDrawing = {
  /** URL key; also used for the view/section selector. */
  key: string;
  label: string;
  /** Accessible title. */
  title: string;
  /** Served path of the SVG (web/public/...). */
  src: string;
  /**
   * The SVG's viewBox width and height (the test checks they match), so the
   * page reserves the drawing's space before the file has loaded.
   */
  viewBox: [number, number];
  /** Caption under the drawing. */
  caption: string;
  /** Credit line required by the drawing's source, shown under it. */
  credit?: { text: string; href: string };
  /** Grouping for multi-view presentation ("surface" vs "coronal"). */
  group?: "surface" | "coronal";
  /** For coronal sections: normalized anterior (+1) -> posterior (-1) position for the 3D locator. */
  apPosition?: number;
  /** For Allen coronal sections: official Allen Human Reference Atlas section number. */
  sectionNumber?: number;
};

// ggsegDKT is CC0 (no credit required); we credit it anyway.
const DKT_CREDIT = {
  text: "Cortex: ggsegDKT (Klein & Tourville 2012), CC0 + anatomical brainstem & cerebellum",
  href: "https://github.com/ggseg/ggsegDKT",
};

const ALLEN_CREDIT = {
  text: "Image credit: Allen Institute",
  href: "https://alleninstitute.org/citation-policy/",
};

export const REGION_DRAWINGS: Readonly<Record<BrainView, readonly RegionDrawing[]>> = {
  human: [
    {
      key: "lateral",
      label: "Lateral",
      title: "Human brain, lateral view of the left hemisphere with cerebellum and brainstem",
      src: "/regions/human-lateral.svg",
      viewBox: [520, 424],
      caption:
        "Lateral view, left hemisphere · anterior ← · DKT cortical parcels grouped into lobes + cerebellum & brainstem",
      credit: DKT_CREDIT,
      group: "surface",
    },
    {
      key: "medial",
      label: "Midsagittal",
      title: "Human brain, midsagittal cross-section with corpus callosum, thalamus, hypothalamus, brainstem and cerebellum",
      src: "/regions/human-medial.svg",
      viewBox: [520, 424],
      caption:
        "Midsagittal section · anterior ← · medial cortex, corpus callosum, thalamus, hypothalamus, midbrain, pons/medulla & cerebellum",
      credit: DKT_CREDIT,
      group: "surface",
    },
    {
      key: "coronal-1",
      label: "1 · Prefrontal",
      title: "Allen Human Reference Atlas coronal section 550 (Prefrontal cortex & anterior cingulate)",
      src: "/regions/human-coronal-1.svg",
      viewBox: [380, 526.7],
      caption:
        "Allen Human Reference Atlas (34 yrs), coronal section 550 · left hemisphere (midline on left) · frontal gyri & anterior cingulate",
      credit: ALLEN_CREDIT,
      group: "coronal",
      apPosition: 0.64,
      sectionNumber: 550,
    },
    {
      key: "coronal-2",
      label: "2 · Striatum & Insula",
      title: "Allen Human Reference Atlas coronal section 978 (Frontal, temporal pole, insula & striatum)",
      src: "/regions/human-coronal-2.svg",
      viewBox: [380, 514.8],
      caption:
        "Allen Human Reference Atlas (34 yrs), coronal section 978 · left hemisphere (midline on left) · striatum, insula, temporal pole & frontal cortex",
      credit: ALLEN_CREDIT,
      group: "coronal",
      apPosition: 0.28,
      sectionNumber: 978,
    },
    {
      key: "coronal-3",
      label: "3 · Thalamus & Hippocampus",
      title: "Allen Human Reference Atlas coronal section 1409 (Thalamus, hypothalamus, hippocampus, striatum & insula)",
      src: "/regions/human-coronal-3.svg",
      viewBox: [380, 468.4],
      caption:
        "Allen Human Reference Atlas (34 yrs), coronal section 1409 · left hemisphere (midline on left) · thalamus, hypothalamus, hippocampus, striatum & insula",
      credit: ALLEN_CREDIT,
      group: "coronal",
      apPosition: -0.02,
      sectionNumber: 1409,
    },
    {
      key: "coronal-4",
      label: "4 · Midbrain & Hippocampus",
      title: "Allen Human Reference Atlas coronal section 1552 (Midbrain, thalamus, hippocampus & parietal/temporal cortex)",
      src: "/regions/human-coronal-4.svg",
      viewBox: [380, 524.4],
      caption:
        "Allen Human Reference Atlas (34 yrs), coronal section 1552 · left hemisphere (midline on left) · midbrain, thalamus, hippocampus & cortex",
      credit: ALLEN_CREDIT,
      group: "coronal",
      apPosition: -0.18,
      sectionNumber: 1552,
    },
    {
      key: "coronal-5",
      label: "5 · Cerebellum & Brainstem",
      title: "Allen Human Reference Atlas coronal section 2079 (Cerebellum, pons/medulla, occipital & parietal cortex)",
      src: "/regions/human-coronal-5.svg",
      viewBox: [380, 572.7],
      caption:
        "Allen Human Reference Atlas (34 yrs), coronal section 2079 · left hemisphere (midline on left) · cerebellum, pons/medulla & posterior cortex",
      credit: ALLEN_CREDIT,
      group: "coronal",
      apPosition: -0.52,
      sectionNumber: 2079,
    },
  ],
  mouse: [
    {
      key: "sagittal",
      label: "Sagittal",
      title: "Mouse brain, sagittal section (Allen Mouse Brain Atlas, P56)",
      src: "/regions/mouse-sagittal.svg",
      viewBox: [520, 271.1],
      caption:
        "Allen Mouse Brain Atlas, P56 sagittal reference atlas, section 172 · anterior to the left · Allen structures merged into the regions our datasets are tagged with",
      credit: ALLEN_CREDIT,
      group: "surface",
    },
  ],
};

/** Region keys an SVG drawing marks clickable (its data-region values). */
export function svgRegionKeys(svg: string): string[] {
  return Array.from(new Set(Array.from(svg.matchAll(/data-region="([^"]+)"/g), (m) => m[1])));
}
