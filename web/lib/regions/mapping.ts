import { COVERAGE_BINS, IN_VITRO } from "@/lib/palette";
import { closureHits } from "./ontology-overrides";
import { REGIONS, type BrainView, type RegionDef } from "./region-defs";
import type { RegionDataset } from "./sources";

/** Tagged with the region's terms (or a subregion / curated member). */
export function isSpecific(d: RegionDataset, r: RegionDef): boolean {
  if (r.exact && (d.anatomy ?? []).some((t) => r.exact!.includes(t.id))) return true;
  return r.match.some((id) => closureHits(d.anatomy_closure, id));
}

/**
 * Datasets whose internal cell-type / region column resolves specific brain
 * structures beyond their coarse table-level UBERON tag. Kept in sync with
 * `/api/region-signal` so Dataset coverage and Effects across studies always
 * agree on which structures a study assays.
 */
export const CELL_CLASS_RESOLVED_REGIONS: Readonly<
  Record<string, Readonly<Record<BrainView, readonly string[]>>>
> = {
  shi_2026_deseq2: {
    // 5 unambiguous subcortical/cerebellar Allen classes + whole isocortex + multi-region pan-brain classes
    human: ["hippocampus", "striatum", "thalamus", "midbrain", "cerebellum", "cortex", "brain"],
    mouse: ["cortex", "hippocampus", "striatum", "thalamus", "midbrain", "cerebellum", "brain"],
  },
};

/**
 * Resolve one row-level UBERON term list (+ optional closure) to the region
 * key(s) of a view: matching drawn regions, else the narrowest coarse bucket.
 */
export function uberonClosureToRegionKeys(
  ids: readonly string[],
  closure: readonly string[] | undefined,
  view: BrainView,
): string[] {
  const effectiveClosure = closure && closure.length > 0 ? closure : ids;
  const fake: RegionDataset = {
    table_name: "",
    gene_species: "human",
    anatomy: ids.map((id) => ({ id, label: id })),
    anatomy_closure: effectiveClosure,
  };
  const regions = REGIONS[view];
  const drawn = regions
    .filter((r) => r.kind === "drawn" && isSpecific(fake, r))
    .map((r) => r.key);
  if (drawn.length > 0) return drawn;
  const coarse = regions.find((r) => r.kind === "coarse" && isSpecific(fake, r));
  return coarse ? [coarse.key] : [];
}

/**
 * Where a dataset goes on a view:
 *   1. DB-driven `anatomy_map` (union of all mapped row-level UBERON terms),
 *   2. Fallback `CELL_CLASS_RESOLVED_REGIONS` for DBs predating `anatomy_map`,
 *   3. Drawn regions matched by table-level `anatomy` / `anatomy_closure`,
 *   4. Narrowest coarse bucket, else "not region-specific" (`none`).
 */
export function placeOnView(d: RegionDataset, view: BrainView): string[] {
  if (d.anatomy_map && Object.keys(d.anatomy_map).length > 0) {
    const out = new Set<string>();
    for (const [val, ids] of Object.entries(d.anatomy_map)) {
      const closure = d.anatomy_map_closure?.[val];
      for (const k of uberonClosureToRegionKeys(ids, closure, view)) out.add(k);
    }
    if (out.size > 0) return Array.from(out);
  }
  const resolved = CELL_CLASS_RESOLVED_REGIONS[d.table_name]?.[view];
  if (resolved && resolved.length > 0) return [...resolved];
  const regions = REGIONS[view];
  const drawn = regions.filter((r) => r.kind === "drawn" && isSpecific(d, r)).map((r) => r.key);
  if (drawn.length > 0) return drawn;
  const coarse = regions.find((r) => r.kind === "coarse" && isSpecific(d, r));
  return [coarse ? coarse.key : "none"];
}

export type RegionTally<D> = {
  /** Placed here. */
  specific: D[];
  /** Drawn regions: from a coarse bucket / enclosing region that spans this one. */
  broader: D[];
};

/**
 * Per-region dataset lists for a view, over the datasets passed in (the
 * caller applies the source toggle and, in the gene view, the gene filter).
 * Every region of the view gets an entry; empty ones are drawn grey.
 */
export function regionTallies<D extends RegionDataset>(
  datasets: readonly D[],
  view: BrainView,
  regionOverrides?: ReadonlyMap<string, readonly string[]>,
): Map<string, RegionTally<D>> {
  const out = new Map<string, RegionTally<D>>();
  for (const r of REGIONS[view]) out.set(r.key, { specific: [], broader: [] });
  for (const d of datasets) {
    const override = regionOverrides?.get(d.table_name);
    const keys =
      override && override.length > 0
        ? override.filter((k) => out.has(k))
        : placeOnView(d, view);
    for (const k of keys) out.get(k)!.specific.push(d);
  }
  for (const r of REGIONS[view]) {
    if (r.kind !== "drawn") continue;
    const t = out.get(r.key)!;
    const seen = new Set(t.specific.map((d) => d.table_name));
    const add = (ds: readonly D[]) => {
      for (const d of ds) {
        if (seen.has(d.table_name)) continue;
        seen.add(d.table_name);
        t.broader.push(d);
      }
    };
    for (const k of r.inside ?? []) add(out.get(k)!.specific);
    for (const c of REGIONS[view]) {
      if (c.kind === "coarse" && (c.covers ?? []).includes(r.key)) add(out.get(c.key)!.specific);
    }
  }
  return out;
}

/** /matrix restricted to some source tables (By study view). */
export function matrixTablesHref(tables: readonly string[]): string {
  return `/matrix?tables=${tables.map(encodeURIComponent).join(",")}`;
}

/** Fill for a region with `n` tissue datasets (single-hue sequential). */
export const COUNT_BINS = COVERAGE_BINS;

/** Fill for a region that has in-vitro datasets only (plus the dashed ring). */
export const IN_VITRO_ONLY_FILL = IN_VITRO.fillOnly;
/** Dashed ring / border colour that marks in-vitro data. */
export const IN_VITRO_STROKE = IN_VITRO.stroke;

export function countFill(n: number): string {
  let fill = COUNT_BINS[0].fill;
  for (const b of COUNT_BINS) if (n >= b.min) fill = b.fill;
  return fill;
}

/** Text colour that reads on countFill(n). */
export function countInk(n: number): string {
  let ink = COUNT_BINS[0].ink;
  for (const b of COUNT_BINS) if (n >= b.min) ink = b.ink;
  return ink;
}

/**
 * Fill for a region from its tissue / in-vitro counts: the count ramp over
 * tissue datasets only; in-vitro-only regions get a pale violet (and the
 * page adds the dashed in-vitro ring), so organoids never read as tissue.
 */
export function regionFill(tissue: number, inVitro: number): string {
  if (tissue === 0 && inVitro > 0) return IN_VITRO_ONLY_FILL;
  return countFill(tissue);
}
