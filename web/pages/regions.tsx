import type { GetServerSideProps } from "next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/router";
import type { Dataset } from "@/components/DatasetItem";
import InfoTooltip from "@/components/InfoTooltip";
import PageLayout from "@/components/PageLayout";
import {
  Brain3DLocator,
  type LocatorSection,
} from "@/components/regions/Brain3DLocator";
import BrainDrawing, {
  type BrainHoverInfo,
  type ParcelRing,
  type RegionPaint,
  type Ring,
} from "@/components/regions/BrainDrawing";
import { CoarseBuckets } from "@/components/regions/CoarseBuckets";
import {
  HumanSignalLegend,
  MouseSignalLegend,
  RegionLegend,
} from "@/components/regions/RegionLegend";
import type { AssayLabeler, GeneInPanel } from "@/components/regions/RegionPanel";
import { GeneBanner, RegionQueryBar } from "@/components/regions/RegionQueryBar";
import {
  GandalBrodmannChart,
  ShiMultiRegionPanel,
} from "@/components/regions/RegionalSignalChart";
import { RegionIntro, RegionSelectionPanel } from "@/components/regions/RegionSelectionPanel";
import {
  RegionStructureTree,
  type TreeNodeMeta,
} from "@/components/regions/RegionStructureTree";
import {
  SignalInspectorPanel,
  type SignalQueryRole,
} from "@/components/regions/SignalInspectorPanel";
import styles from "@/components/regions/regions.module.css";
import {
  ALL_SOURCES,
  IN_VITRO_STROKE,
  REGIONS,
  SOURCES,
  countInk,
  datasetSource,
  datasetsWithGene,
  filterBySources,
  findRegion,
  parseSources,
  regionFill,
  regionTallies,
  sourcesParam,
  splitInVitro,
  type RegionDef,
  type SourceKey,
} from "@/lib/brain-regions";
import { REGIONS_ENABLED } from "@/lib/features";
import { BOX, ERROR_TEXT, IN_VITRO, TOGGLE_ON } from "@/lib/palette";
import { REGION_DRAWINGS, type RegionDrawing } from "@/lib/region-drawings";
import {
  DKT_TO_GANDAL_AREA,
  GANDAL_AREAS,
  HUMAN_CORTICAL_LOBE_KEYS,
  UNASSAYED_FILL,
  ZERO_SIGNAL_FILL,
  degCountPaint,
  divergingLogFcPaint,
  formatDktParcel,
  shiRegionToHumanKeys,
  type GandalContrast,
  type StructureNode,
} from "@/lib/regions/signal-defs";
import type { GeneRegionsResponse } from "@/pages/api/gene-regions";
import type { Modality } from "@/pages/api/modalities";
import type { RegionGenesResponse } from "@/pages/api/region-genes";
import type { RegionSignalResponse } from "@/pages/api/region-signal";

/**
 * /regions — Human Brain Atlas Explorer.
 *
 * One unified human brain (covering cerebral cortex, subcortical forebrain,
 * midbrain, cerebellum, and pons/medulla) shown either as:
 *   - Surface & midsagittal views (side-by-side Lateral + Midsagittal), or
 *   - 5 official Allen Human Reference Atlas coronal sections (anterior -> posterior),
 * paired with an interactive 3D human brain section locator.
 *
 * Two explicit modes (never silently switched behind the user's back):
 *   1. Dataset coverage (?mode=coverage, default) — counts of matching datasets
 *      per brain structure via cross-species UBERON terms.
 *   2. Gene signal map (?mode=signal) — quantitative regional values:
 *        - Measured (target) gene: Gandal 2022 human postmortem cortical log2FC & FDR.
 *        - Perturbed gene: Shi 2026 mouse whole-brain Perturb-seq DEG counts on
 *          homologous human structures.
 *        - Perturbed + target pair: Shi 2026 pair log2FC & FDR on homologous
 *          human structures.
 */

type PageMode = "coverage" | "signal";
type AtlasPresentation = "surface" | "coronal";

const ATLAS_TABS: readonly { key: AtlasPresentation; label: string }[] = [
  { key: "surface", label: "Surface & midsagittal" },
  { key: "coronal", label: "Coronal sections (Allen)" },
];

const COVERAGE_TOOLTIP =
  "Dataset coverage: colours each brain structure (light to dark blue) by the number of tissue datasets sampling that region. Dashed violet outlines mark in-vitro models (organoids, iPSC-derived cells) placed by intended regional identity. Entering a gene restricts counts to datasets containing that gene.";

const SIGNAL_TOOLTIP =
  "Gene signal map: paints quantitative per-region measurements onto the brain for a queried gene. Measured gene only: human postmortem cortical log2FC (blue = down, red = up; green outline = FDR < 0.05; Gandal 2022). Perturbed gene only: significant DEG counts (FDR < 0.05, purple scale; Shi 2026 mouse in vivo Perturb-seq on homologous human structures). Perturbed + measured pair: directional log2FC for that exact pair across Shi 2026 cell classes.";

function parseContrast(q: Record<string, unknown>): GandalContrast {
  return q.contrast === "dup15q" ? "dup15q" : "asd";
}

function parseAtlas(q: Record<string, unknown>): AtlasPresentation {
  return q.atlas === "coronal" ? "coronal" : "surface";
}

function parseSlice(q: Record<string, unknown>, maxIdx: number): number {
  const raw = typeof q.slice === "string" ? Number.parseInt(q.slice, 10) : 2;
  if (!Number.isFinite(raw)) return Math.min(2, maxIdx);
  return Math.max(0, Math.min(maxIdx, raw));
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function countText(tissue: number, inVitro: number): string {
  return inVitro === 0 ? String(tissue) : `${tissue} + ${inVitro}`;
}

function fmtShortLogFc(v: number | null): string {
  if (v === null) return "—";
  return `${v > 0 ? "+" : ""}${v.toFixed(2)}`;
}

function fmtShortFdr(v: number | null): string {
  if (v === null) return "—";
  if (v < 0.0001) return v.toExponential(1);
  return v.toFixed(3);
}

function humanToShiKey(humanKey: string): string {
  return HUMAN_CORTICAL_LOBE_KEYS.has(humanKey) ? "cortex" : humanKey;
}

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);

// Prototype page: 404 unless the build enables it (lib/features.ts).
export const getServerSideProps: GetServerSideProps = async () =>
  REGIONS_ENABLED ? { props: {} } : { notFound: true };

export default function RegionsPage() {
  const router = useRouter();
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [assayTypes, setAssayTypes] = useState<Record<string, string>>({});
  const [modalities, setModalities] = useState<Modality[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [bucketHover, setBucketHover] = useState<string | null>(null);
  const [hoverInfo, setHoverInfo] = useState<BrainHoverInfo | null>(null);
  const [hoveredAreaKey, setHoveredAreaKey] = useState<string | null>(null);
  const [multiHoverSpans, setMultiHoverSpans] = useState<readonly string[] | null>(null);
  const [selectedMultiClass, setSelectedMultiClass] = useState<string | null>(null);

  const [genes, setGenes] = useState<RegionGenesResponse | null>(null);
  const [genesLoading, setGenesLoading] = useState(false);
  const [geneData, setGeneData] = useState<GeneRegionsResponse | null>(null);
  const [geneLoading, setGeneLoading] = useState(false);
  const [signalData, setSignalData] = useState<RegionSignalResponse | null>(null);
  const [signalLoading, setSignalLoading] = useState(false);
  const atlasTabRefs = useRef<Partial<Record<AtlasPresentation, HTMLButtonElement | null>>>({});

  const allHumanDrawings = REGION_DRAWINGS.human;
  const surfaceDrawings = useMemo(
    () => allHumanDrawings.filter((d) => d.group !== "coronal"),
    [allHumanDrawings],
  );
  const coronalDrawings = useMemo(
    () => allHumanDrawings.filter((d) => d.group === "coronal"),
    [allHumanDrawings],
  );

  const atlas = parseAtlas(router.query);
  const sliceIndex = parseSlice(router.query, Math.max(0, coronalDrawings.length - 1));
  const activeCoronal: RegionDrawing | undefined = coronalDrawings[sliceIndex];
  const visibleDrawings: readonly RegionDrawing[] =
    atlas === "coronal" && activeCoronal ? [activeCoronal] : surfaceDrawings;

  const contrast = parseContrast(router.query);
  const sources = useMemo(() => parseSources(router.query.sources), [router.query.sources]);

  const qPerturbed = str(router.query.perturbed);
  const qTarget = str(router.query.target);
  const qGene = qPerturbed || qTarget ? null : str(router.query.gene);
  const geneMode = !!(qPerturbed || qTarget || qGene);
  const geneKey = geneMode ? `${qPerturbed ?? ""}|${qTarget ?? ""}|${qGene ?? ""}` : "";

  // Explicit mode only: default to "coverage" so entering a gene never surprises the user.
  const mode: PageMode = str(router.query.mode) === "signal" ? "signal" : "coverage";

  const queryRole: "none" | "perturbed" | "target" | "pair" | "either" =
    qPerturbed && qTarget
      ? "pair"
      : qPerturbed
        ? "perturbed"
        : qTarget
          ? "target"
          : qGene
            ? "either"
            : "none";

  const signalRole: SignalQueryRole =
    qPerturbed && qTarget
      ? "pair"
      : qPerturbed
        ? "perturbed"
        : qTarget || qGene
          ? "target"
          : "none";

  const regionParam = str(router.query.region);
  const areaParam = str(router.query.area);
  const selection: RegionDef | null = useMemo(() => {
    if (!regionParam) return null;
    return (
      findRegion("human", regionParam) ??
      REGIONS.human.find((x) => x.uberon === regionParam && x.kind === "drawn") ??
      null
    );
  }, [regionParam]);

  // Load dataset catalog for coverage mode & excluded count.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch("/api/full-datasets").then((r) => {
        if (!r.ok) throw new Error(`Failed: ${r.status}`);
        return r.json();
      }),
      fetch("/api/assay-types").then((r) => (r.ok ? r.json() : { assayTypes: {} })),
      fetch("/api/modalities").then((r) => (r.ok ? r.json() : { modalities: [] })),
    ])
      .then(([ds, at, mo]) => {
        if (cancelled) return;
        setDatasets(ds.datasets ?? []);
        setAssayTypes(at.assayTypes ?? {});
        setModalities(mo.modalities ?? []);
      })
      .catch((e) => !cancelled && setError(e?.message || "Failed to load datasets"))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, []);

  const assayLabel: AssayLabeler = useMemo(() => {
    const byAssay = new Map<string, string>();
    for (const m of modalities)
      for (const a of m.assayTypes) if (!byAssay.has(a)) byAssay.set(a, m.label);
    return (d: Dataset) => {
      const a = (d.assay ?? "").split(",")[0]?.trim() ?? "";
      if (!a) return "Other";
      return byAssay.get(a) ?? assayTypes[a] ?? a;
    };
  }, [modalities, assayTypes]);

  // Coverage gene filter: fetch tables matching query.
  useEffect(() => {
    if (!geneKey) {
      setGeneData(null);
      return;
    }
    const ctrl = new AbortController();
    const params = new URLSearchParams();
    if (qPerturbed) params.set("perturbed", qPerturbed);
    if (qTarget) params.set("target", qTarget);
    if (qGene) params.set("gene", qGene);
    setGeneLoading(true);
    fetch(`/api/gene-regions?${params.toString()}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: GeneRegionsResponse) => setGeneData(j))
      .catch((e) => {
        if (e?.name !== "AbortError") {
          setGeneData({
            perturbed: null,
            target: null,
            either: null,
            notFound: [],
            tables: [],
            excluded: [],
          });
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setGeneLoading(false);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geneKey]);

  // Quantitative regional signal: fetch whenever any gene query is active.
  useEffect(() => {
    if (!geneKey) {
      setSignalData(null);
      setSelectedMultiClass(null);
      return;
    }
    const ctrl = new AbortController();
    const params = new URLSearchParams();
    if (qPerturbed) params.set("perturbed", qPerturbed);
    if (qTarget) params.set("target", qTarget);
    if (qGene) params.set("gene", qGene);
    setSignalLoading(true);
    fetch(`/api/region-signal?${params.toString()}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: RegionSignalResponse) => {
        setSignalData(j);
        setSelectedMultiClass(null);
      })
      .catch((e) => {
        if (e?.name !== "AbortError") setSignalData(null);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setSignalLoading(false);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geneKey]);

  const geneRoles = useMemo(
    () => new Map((geneData?.tables ?? []).map((t) => [t.table, t])),
    [geneData],
  );
  const gene: GeneInPanel | null =
    geneMode && geneData && geneData.notFound.length === 0
      ? {
          perturbed: geneData.perturbed,
          target: geneData.target,
          either: geneData.either,
          roles: geneRoles,
        }
      : null;

  const candidates = useMemo(
    () =>
      (geneMode ? (geneData ? datasetsWithGene(datasets, geneRoles) : []) : datasets).filter(
        (d) => datasetSource(d) !== null,
      ),
    [geneMode, geneData, datasets, geneRoles],
  );
  const viewDatasets = useMemo(() => filterBySources(candidates, sources), [candidates, sources]);
  const sourceCounts = useMemo(() => {
    const m = new Map<SourceKey, number>();
    for (const d of candidates) {
      const s = datasetSource(d);
      if (s) m.set(s, (m.get(s) ?? 0) + 1);
    }
    return m;
  }, [candidates]);

  const tallies = useMemo(() => regionTallies(viewDatasets, "human"), [viewDatasets]);
  const coarse = REGIONS.human.filter((r) => r.kind === "coarse");
  const noneRegion = REGIONS.human.find((r) => r.kind === "none")!;

  // Count of datasets excluded from the brain map (no anatomy tag + non-brain anatomy like whole organism).
  const excludedCount = useMemo(() => {
    const allTallies = regionTallies(
      datasets.filter((d) => datasetSource(d) !== null),
      "human",
    );
    const noAnatomy = datasets.filter((d) => datasetSource(d) === null).length;
    const nonBrain = allTallies.get(noneRegion.key)?.specific.length ?? 0;
    return noAnatomy + nonBrain;
  }, [datasets, noneRegion.key]);

  const setQuery = useCallback(
    (patch: Record<string, string | null>) => {
      const q: Record<string, string> = {};
      for (const [k, v] of Object.entries({ ...router.query, ...patch })) {
        if (typeof v === "string" && v !== "") q[k] = v;
      }
      delete q.species;
      delete q.side;
      delete q.view;
      if (q.mode === "coverage") delete q.mode;
      if (q.atlas === "surface") delete q.atlas;
      if (q.atlas !== "coronal") delete q.slice;
      if (q.contrast === "asd") delete q.contrast;
      void router.replace({ pathname: router.pathname, query: q }, undefined, {
        shallow: true,
        scroll: false,
      });
    },
    [router],
  );

  const selectRegion = useCallback(
    (key: string | null, areaKey: string | null = null) => {
      setSelectedMultiClass(null);
      setQuery({ region: key, area: areaKey });
    },
    [setQuery],
  );

  const toggleSource = (s: SourceKey) => {
    const next = new Set(sources);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    if (next.size === 0) return;
    setQuery({ sources: sourcesParam(next) });
  };

  // Fetch perturbed genes for the open region in coverage mode.
  const panel = selection ? (tallies.get(selection.key) ?? { specific: [], broader: [] }) : null;
  const panelTablesKey =
    mode === "coverage" && panel
      ? Array.from(new Set([...panel.specific, ...panel.broader].map((d) => d.table_name)))
          .sort()
          .join(",")
      : "";

  useEffect(() => {
    if (!panelTablesKey) {
      setGenes(null);
      return;
    }
    const ctrl = new AbortController();
    setGenesLoading(true);
    fetch(`/api/region-genes?tables=${encodeURIComponent(panelTablesKey)}`, {
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: RegionGenesResponse) => setGenes(j))
      .catch((e) => {
        if (e?.name !== "AbortError") setGenes({ available: false, tables: [], notInMatrix: [] });
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setGenesLoading(false);
      });
    return () => ctrl.abort();
  }, [panelTablesKey]);

  const matrixTables = useMemo(
    () => new Set((genes?.tables ?? []).map((t) => t.sourceTable)),
    [genes],
  );

  const humanAreaStats = useMemo(
    () => new Map((signalData?.human.areas ?? []).map((a) => [a.key, a])),
    [signalData],
  );

  const activeTargetSignal =
    mode === "signal" &&
    signalRole === "target" &&
    !!signalData?.found &&
    signalData.human.inTable;
  const activePertSignal =
    mode === "signal" && signalRole === "perturbed" && !!signalData?.found;
  const activePairSignal =
    mode === "signal" && signalRole === "pair" && !!signalData?.found && !!signalData.pair;

  // Check whether the queried gene has quantitative signal (for the subtle hint in Coverage mode).
  const hasQuantitativeSignal = useMemo(() => {
    if (!signalData?.found) return false;
    if (signalRole === "target") return signalData.human.inTable;
    if (signalRole === "perturbed") return signalData.mouse.inShi;
    if (signalRole === "pair") return (signalData.pair?.totalHits ?? 0) > 0;
    return false;
  }, [signalData, signalRole]);

  // ── SVG Paint callbacks ────────────────────────────────────────────────
  const paintRegion = useCallback(
    (key: string): RegionPaint => {
      const label = findRegion("human", key)?.label ?? key;

      if (mode === "signal") {
        if (activeTargetSignal) {
          // On Allen coronal slices (which lack data-dkt), paint cortical lobes by strongest-magnitude area;
          // on Surface views, paintParcel overrides every DKT parcel individually.
          const lobeAreas = GANDAL_AREAS.filter((a) => a.lobeKey === key);
          if (atlas === "coronal" && lobeAreas.length > 0) {
            let bestLfc: number | null = null;
            for (const a of lobeAreas) {
              const v = humanAreaStats.get(a.key)?.[contrast].log2fc ?? null;
              if (v !== null && (bestLfc === null || Math.abs(v) > Math.abs(bestLfc))) {
                bestLfc = v;
              }
            }
            const p = divergingLogFcPaint(bestLfc);
            return {
              fill: p.fill,
              ink: p.ink,
              countText: "",
              ariaLabel: `${label}: strongest Brodmann area log2FC ${fmtShortLogFc(bestLfc)}`,
            };
          }
          return {
            fill: UNASSAYED_FILL,
            ink: "#1f2937",
            countText: "",
            ariaLabel: `${label}: not individually assayed in Gandal 2022`,
          };
        }

        if (activePertSignal) {
          const shiKey = humanToShiKey(key);
          const n = signalData?.mouse.regions[shiKey]?.nDegs ?? 0;
          const p = degCountPaint(n);
          const cortexNote = HUMAN_CORTICAL_LOBE_KEYS.has(key)
            ? " (Shi 2026 whole isocortex)"
            : "";
          return {
            fill: p.fill,
            ink: p.ink,
            countText: HUMAN_CORTICAL_LOBE_KEYS.has(key)
              ? ""
              : n > 0
                ? n.toLocaleString()
                : "0",
            ariaLabel: `${label}${cortexNote}: ${n.toLocaleString()} DEGs (FDR < 0.05)`,
          };
        }

        if (activePairSignal) {
          const shiKey = humanToShiKey(key);
          const pr = signalData?.pair?.regions[shiKey] ?? null;
          if (!pr || pr.log2fc === null) {
            return {
              fill: ZERO_SIGNAL_FILL,
              ink: "#1f2937",
              countText: "",
              ariaLabel: `${label}: no significant pair hit (FDR < 0.05)`,
            };
          }
          const p = divergingLogFcPaint(pr.log2fc);
          return {
            fill: p.fill,
            ink: p.ink,
            countText: HUMAN_CORTICAL_LOBE_KEYS.has(key) ? "" : fmtShortLogFc(pr.log2fc),
            ariaLabel: `${label}: pair log2FC ${fmtShortLogFc(pr.log2fc)}, min FDR ${fmtShortFdr(pr.minFdr)}`,
          };
        }

        return {
          fill: UNASSAYED_FILL,
          ink: "#1f2937",
          countText: "",
          ariaLabel: `${label}: enter a gene to view quantitative signal`,
        };
      }

      // Coverage mode
      const { tissue, inVitro } = splitInVitro(tallies.get(key)?.specific ?? []);
      return {
        fill: regionFill(tissue.length, inVitro.length),
        ink: tissue.length > 0 ? countInk(tissue.length) : "#1f2937",
        countText: countText(tissue.length, inVitro.length),
        ariaLabel: `${label}: ${plural(tissue.length, "tissue dataset")}${
          inVitro.length ? `, ${inVitro.length} in vitro` : ""
        }`,
      };
    },
    [
      mode,
      activeTargetSignal,
      activePertSignal,
      activePairSignal,
      atlas,
      humanAreaStats,
      contrast,
      signalData,
      tallies,
    ],
  );

  const paintParcel = useMemo(() => {
    if (!activeTargetSignal) return undefined;
    return (dkt: string, regionKey: string): RegionPaint | null => {
      const area = DKT_TO_GANDAL_AREA.get(dkt);
      const dktLabel = formatDktParcel(dkt);
      if (!area) {
        return {
          fill: UNASSAYED_FILL,
          ink: "#1f2937",
          countText: "",
          ariaLabel: `${dktLabel} (${regionKey}): not individually assayed in Gandal 2022`,
        };
      }
      const stat = humanAreaStats.get(area.key)?.[contrast] ?? null;
      const p = divergingLogFcPaint(stat?.log2fc ?? null);
      return {
        fill: p.fill,
        ink: p.ink,
        countText: "",
        ariaLabel: `${dktLabel} (approx. ${area.shortLabel}): log2FC ${fmtShortLogFc(stat?.log2fc ?? null)}, FDR ${fmtShortFdr(stat?.fdr ?? null)}`,
      };
    };
  }, [activeTargetSignal, humanAreaStats, contrast]);

  // ── Overlay Rings ──────────────────────────────────────────────────────
  const rings: Ring[] = useMemo(() => {
    const out: Ring[] = [];
    if (mode === "coverage") {
      for (const r of REGIONS.human) {
        if (r.kind !== "drawn") continue;
        if (splitInVitro(tallies.get(r.key)?.specific ?? []).inVitro.length > 0) {
          out.push({ key: r.key, style: "invitro" });
        }
      }
      const bucket =
        findRegion("human", bucketHover ?? "") ?? (selection?.kind === "coarse" ? selection : null);
      for (const k of bucket?.covers ?? []) out.push({ key: k, style: "cover" });
    } else if (activePertSignal || activePairSignal) {
      // Green significance ring on pair hits with FDR < 0.05
      if (activePairSignal && signalData?.pair) {
        for (const [shiKey, pr] of Object.entries(signalData.pair.regions)) {
          if (pr.minFdr !== null && pr.minFdr < 0.05) {
            for (const hk of shiRegionToHumanKeys(shiKey)) {
              out.push({ key: hk, style: "significant" });
            }
          }
        }
      }
      const spanTargets =
        multiHoverSpans ??
        (selectedMultiClass
          ? signalData?.mouse.multiRegionClasses.find((c) => c.cellType === selectedMultiClass)
              ?.spans ?? null
          : null);
      for (const shiKey of spanTargets ?? []) {
        for (const hk of shiRegionToHumanKeys(shiKey)) {
          out.push({ key: hk, style: "cover" });
        }
      }
    }

    if (hoverInfo?.regionKey && !hoveredAreaKey) {
      out.push({ key: hoverInfo.regionKey, style: "hover" });
    }
    if (selection?.kind === "drawn" && !(activeTargetSignal && areaParam)) {
      out.push({ key: selection.key, style: "selected" });
    }
    return out;
  }, [
    mode,
    tallies,
    bucketHover,
    selection,
    activePertSignal,
    activePairSignal,
    signalData,
    multiHoverSpans,
    selectedMultiClass,
    hoverInfo,
    hoveredAreaKey,
    activeTargetSignal,
    areaParam,
  ]);

  const parcelRings: ParcelRing[] = useMemo(() => {
    if (!activeTargetSignal) return [];
    const out: ParcelRing[] = [];
    for (const area of GANDAL_AREAS) {
      const fdr = humanAreaStats.get(area.key)?.[contrast].fdr ?? null;
      if (fdr !== null && fdr < 0.05) {
        for (const dkt of area.dktParcels) out.push({ dkt, style: "significant" });
      }
    }
    const hoverArea = hoveredAreaKey
      ? GANDAL_AREAS.find((a) => a.key === hoveredAreaKey)
      : hoverInfo?.dkt
        ? DKT_TO_GANDAL_AREA.get(hoverInfo.dkt)
        : undefined;
    if (hoverArea) {
      for (const dkt of hoverArea.dktParcels) out.push({ dkt, style: "hover" });
    }
    if (areaParam) {
      const selArea = GANDAL_AREAS.find((a) => a.key === areaParam);
      if (selArea) {
        for (const dkt of selArea.dktParcels) out.push({ dkt, style: "selected" });
      }
    }
    return out;
  }, [activeTargetSignal, humanAreaStats, contrast, hoveredAreaKey, hoverInfo, areaParam]);

  // ── Structure Tree Metadata ────────────────────────────────────────────
  const getTreeNodeMeta = useCallback(
    (node: StructureNode): TreeNodeMeta | null => {
      if (mode === "signal") {
        if (signalRole === "target") {
          if (node.areaKey) {
            const stat = humanAreaStats.get(node.areaKey)?.[contrast] ?? null;
            if (!activeTargetSignal || !stat) return { fill: UNASSAYED_FILL, valueText: "—" };
            const sig = stat.fdr !== null && stat.fdr < 0.05;
            return {
              fill: divergingLogFcPaint(stat.log2fc).fill,
              valueText: fmtShortLogFc(stat.log2fc),
              significant: sig,
              title: `${node.label}: log2FC ${fmtShortLogFc(stat.log2fc)}, FDR ${fmtShortFdr(stat.fdr)}`,
            };
          }
          if (node.regionKey === "cortex" && activeTargetSignal && signalData?.human.wholeCortex) {
            const wc = signalData.human.wholeCortex[contrast];
            return {
              fill: divergingLogFcPaint(wc.log2fc).fill,
              valueText: fmtShortLogFc(wc.log2fc),
              significant: wc.fdr !== null && wc.fdr < 0.05,
              title: `Whole cortex: log2FC ${fmtShortLogFc(wc.log2fc)}, FDR ${fmtShortFdr(wc.fdr)}`,
            };
          }
          if (node.regionKey && findRegion("human", node.regionKey)?.kind === "drawn") {
            const lobeAreas = GANDAL_AREAS.filter((a) => a.lobeKey === node.regionKey);
            if (!activeTargetSignal || lobeAreas.length === 0) {
              return { fill: UNASSAYED_FILL, valueText: lobeAreas.length === 0 ? "n/a" : "—" };
            }
            const sigN = lobeAreas.filter((a) => {
              const fdr = humanAreaStats.get(a.key)?.[contrast].fdr;
              return fdr !== null && fdr !== undefined && fdr < 0.05;
            }).length;
            let bestLfc: number | null = null;
            for (const a of lobeAreas) {
              const v = humanAreaStats.get(a.key)?.[contrast].log2fc ?? null;
              if (v !== null && (bestLfc === null || Math.abs(v) > Math.abs(bestLfc))) bestLfc = v;
            }
            return {
              fill: divergingLogFcPaint(bestLfc).fill,
              valueText: `${sigN}/${lobeAreas.length}`,
              significant: sigN > 0,
              title: `${node.label}: ${sigN} of ${lobeAreas.length} Brodmann areas at FDR < 0.05`,
            };
          }
          return null;
        }

        if (signalRole === "perturbed") {
          if (!node.regionKey) return null;
          if (node.regionKey === "cortex") {
            const n = activePertSignal ? (signalData?.mouse.regions.cortex?.nDegs ?? 0) : 0;
            return {
              fill: activePertSignal ? degCountPaint(n).fill : ZERO_SIGNAL_FILL,
              valueText: activePertSignal ? n.toLocaleString() : "—",
              title: `Cerebral cortex (Shi 2026 mouse whole isocortex): ${n.toLocaleString()} DEGs`,
            };
          }
          if (HUMAN_CORTICAL_LOBE_KEYS.has(node.regionKey)) {
            const n = activePertSignal ? (signalData?.mouse.regions.cortex?.nDegs ?? 0) : 0;
            return {
              fill: activePertSignal ? degCountPaint(n).fill : ZERO_SIGNAL_FILL,
              valueText: "ctx",
              title: `${node.label}: inherits whole-cortex Shi 2026 count (${n.toLocaleString()} DEGs; no lobe breakdown)`,
            };
          }
          const rDef = findRegion("human", node.regionKey);
          if (!rDef || rDef.kind !== "drawn") return null;
          const n = activePertSignal ? (signalData?.mouse.regions[node.regionKey]?.nDegs ?? 0) : 0;
          return {
            fill: activePertSignal ? degCountPaint(n).fill : ZERO_SIGNAL_FILL,
            valueText: activePertSignal ? n.toLocaleString() : "—",
            title: `${rDef.label}: ${n.toLocaleString()} DEGs (FDR < 0.05)`,
          };
        }

        if (signalRole === "pair") {
          if (!node.regionKey) return null;
          const shiKey = humanToShiKey(node.regionKey);
          const pr = activePairSignal ? (signalData?.pair?.regions[shiKey] ?? null) : null;
          const rDef = findRegion("human", node.regionKey);
          if (node.regionKey !== "cortex" && (!rDef || rDef.kind !== "drawn")) return null;
          if (!pr || pr.log2fc === null) {
            return { fill: ZERO_SIGNAL_FILL, valueText: "—" };
          }
          return {
            fill: divergingLogFcPaint(pr.log2fc).fill,
            valueText: fmtShortLogFc(pr.log2fc),
            significant: pr.minFdr !== null && pr.minFdr < 0.05,
            title: `${node.label}: pair log2FC ${fmtShortLogFc(pr.log2fc)}, FDR ${fmtShortFdr(pr.minFdr)}`,
          };
        }

        return null;
      }

      // Coverage mode
      if (!node.regionKey) return null;
      const items = tallies.get(node.regionKey)?.specific ?? [];
      const { tissue, inVitro } = splitInVitro(items);
      return {
        fill: regionFill(tissue.length, inVitro.length),
        inVitro: inVitro.length > 0,
        valueText: countText(tissue.length, inVitro.length),
        title: `${node.label}: ${plural(tissue.length, "tissue dataset")}${
          inVitro.length ? `, ${inVitro.length} in vitro` : ""
        }`,
      };
    },
    [
      mode,
      signalRole,
      humanAreaStats,
      contrast,
      activeTargetSignal,
      signalData,
      activePertSignal,
      activePairSignal,
      tallies,
    ],
  );

  // ── Live Anchored Hover Readout ────────────────────────────────────────
  const hoverReadout = useMemo(() => {
    if (hoveredAreaKey && activeTargetSignal) {
      const area = GANDAL_AREAS.find((a) => a.key === hoveredAreaKey);
      const stat = area ? humanAreaStats.get(area.key)?.[contrast] : null;
      if (area) {
        return {
          primary: area.label,
          sub: area.dktParcels.length ? "Highlighted on DKT surface" : "Chart only (not in DKT)",
          metric: stat
            ? `log2FC ${fmtShortLogFc(stat.log2fc)} · FDR ${fmtShortFdr(stat.fdr)}`
            : "—",
        };
      }
    }
    if (!hoverInfo) return null;
    const region = findRegion("human", hoverInfo.regionKey);
    const regionLabel = region?.label ?? hoverInfo.regionKey;
    const subStructure = hoverInfo.dkt
      ? `DKT parcel: ${formatDktParcel(hoverInfo.dkt)}`
      : hoverInfo.allenAcronym
        ? `Allen structure: ${hoverInfo.allenAcronym}${hoverInfo.allenName ? ` (${hoverInfo.allenName})` : ""}`
        : undefined;

    if (mode === "signal") {
      if (activeTargetSignal) {
        const area = hoverInfo.dkt ? DKT_TO_GANDAL_AREA.get(hoverInfo.dkt) : undefined;
        if (hoverInfo.dkt && !area) {
          return {
            primary: formatDktParcel(hoverInfo.dkt),
            sub: `${regionLabel} · Not individually assayed in Gandal 2022`,
            metric: "Not assayed",
          };
        }
        if (area) {
          const stat = humanAreaStats.get(area.key)?.[contrast] ?? null;
          return {
            primary: `${formatDktParcel(hoverInfo.dkt!)} · approx. ${area.shortLabel}`,
            sub: regionLabel,
            metric: stat
              ? `log2FC ${fmtShortLogFc(stat.log2fc)} · FDR ${fmtShortFdr(stat.fdr)}${
                  stat.fdr !== null && stat.fdr < 0.05 ? " *" : ""
                }`
              : "—",
          };
        }
        const lobeAreas = GANDAL_AREAS.filter((a) => a.lobeKey === hoverInfo.regionKey);
        return {
          primary: regionLabel,
          sub: subStructure,
          metric:
            lobeAreas.length > 0
              ? `${lobeAreas.length} Brodmann area${lobeAreas.length === 1 ? "" : "s"} (click to inspect)`
              : "Not assayed in Gandal 2022",
        };
      }

      if (activePertSignal) {
        const shiKey = humanToShiKey(hoverInfo.regionKey);
        const n = signalData?.mouse.regions[shiKey]?.nDegs ?? 0;
        return {
          primary: HUMAN_CORTICAL_LOBE_KEYS.has(hoverInfo.regionKey)
            ? `${regionLabel} (whole cortex)`
            : regionLabel,
          sub: subStructure ?? "Shi 2026 mouse in vivo (homologous structure)",
          metric: `${n.toLocaleString()} DEGs (FDR < 0.05)`,
        };
      }

      if (activePairSignal) {
        const shiKey = humanToShiKey(hoverInfo.regionKey);
        const pr = signalData?.pair?.regions[shiKey] ?? null;
        return {
          primary: regionLabel,
          sub: subStructure,
          metric:
            pr && pr.log2fc !== null
              ? `log2FC ${fmtShortLogFc(pr.log2fc)} · FDR ${fmtShortFdr(pr.minFdr)}`
              : "No significant pair hit",
        };
      }

      return {
        primary: regionLabel,
        sub: subStructure,
        metric: "Enter a gene above",
      };
    }

    const { tissue, inVitro } = splitInVitro(tallies.get(hoverInfo.regionKey)?.specific ?? []);
    return {
      primary: regionLabel,
      sub: subStructure,
      metric: `${plural(tissue.length, "tissue dataset")}${inVitro.length ? ` + ${inVitro.length} in vitro` : ""}`,
    };
  }, [
    hoveredAreaKey,
    activeTargetSignal,
    humanAreaStats,
    contrast,
    hoverInfo,
    mode,
    activePertSignal,
    activePairSignal,
    signalData,
    tallies,
  ]);

  // 3D Locator state synced to the active 2D view / coronal slice.
  const locatorSection: LocatorSection = useMemo(() => {
    if (atlas === "coronal" && activeCoronal) {
      return {
        kind: "coronal",
        apPosition: activeCoronal.apPosition ?? 0,
        label: `Coronal ${activeCoronal.label}`,
        sectionNumber: activeCoronal.sectionNumber ?? 0,
      };
    }
    return {
      kind: "surface",
      label: "Lateral + Midsagittal plane",
    };
  }, [atlas, activeCoronal]);

  return (
    <PageLayout title="Brain Atlas Explorer — SSPsyGene" maxWidth={1440}>
      <h1 className={styles.title}>Brain Atlas Explorer</h1>
      <p className={styles.introCopy}>
        Explore SSPsyGene&rsquo;s datasets and regional gene signals on a unified
        human brain (surface, midsagittal, and Allen Human Reference Atlas coronal
        sections). Use the <strong>Dataset coverage</strong> and{" "}
        <strong>Gene signal map</strong> toggles below to switch between dataset
        counts and quantitative differential expression / perturbation readouts.
      </p>

      <RegionQueryBar
        perturbed={qPerturbed}
        target={qTarget}
        onChange={(p) => {
          setQuery({
            ...p,
            gene: null,
            region: null,
            area: null,
          });
        }}
        onPickExample={(ex) => {
          setSelectedMultiClass(null);
          if (ex.role === "perturbed") {
            setQuery({
              perturbed: ex.symbol,
              target: null,
              gene: null,
              mode: "signal",
              atlas: "coronal",
              slice: "3",
              region: null,
              area: null,
            });
          } else {
            setQuery({
              perturbed: null,
              target: ex.symbol,
              gene: null,
              mode: "signal",
              atlas: null,
              slice: null,
              region: null,
              area: null,
            });
          }
        }}
      />

      {geneMode && mode === "coverage" && (
        <>
          <GeneBanner
            loading={geneLoading}
            data={geneData}
            query={{ perturbed: qPerturbed, target: qTarget, gene: qGene }}
            datasets={datasets}
            shown={viewDatasets}
            candidates={candidates}
          />
          {hasQuantitativeSignal && (
            <div className={styles.speciesBanner} style={BOX.info}>
              <span>
                Quantitative regional data is available for this query.
              </span>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => setQuery({ mode: "signal" })}
              >
                Switch to Gene signal map →
              </button>
            </div>
          )}
        </>
      )}

      <div className={styles.modeBar}>
        <div className={styles.controlsRow} style={{ marginBottom: 0 }}>
          <div role="group" aria-label="Display mode" className={styles.modeGroup}>
            <span className={styles.modeBtnWrap}>
              <button
                type="button"
                data-mode-btn="coverage"
                aria-pressed={mode === "coverage"}
                onClick={() => {
                  setSelectedMultiClass(null);
                  setQuery({ mode: "coverage", area: null });
                }}
                className={styles.toggleBtn}
                style={
                  mode === "coverage"
                    ? {
                        background: TOGGLE_ON.background,
                        color: TOGGLE_ON.color,
                        borderColor: TOGGLE_ON.background,
                      }
                    : undefined
                }
              >
                Dataset coverage
              </button>
              <InfoTooltip
                size={14}
                label="About Dataset coverage mode"
                text={COVERAGE_TOOLTIP}
              />
            </span>
            <span className={styles.modeBtnWrap} style={{ marginLeft: 6 }}>
              <button
                type="button"
                data-mode-btn="signal"
                aria-pressed={mode === "signal"}
                onClick={() => {
                  setSelectedMultiClass(null);
                  setQuery({ mode: "signal", area: null });
                }}
                className={styles.toggleBtn}
                style={
                  mode === "signal"
                    ? {
                        background: TOGGLE_ON.background,
                        color: TOGGLE_ON.color,
                        borderColor: TOGGLE_ON.background,
                      }
                    : undefined
                }
              >
                Gene signal map
              </button>
              <InfoTooltip
                size={14}
                label="About Gene signal map mode"
                text={SIGNAL_TOOLTIP}
              />
            </span>
          </div>

          <div
            role="tablist"
            aria-label="Anatomical view"
            className={styles.tabList}
            style={{ marginLeft: 12 }}
          >
            {ATLAS_TABS.map((t, idx) => {
              const active = atlas === t.key;
              return (
                <button
                  key={t.key}
                  id={`atlas-tab-${t.key}`}
                  ref={(el) => {
                    atlasTabRefs.current[t.key] = el;
                  }}
                  role="tab"
                  type="button"
                  aria-selected={active}
                  aria-controls="brain-tabpanel"
                  tabIndex={active ? 0 : -1}
                  onClick={() => {
                    setHoverInfo(null);
                    setHoveredAreaKey(null);
                    setQuery({
                      atlas: t.key === "surface" ? null : t.key,
                      slice: t.key === "coronal" ? String(sliceIndex) : null,
                    });
                  }}
                  onKeyDown={(e) => {
                    let next: AtlasPresentation | null = null;
                    if (e.key === "ArrowRight") {
                      next = ATLAS_TABS[(idx + 1) % ATLAS_TABS.length].key;
                    } else if (e.key === "ArrowLeft") {
                      next = ATLAS_TABS[(idx - 1 + ATLAS_TABS.length) % ATLAS_TABS.length].key;
                    } else if (e.key === "Home") {
                      next = ATLAS_TABS[0].key;
                    } else if (e.key === "End") {
                      next = ATLAS_TABS[ATLAS_TABS.length - 1].key;
                    }
                    if (next) {
                      e.preventDefault();
                      setQuery({
                        atlas: next === "surface" ? null : next,
                        slice: next === "coronal" ? String(sliceIndex) : null,
                      });
                      atlasTabRefs.current[next]?.focus();
                    }
                  }}
                  className={styles.toggleBtn}
                  style={
                    active
                      ? {
                          background: TOGGLE_ON.background,
                          color: TOGGLE_ON.color,
                          borderColor: TOGGLE_ON.background,
                        }
                      : undefined
                  }
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {mode === "coverage" && (
        <div role="group" aria-label="Data sources" className={styles.sourcesRow}>
          <span className={styles.sourcesLabel}>Show data from:</span>
          {SOURCES.map((s) => {
            const on = sources.has(s.key);
            const inVitro = s.key === "in_vitro";
            return (
              <button
                key={s.key}
                type="button"
                data-source-chip={s.key}
                aria-pressed={on}
                title={s.description}
                onClick={() => toggleSource(s.key)}
                className={styles.sourceChip}
                style={{
                  border: inVitro ? `1.5px dashed ${IN_VITRO_STROKE}` : "1.5px solid #9ca3af",
                  background: on
                    ? inVitro
                      ? IN_VITRO.pill.background
                      : TOGGLE_ON.background
                    : "#ffffff",
                  color: on ? (inVitro ? IN_VITRO.pill.color : TOGGLE_ON.color) : "#6b7280",
                }}
              >
                {on ? "✓ " : ""}
                {s.label} ({sourceCounts.get(s.key) ?? 0})
              </button>
            );
          })}
          {sources.size < ALL_SOURCES.length && (
            <button
              type="button"
              onClick={() => setQuery({ sources: null })}
              className={styles.linkBtn}
            >
              all sources
            </button>
          )}
        </div>
      )}

      {error && <p style={{ color: ERROR_TEXT }}>{error}</p>}

      <div id="brain-tabpanel" role="tabpanel" aria-labelledby={`atlas-tab-${atlas}`}>
        <div className={styles.explorerGrid}>
          {/* ── Left Rail: 3D Section Locator + Synchronized Structure Hierarchy ── */}
          <div className={styles.treeColumn}>
            <Brain3DLocator section={locatorSection} />
            <RegionStructureTree
              view="human"
              showBrodmannChildren={mode === "signal" && signalRole === "target"}
              selectedRegionKey={selection?.key ?? null}
              selectedAreaKey={areaParam}
              hoveredRegionKey={hoverInfo?.regionKey ?? null}
              hoveredAreaKey={hoveredAreaKey}
              getNodeMeta={getTreeNodeMeta}
              onHover={(target) => {
                if (!target) {
                  setHoverInfo(null);
                  setHoveredAreaKey(null);
                  setBucketHover(null);
                  return;
                }
                if (target.areaKey) {
                  setHoveredAreaKey(target.areaKey);
                  setHoverInfo(target.regionKey ? { regionKey: target.regionKey } : null);
                } else if (target.regionKey) {
                  setHoveredAreaKey(null);
                  const r = findRegion("human", target.regionKey);
                  if (r?.kind === "coarse") {
                    setBucketHover(target.regionKey);
                    setHoverInfo(null);
                  } else {
                    setBucketHover(null);
                    setHoverInfo({ regionKey: target.regionKey });
                  }
                }
              }}
              onSelect={(target) => {
                if (target.regionKey) selectRegion(target.regionKey, target.areaKey ?? null);
              }}
            />
          </div>

          {/* ── Center Stage: Multi-view 2D Brain Canvas + Scrubber + Charts ── */}
          <div className={styles.canvasColumn}>
            <div className={styles.card}>
              {mode === "signal" && signalRole === "none" && (
                <div className={styles.signalPromptBox}>
                  Enter a <strong>perturbed</strong> gene, a <strong>measured</strong> gene,
                  or <strong>both</strong> above (or click an example chip like{" "}
                  <strong>SETD1A</strong>, <strong>SCN2A</strong>, or <strong>CNTNAP2</strong>)
                  to paint quantitative regional signal onto the brain.
                </div>
              )}
              {mode === "signal" && signalRole !== "none" && signalLoading && (
                <div className={styles.signalPromptBox}>
                  Loading quantitative regional signal…
                </div>
              )}
              {mode === "signal" &&
                signalRole !== "none" &&
                !signalLoading &&
                signalData &&
                !signalData.found && (
                  <div className={styles.signalPromptBox}>
                    No gene matched &ldquo;{signalData.query}&rdquo; in the portal database.
                  </div>
                )}

              {(activePertSignal || activePairSignal) && (
                <div className={styles.speciesBanner} style={BOX.info}>
                  <span>
                    <strong>Mouse in vivo Perturb-seq (Shi et al. 2026)</strong> displayed on
                    homologous human brain structures.
                  </span>
                  {atlas === "surface" && (
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={() => setQuery({ atlas: "coronal", slice: "3" })}
                    >
                      View Coronal sections (Hippocampus &amp; Striatum) →
                    </button>
                  )}
                </div>
              )}

              {/* Coronal section scrubber (Allen Human Reference Atlas) */}
              {atlas === "coronal" && coronalDrawings.length > 0 && (
                <div className={styles.coronalBar} data-coronal-scrubber>
                  <div className={styles.coronalSliderRow}>
                    <span>Anterior</span>
                    <input
                      type="range"
                      min={0}
                      max={coronalDrawings.length - 1}
                      step={1}
                      value={sliceIndex}
                      aria-label="Coronal section position (anterior to posterior)"
                      className={styles.coronalSlider}
                      onChange={(e) => setQuery({ atlas: "coronal", slice: e.target.value })}
                    />
                    <span>Posterior</span>
                  </div>
                  <div className={styles.coronalPills} role="group" aria-label="Coronal sections">
                    {coronalDrawings.map((d, idx) => {
                      const active = idx === sliceIndex;
                      return (
                        <button
                          key={d.key}
                          type="button"
                          data-coronal-pill={idx}
                          aria-pressed={active}
                          className={styles.coronalPill}
                          style={
                            active
                              ? {
                                  background: TOGGLE_ON.background,
                                  color: TOGGLE_ON.color,
                                  borderColor: TOGGLE_ON.background,
                                }
                              : undefined
                          }
                          onClick={() => setQuery({ atlas: "coronal", slice: String(idx) })}
                        >
                          {d.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Anchored live hover inspect bar */}
              <div className={styles.hoverBar} aria-live="polite" data-hover-bar>
                {hoverReadout ? (
                  <>
                    <span>
                      <span className={styles.hoverBarPrimary}>{hoverReadout.primary}</span>
                      {hoverReadout.sub && (
                        <span className={styles.hoverBarSub}>· {hoverReadout.sub}</span>
                      )}
                    </span>
                    <span className={styles.hoverBarMetric}>{hoverReadout.metric}</span>
                  </>
                ) : (
                  <span className={styles.hoverBarPlaceholder}>
                    Hover any region or structure to inspect its exact anatomy and values; click to pin details.
                  </span>
                )}
              </div>

              {/* 2D Brain Drawings */}
              <div
                className={
                  visibleDrawings.length > 1
                    ? styles.dualBrainGrid
                    : styles.coronalCanvasWrap
                }
              >
                {visibleDrawings.map((d) => (
                  <div key={d.key} className={styles.brainPane}>
                    <div className={styles.brainPaneLabel}>
                      <span>{d.label}</span>
                      <span className={styles.brainPaneSub}>
                        {d.key === "lateral"
                          ? "Left hemisphere · anterior ←"
                          : d.key === "medial"
                            ? "Midsagittal · anterior ←"
                            : `Allen Human sec. ${d.sectionNumber} · left hemi (← midline)`}
                      </span>
                    </div>
                    <BrainDrawing
                      drawing={d}
                      paint={paintRegion}
                      paintParcel={d.group === "surface" ? paintParcel : undefined}
                      rings={rings}
                      parcelRings={d.group === "surface" ? parcelRings : undefined}
                      selectedKey={selection?.kind === "drawn" ? selection.key : null}
                      showLabels={mode === "coverage"}
                      onHoverSub={(info) => {
                        setHoverInfo(info);
                        setHoveredAreaKey(null);
                      }}
                      onSelect={(k) => {
                        if (!activeTargetSignal) selectRegion(k, null);
                      }}
                      onSelectSub={(info) => {
                        if (activeTargetSignal) {
                          const area = info.dkt ? DKT_TO_GANDAL_AREA.get(info.dkt) : undefined;
                          selectRegion(info.regionKey, area?.key ?? null);
                        }
                      }}
                    />
                  </div>
                ))}
              </div>

              <div className={styles.legendRow}>
                {mode === "signal" ? (
                  signalRole === "perturbed" ? (
                    <MouseSignalLegend />
                  ) : (
                    <HumanSignalLegend />
                  )
                ) : (
                  <RegionLegend />
                )}
                <span className={styles.drawingCaption}>
                  {visibleDrawings[0]?.credit && (
                    <a
                      href={visibleDrawings[0].credit.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.drawingCreditLink}
                    >
                      {visibleDrawings[0].credit.text}
                    </a>
                  )}
                </span>
              </div>

              {mode === "coverage" && (
                <CoarseBuckets
                  view="human"
                  buckets={coarse}
                  tallies={tallies}
                  selectedKey={selection?.key ?? null}
                  onHover={setBucketHover}
                  onSelect={(k) => selectRegion(k, null)}
                />
              )}

              {activeTargetSignal && signalData && (
                <GandalBrodmannChart
                  geneSymbol={signalData.targetGene?.symbol ?? signalData.gene?.symbol ?? ""}
                  contrast={contrast}
                  onContrastChange={(c) => setQuery({ contrast: c === "asd" ? null : c })}
                  wholeCortex={signalData.human.wholeCortex}
                  areas={signalData.human.areas}
                  selectedAreaKey={areaParam}
                  hoveredAreaKey={hoveredAreaKey}
                  onHoverArea={setHoveredAreaKey}
                  onSelectArea={(aKey, lobeKey) => selectRegion(lobeKey, aKey)}
                />
              )}

              {activePertSignal && signalData && (
                <ShiMultiRegionPanel
                  geneSymbol={signalData.perturbedGene?.symbol ?? signalData.gene?.symbol ?? ""}
                  classes={signalData.mouse.multiRegionClasses}
                  selectedClass={selectedMultiClass}
                  onHoverSpans={setMultiHoverSpans}
                  onSelectClass={(ct) => {
                    setSelectedMultiClass(ct);
                    setQuery({ region: null, area: null });
                  }}
                />
              )}
            </div>
          </div>

          {/* ── Right Rail: Inspector & Timeless Explainer Panel ── */}
          <div className={styles.inspectorColumn}>
            <div aria-live="polite" className={styles.visuallyHidden}>
              {selection && panel && mode === "coverage"
                ? `Selected ${selection.label}: ${plural(panel.specific.length, "dataset")}`
                : ""}
            </div>
            <div className={styles.card}>
              {mode === "signal" ? (
                <SignalInspectorPanel
                  signalRole={signalRole}
                  signal={signalData}
                  contrast={contrast}
                  selectedRegionKey={selection?.key ?? null}
                  selectedAreaKey={areaParam}
                  selectedMultiClass={selectedMultiClass}
                  excludedCount={excludedCount}
                  onClose={() => {
                    setSelectedMultiClass(null);
                    selectRegion(null, null);
                  }}
                />
              ) : loading ? (
                <p className={styles.loadingText}>Loading datasets…</p>
              ) : selection && panel ? (
                <RegionSelectionPanel
                  region={selection}
                  view="human"
                  specific={panel.specific}
                  broader={panel.broader}
                  assayLabel={assayLabel}
                  matrixTables={matrixTables}
                  genes={genes}
                  genesLoading={genesLoading}
                  gene={gene}
                  onClose={() => selectRegion(null, null)}
                />
              ) : (
                <RegionIntro
                  datasets={viewDatasets}
                  queryRole={queryRole}
                  excludedCount={excludedCount}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </PageLayout>
  );
}
