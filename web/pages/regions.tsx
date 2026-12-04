import type { GetServerSideProps } from "next";
import { useCallback, useEffect, useMemo, useState } from "react";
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
  type RegionPaint,
  type Ring,
} from "@/components/regions/BrainDrawing";
import {
  CoarseBuckets,
  type CoarseBucketPaint,
} from "@/components/regions/CoarseBuckets";
import {
  RegionLegend,
  StudyEffectsLegend,
} from "@/components/regions/RegionLegend";
import type { AssayLabeler, GeneInPanel } from "@/components/regions/RegionPanel";
import { GeneBanner, RegionQueryBar } from "@/components/regions/RegionQueryBar";
import { RegionIntro, RegionSelectionPanel } from "@/components/regions/RegionSelectionPanel";
import {
  RegionStructureTree,
  type TreeNodeMeta,
} from "@/components/regions/RegionStructureTree";
import {
  SignalInspectorPanel,
  type EffectsMetric,
  type RegionEffectSummary,
  type SignalQueryRole,
} from "@/components/regions/SignalInspectorPanel";
import styles from "@/components/regions/regions.module.css";
import {
  ALL_SOURCES,
  REGIONS,
  SOURCES,
  countInk,
  datasetSource,
  datasetsWithGene,
  filterBySources,
  findRegion,
  isInVitroSource,
  parseSources,
  regionFill,
  regionTallies,
  sourcesParam,
  splitInVitro,
  type RegionDef,
  type SourceKey,
} from "@/lib/brain-regions";
import { REGIONS_ENABLED } from "@/lib/features";
import { BOX, ERROR_TEXT, IN_VITRO, SIGNIFICANT_ROW } from "@/lib/palette";
import { REGION_DRAWINGS, type RegionDrawing } from "@/lib/region-drawings";
import {
  UNASSAYED_FILL,
  directionAgreementPaint,
  formatDktParcel,
  fracSigPaint,
  type StructureNode,
} from "@/lib/regions/signal-defs";
import type { GeneRegionsResponse } from "@/pages/api/gene-regions";
import type { Modality } from "@/pages/api/modalities";
import type { RegionGenesResponse } from "@/pages/api/region-genes";
import type {
  RegionSignalResponse,
  StudyRegionEffect,
} from "@/pages/api/region-signal";

/**
 * /regions — Human Brain Atlas Explorer.
 *
 * One unified human brain (covering cerebral cortex, subcortical forebrain,
 * midbrain, cerebellum, and pons/medulla) shown either as:
 *   - Surface & midsagittal views (side-by-side Lateral + Midsagittal planes), or
 *   - Coronal sections (Allen) — all 5 official Allen Human Reference Atlas
 *     coronal sections in a grid, paired with a multi-plane 3D locator.
 *
 * Two explicit modes (canonical radio buttons; never silently switched):
 *   1. Dataset coverage (?mode=coverage, default) — counts of matching datasets
 *      per brain structure via cross-species UBERON terms. Supports unfiltered,
 *      perturbed-only, target-only, or pair queries.
 *   2. Effects across studies (?mode=signal) — requires BOTH a Perturbed gene
 *      and a Measured (target) gene, mirroring the Cross-Modality Matrix's
 *      "by readout across studies" k/n significance share & direction agreement
 *      across every brain-tagged dataset.
 */

type PageMode = "coverage" | "signal";
type AtlasPresentation = "surface" | "coronal";

const ATLAS_OPTIONS: readonly { key: AtlasPresentation; label: string }[] = [
  { key: "surface", label: "Surface & midsagittal" },
  { key: "coronal", label: "Coronal sections (Allen)" },
];

const COVERAGE_TOOLTIP =
  "Dataset coverage: colours each brain structure (light to dark blue) by the number of tissue datasets sampling that region. Datasets tagged only to whole cortex, forebrain, or whole brain (including in-vitro organoids and iPSC neurons) sit in the broader-region cards below. Entering a gene restricts counts to datasets containing that gene.";

const SIGNAL_TOOLTIP =
  "Effects across studies: requires both a Perturbed gene and a Measured (target) gene, mirroring the Cross-Modality Matrix's 'by readout across studies' view by brain region. Shades each brain structure and broader-region card by k / n — the share of studies testing that pair in that region that found a significant effect (FDR < 0.05, or nominal p < 0.05 if no FDR is published) — or by direction agreement (blue = down, red = up).";

function parseAtlas(q: Record<string, unknown>): AtlasPresentation {
  return q.atlas === "coronal" ? "coronal" : "surface";
}

function parseMetric(q: Record<string, unknown>): EffectsMetric {
  return q.metric === "direction" ? "direction" : "frac_sig";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function countText(tissue: number, inVitro: number): string {
  return inVitro === 0 ? String(tissue) : `${tissue} + ${inVitro}`;
}

function fmtDirectionShort(reg: RegionEffectSummary): string {
  if (reg.nUp > 0 && reg.nDown > 0) return `mixed (${reg.nUp}↑ ${reg.nDown}↓)`;
  if (reg.nUp > 0) return `${reg.nUp}↑ up`;
  if (reg.nDown > 0) return `${reg.nDown}↓ down`;
  return "no direction";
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
  const [hoveredSurfacePane, setHoveredSurfacePane] = useState<"lateral" | "medial" | null>(null);
  const [hoveredCoronalSlice, setHoveredCoronalSlice] = useState<number | null>(null);

  const [genes, setGenes] = useState<RegionGenesResponse | null>(null);
  const [genesLoading, setGenesLoading] = useState(false);
  const [geneData, setGeneData] = useState<GeneRegionsResponse | null>(null);
  const [geneLoading, setGeneLoading] = useState(false);
  const [signalData, setSignalData] = useState<RegionSignalResponse | null>(null);
  const [signalLoading, setSignalLoading] = useState(false);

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
  const visibleDrawings: readonly RegionDrawing[] =
    atlas === "coronal" ? coronalDrawings : surfaceDrawings;

  const sources = useMemo(() => parseSources(router.query.sources), [router.query.sources]);

  const qPerturbed = str(router.query.perturbed);
  const qTarget = str(router.query.target);
  const qGene = qPerturbed || qTarget ? null : str(router.query.gene);
  const geneMode = !!(qPerturbed || qTarget || qGene);
  const geneKey = geneMode ? `${qPerturbed ?? ""}|${qTarget ?? ""}|${qGene ?? ""}` : "";
  const pairKey = qPerturbed && qTarget ? `${qPerturbed}|${qTarget}` : "";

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

  const activeMetric: EffectsMetric = parseMetric(router.query);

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

  // Load dataset catalog for coverage mode, source counts, and excluded count.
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

  // SSPsyGene-wide regional pair effects: fetched ONLY when both perturbed & target are supplied.
  useEffect(() => {
    if (!pairKey || !qPerturbed || !qTarget) {
      setSignalData(null);
      setSignalLoading(false);
      return;
    }
    const ctrl = new AbortController();
    const params = new URLSearchParams({
      perturbed: qPerturbed,
      target: qTarget,
    });
    setSignalData(null);
    setSignalLoading(true);
    fetch(`/api/region-signal?${params.toString()}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: RegionSignalResponse) => setSignalData(j))
      .catch((e) => {
        if (e?.name !== "AbortError") setSignalData(null);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setSignalLoading(false);
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pairKey]);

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

  const catalogSourceCounts = useMemo(() => {
    const m = new Map<SourceKey, number>();
    for (const d of datasets) {
      const s = datasetSource(d);
      if (s) m.set(s, (m.get(s) ?? 0) + 1);
    }
    return m;
  }, [datasets]);

  const visibleSources = useMemo(
    () =>
      SOURCES.filter(
        (s) => (catalogSourceCounts.get(s.key) ?? 0) > 0 || datasets.length === 0,
      ),
    [catalogSourceCounts, datasets.length],
  );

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

  const hasDrawnInVitro = useMemo(
    () =>
      REGIONS.human.some(
        (r) =>
          r.kind === "drawn" &&
          splitInVitro(tallies.get(r.key)?.specific ?? []).inVitro.length > 0,
      ),
    [tallies],
  );

  const excludedCount = useMemo(() => {
    const allTallies = regionTallies(
      datasets.filter((d) => datasetSource(d) !== null),
      "human",
    );
    const noAnatomy = datasets.filter((d) => datasetSource(d) === null).length;
    const nonBrain = allTallies.get(noneRegion.key)?.specific.length ?? 0;
    return noAnatomy + nonBrain;
  }, [datasets, noneRegion.key]);

  // ── SSPsyGene-wide Effects across studies aggregation (pair required!) ──
  const filteredStudies: readonly StudyRegionEffect[] = useMemo(
    () => (signalData?.studies ?? []).filter((s) => sources.has(s.source)),
    [signalData, sources],
  );

  const regionEffects: ReadonlyMap<string, RegionEffectSummary> = useMemo(() => {
    const byRegion = new Map<string, StudyRegionEffect[]>();
    for (const st of filteredStudies) {
      const list = byRegion.get(st.regionKey) ?? [];
      list.push(st);
      byRegion.set(st.regionKey, list);
    }
    const out = new Map<string, RegionEffectSummary>();
    for (const [rk, list] of byRegion.entries()) {
      let k = 0;
      let nUp = 0;
      let nDown = 0;
      for (const s of list) {
        if (s.significant) {
          k += 1;
          if (s.direction === "up") nUp += 1;
          else if (s.direction === "down") nDown += 1;
        }
      }
      const nDir = nUp + nDown;
      out.set(rk, {
        regionKey: rk,
        k,
        n: list.length,
        nUp,
        nDown,
        directionScore: nDir > 0 ? (nUp - nDown) / nDir : null,
        studies: list,
      });
    }
    return out;
  }, [filteredStudies]);

  const activeEffects =
    mode === "signal" && signalRole === "pair" && !!signalData?.found;

  const hasPairEffectsData = useMemo(
    () => (signalRole === "pair" && signalData?.found ? filteredStudies.length > 0 : false),
    [signalRole, signalData, filteredStudies],
  );

  const effectsSourceCounts = useMemo(() => {
    const tablesBySrc = new Map<SourceKey, Set<string>>();
    for (const st of signalData?.studies ?? []) {
      const set = tablesBySrc.get(st.source) ?? new Set<string>();
      set.add(st.tableName);
      tablesBySrc.set(st.source, set);
    }
    const m = new Map<SourceKey, number>();
    for (const [s, set] of tablesBySrc.entries()) m.set(s, set.size);
    return m;
  }, [signalData]);

  const setQuery = useCallback(
    (patch: Record<string, string | null>) => {
      const q: Record<string, string> = {};
      for (const [k, v] of Object.entries({ ...router.query, ...patch })) {
        if (typeof v === "string" && v !== "") q[k] = v;
      }
      delete q.species;
      delete q.side;
      delete q.view;
      delete q.contrast;
      delete q.slice;
      if (q.mode === "coverage") delete q.mode;
      if (q.atlas === "surface") delete q.atlas;
      if (q.metric === "frac_sig") delete q.metric;
      void router.replace({ pathname: router.pathname, query: q }, undefined, {
        shallow: true,
        scroll: false,
      });
    },
    [router],
  );

  const selectRegion = useCallback(
    (key: string | null, areaKey: string | null = null) => {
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

  // ── SVG Paint callbacks ────────────────────────────────────────────────
  const paintRegion = useCallback(
    (key: string): RegionPaint => {
      const label = findRegion("human", key)?.label ?? key;

      if (mode === "signal") {
        if (!activeEffects) {
          return {
            fill: UNASSAYED_FILL,
            ink: "#1f2937",
            countText: "",
            ariaLabel: `${label}: enter both a perturbed and measured gene to view effects across studies`,
          };
        }
        const eff = regionEffects.get(key);
        if (!eff || eff.n === 0) {
          return {
            fill: UNASSAYED_FILL,
            ink: "#1f2937",
            countText: "",
            ariaLabel: `${label}: not tested by matching studies`,
          };
        }
        if (activeMetric === "direction") {
          const p = directionAgreementPaint(eff.directionScore);
          const dirTxt = eff.k > 0 ? fmtDirectionShort(eff) : "0 sig";
          return {
            fill: p.fill,
            ink: p.ink,
            countText: `${eff.k}/${eff.n}`,
            ariaLabel: `${label}: ${eff.k} of ${eff.n} studies significant (${dirTxt})`,
          };
        }
        const p = fracSigPaint(eff.k, eff.n);
        return {
          fill: p.fill,
          ink: p.ink,
          countText: `${eff.k}/${eff.n}`,
          ariaLabel: `${label}: ${eff.k} of ${eff.n} studies significant`,
        };
      }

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
    [mode, activeEffects, regionEffects, activeMetric, tallies],
  );

  const paintEffectsBucket = useCallback(
    (key: string): CoarseBucketPaint => {
      if (!activeEffects) {
        return { fill: UNASSAYED_FILL, subtitle: "Enter a gene pair above" };
      }
      const eff = regionEffects.get(key);
      if (!eff || eff.n === 0) {
        return { fill: UNASSAYED_FILL, subtitle: "0 matching studies" };
      }
      const p =
        activeMetric === "direction"
          ? directionAgreementPaint(eff.directionScore)
          : fracSigPaint(eff.k, eff.n);
      const dirSuffix =
        eff.k > 0 && (eff.nUp > 0 || eff.nDown > 0)
          ? ` · ${fmtDirectionShort(eff)}`
          : "";
      return {
        fill: p.fill,
        border: eff.k > 0 ? `2px solid ${SIGNIFICANT_ROW.accent}` : undefined,
        subtitle: `${eff.k} / ${eff.n} studies sig${dirSuffix}`,
      };
    },
    [activeEffects, regionEffects, activeMetric],
  );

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
    }

    const bucket =
      findRegion("human", bucketHover ?? "") ?? (selection?.kind === "coarse" ? selection : null);
    for (const k of bucket?.covers ?? []) out.push({ key: k, style: "cover" });

    if (hoverInfo?.regionKey) {
      out.push({ key: hoverInfo.regionKey, style: "hover" });
    }
    if (selection?.kind === "drawn") {
      out.push({ key: selection.key, style: "selected" });
    }
    return out;
  }, [mode, tallies, bucketHover, selection, hoverInfo]);

  // ── Structure Tree Metadata ────────────────────────────────────────────
  const getTreeNodeMeta = useCallback(
    (node: StructureNode): TreeNodeMeta | null => {
      if (!node.regionKey) return null;
      if (mode === "signal") {
        if (!activeEffects) return { fill: UNASSAYED_FILL, valueText: "—" };
        const eff = regionEffects.get(node.regionKey);
        if (!eff || eff.n === 0) return { fill: UNASSAYED_FILL, valueText: "—" };
        const p =
          activeMetric === "direction"
            ? directionAgreementPaint(eff.directionScore)
            : fracSigPaint(eff.k, eff.n);
        return {
          fill: p.fill,
          valueText: `${eff.k}/${eff.n}`,
          significant: eff.k > 0,
          title: `${node.label}: ${eff.k} of ${eff.n} studies significant`,
        };
      }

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
    [mode, activeEffects, regionEffects, activeMetric, tallies],
  );

  // ── Live Anchored Hover Readout (fixed single-line height → zero jitter) ─
  const hoverReadout = useMemo(() => {
    if (!hoverInfo) return null;
    const region = findRegion("human", hoverInfo.regionKey);
    const regionLabel = region?.label ?? hoverInfo.regionKey;
    const subStructure = hoverInfo.dkt
      ? formatDktParcel(hoverInfo.dkt)
      : hoverInfo.allenAcronym
        ? `${hoverInfo.allenAcronym}${hoverInfo.allenName ? ` (${hoverInfo.allenName})` : ""}`
        : undefined;

    if (mode === "signal") {
      if (!activeEffects) {
        return {
          primary: regionLabel,
          sub: subStructure,
          metric: "Enter perturbed + target pair",
        };
      }
      const eff = regionEffects.get(hoverInfo.regionKey);
      if (!eff || eff.n === 0) {
        return {
          primary: regionLabel,
          sub: subStructure,
          metric: "Not tested here",
        };
      }
      const dirPart =
        eff.k > 0 && (eff.nUp > 0 || eff.nDown > 0)
          ? ` · ${fmtDirectionShort(eff)}`
          : "";
      return {
        primary: regionLabel,
        sub: subStructure,
        metric: `${eff.k}/${eff.n} studies sig${dirPart}`,
      };
    }

    const { tissue, inVitro } = splitInVitro(tallies.get(hoverInfo.regionKey)?.specific ?? []);
    return {
      primary: regionLabel,
      sub: subStructure,
      metric: `${plural(tissue.length, "tissue dataset")}${inVitro.length ? ` + ${inVitro.length} in vitro` : ""}`,
    };
  }, [hoverInfo, mode, activeEffects, regionEffects, tallies]);

  // 3D Locator state: two parallel sagittal planes (surface) OR all 5 coronal planes (coronal)
  const locatorSection: LocatorSection = useMemo(() => {
    if (atlas === "coronal") {
      return {
        kind: "coronal",
        slices: coronalDrawings.map((d, index) => ({
          index,
          apPosition: d.apPosition ?? 0,
          label: d.label,
        })),
        activeSlice: hoveredCoronalSlice,
        label: "5 coronal planes (1 → 5)",
      };
    }
    return {
      kind: "surface",
      label: "Lateral & midsagittal",
      activeSurface: hoveredSurfacePane,
    };
  }, [atlas, coronalDrawings, hoveredCoronalSlice, hoveredSurfacePane]);

  const activeSourceCountMap =
    mode === "signal" && activeEffects ? effectsSourceCounts : sourceCounts;

  return (
    <PageLayout title="Brain Atlas Explorer — SSPsyGene" maxWidth={1440}>
      <h1 className={styles.title}>Brain Atlas Explorer</h1>
      <p className={styles.introCopy}>
        Explore SSPsyGene&rsquo;s datasets and regional gene-pair effects on a
        unified human brain (lateral/midsagittal planes and Allen Human
        Reference Atlas coronal sections).
      </p>

      {/* Canonical Controls: separate rows with native radio buttons (XOR) and checkboxes */}
      <div className={styles.controlRows}>
        {/* Row 1: Display mode (radio) + optional Effects metric (radio) */}
        <div role="radiogroup" aria-label="View mode" className={styles.controlRow}>
          <span className={styles.controlRowLabel}>View mode:</span>
          <div className={styles.radioGroup}>
            <span className={styles.radioOptionWrap}>
              <label className={styles.radioLabel}>
                <input
                  type="radio"
                  name="display-mode"
                  value="coverage"
                  data-mode-radio="coverage"
                  checked={mode === "coverage"}
                  onChange={() => setQuery({ mode: "coverage", area: null })}
                />
                <span>Dataset coverage</span>
              </label>
              <InfoTooltip
                size={14}
                label="About Dataset coverage mode"
                text={COVERAGE_TOOLTIP}
              />
            </span>
            <span className={styles.radioOptionWrap}>
              <label className={styles.radioLabel}>
                <input
                  type="radio"
                  name="display-mode"
                  value="signal"
                  data-mode-radio="signal"
                  checked={mode === "signal"}
                  onChange={() => setQuery({ mode: "signal", area: null })}
                />
                <span>Effects across studies</span>
              </label>
              <InfoTooltip
                size={14}
                label="About Effects across studies mode"
                text={SIGNAL_TOOLTIP}
              />
            </span>
          </div>

          {mode === "signal" && signalRole === "pair" && (
            <div
              role="radiogroup"
              aria-label="Effect colour metric"
              className={`${styles.radioGroup} ${styles.metricRadioDivider}`}
            >
              <label className={styles.radioLabel}>
                <input
                  type="radio"
                  name="effects-metric"
                  value="frac_sig"
                  data-metric-radio="frac_sig"
                  checked={activeMetric === "frac_sig"}
                  onChange={() => setQuery({ metric: null })}
                />
                <span>Studies sig (k/n)</span>
              </label>
              <label className={styles.radioLabel}>
                <input
                  type="radio"
                  name="effects-metric"
                  value="direction"
                  data-metric-radio="direction"
                  checked={activeMetric === "direction"}
                  onChange={() => setQuery({ metric: "direction" })}
                />
                <span>Direction (up/down)</span>
              </label>
            </div>
          )}
        </div>

        {/* Row 2: Brain section selector (separate row, canonical radio buttons) */}
        <div role="radiogroup" aria-label="Brain view" className={styles.controlRow}>
          <span className={styles.controlRowLabel}>Brain view:</span>
          <div className={styles.radioGroup}>
            {ATLAS_OPTIONS.map((opt) => (
              <label key={opt.key} className={styles.radioLabel}>
                <input
                  type="radio"
                  name="atlas-presentation"
                  value={opt.key}
                  data-atlas-radio={opt.key}
                  checked={atlas === opt.key}
                  onChange={() => {
                    setHoverInfo(null);
                    setHoveredSurfacePane(null);
                    setHoveredCoronalSlice(null);
                    setQuery({
                      atlas: opt.key === "surface" ? null : opt.key,
                    });
                  }}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        </div>

        {/* Row 3: Show data from (canonical checkboxes) */}
        <div role="group" aria-label="Data sources" className={styles.controlRow}>
          <span className={styles.controlRowLabel}>Show data from:</span>
          <div className={styles.checkboxGroup}>
            {visibleSources.map((s) => {
              const on = sources.has(s.key);
              const inVitro = isInVitroSource(s.key);
              return (
                <label
                  key={s.key}
                  title={s.description}
                  className={styles.checkboxLabel}
                  style={inVitro ? { color: IN_VITRO.pill.color } : undefined}
                >
                  <input
                    type="checkbox"
                    data-source-checkbox={s.key}
                    checked={on}
                    onChange={() => toggleSource(s.key)}
                    style={inVitro ? { accentColor: IN_VITRO.stroke } : undefined}
                  />
                  <span>
                    {s.label} ({activeSourceCountMap.get(s.key) ?? 0})
                  </span>
                </label>
              );
            })}
            {sources.size < ALL_SOURCES.length && (
              <button
                type="button"
                onClick={() => setQuery({ sources: null })}
                className={styles.linkBtn}
              >
                select all
              </button>
            )}
          </div>
        </div>
      </div>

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
          setQuery({
            perturbed: ex.perturbed,
            target: ex.target,
            gene: null,
            mode: "signal",
            region: null,
            area: null,
          });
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
          {hasPairEffectsData && (
            <div className={styles.speciesBanner} style={BOX.info}>
              <span>
                Study-level significance effects are available for this
                perturbation → target pair.
              </span>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => setQuery({ mode: "signal" })}
              >
                Switch to Effects across studies →
              </button>
            </div>
          )}
        </>
      )}

      {error && <p style={{ color: ERROR_TEXT }}>{error}</p>}

      <div id="brain-tabpanel">
        <div className={styles.explorerGrid}>
          {/* ── Left Rail: 3D Section Locator + Synchronized Structure Hierarchy ── */}
          <div className={styles.treeColumn}>
            <Brain3DLocator section={locatorSection} />
            <RegionStructureTree
              view="human"
              showBrodmannChildren={false}
              selectedRegionKey={selection?.key ?? null}
              selectedAreaKey={areaParam}
              hoveredRegionKey={hoverInfo?.regionKey ?? null}
              hoveredAreaKey={null}
              getNodeMeta={getTreeNodeMeta}
              onHover={(target) => {
                if (!target) {
                  setHoverInfo(null);
                  setBucketHover(null);
                  return;
                }
                if (target.regionKey) {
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

          {/* ── Center Stage: Multi-view 2D Brain Canvas + Broader Buckets ── */}
          <div className={styles.canvasColumn}>
            <div className={styles.card}>
              {mode === "signal" && signalRole !== "pair" && (
                <div className={styles.signalPromptBox} data-pair-required-prompt>
                  <strong>Both Perturbed and Measured (target) genes are required</strong>{" "}
                  in <em>Effects across studies</em> mode. Enter both fields above (or click
                  a pair like <strong>SETD1A → FBXW5</strong> or{" "}
                  <strong>SMARCB1 → GRIN2B</strong>) to compare regional effects across
                  SSPsyGene studies.
                </div>
              )}
              {mode === "signal" && signalRole === "pair" && signalLoading && (
                <div className={styles.signalPromptBox}>
                  Computing pair effects across SSPsyGene studies…
                </div>
              )}
              {mode === "signal" &&
                signalRole === "pair" &&
                !signalLoading &&
                signalData &&
                !signalData.found && (
                  <div className={styles.signalPromptBox}>
                    No gene matched &ldquo;{signalData.query}&rdquo; in the portal database.
                  </div>
                )}

              {/* Anchored live hover inspect bar (fixed single-line height prevents jitter) */}
              <div className={styles.hoverBar} aria-live="polite" data-hover-bar>
                {hoverReadout ? (
                  <>
                    <span
                      className={styles.hoverBarLeft}
                      title={
                        hoverReadout.sub
                          ? `${hoverReadout.primary} · ${hoverReadout.sub}`
                          : hoverReadout.primary
                      }
                    >
                      <span className={styles.hoverBarPrimary}>{hoverReadout.primary}</span>
                      {hoverReadout.sub && (
                        <span className={styles.hoverBarSub}>· {hoverReadout.sub}</span>
                      )}
                    </span>
                    <span className={styles.hoverBarMetric}>{hoverReadout.metric}</span>
                  </>
                ) : (
                  <span className={styles.hoverBarPlaceholder}>
                    Hover any region or structure to inspect anatomy and values; click to pin details.
                  </span>
                )}
              </div>

              {/* 2D Brain Drawings: side-by-side Lateral/Midsagittal OR 5-slice Coronal Grid */}
              <div
                className={
                  atlas === "coronal" ? styles.coronalGrid : styles.dualBrainGrid
                }
              >
                {visibleDrawings.map((d, idx) => (
                  <div
                    key={d.key}
                    className={
                      atlas === "coronal" ? styles.coronalPane : styles.brainPane
                    }
                    onMouseEnter={() => {
                      if (d.key === "lateral" || d.key === "medial") {
                        setHoveredSurfacePane(d.key);
                      } else if (atlas === "coronal") {
                        setHoveredCoronalSlice(idx);
                      }
                    }}
                    onMouseLeave={() => {
                      if (d.key === "lateral" || d.key === "medial") {
                        setHoveredSurfacePane(null);
                      } else if (atlas === "coronal") {
                        setHoveredCoronalSlice(null);
                      }
                    }}
                  >
                    <div className={styles.brainPaneLabel}>
                      <span>{d.label}</span>
                    </div>
                    <div className={atlas === "coronal" ? styles.coronalDrawingBox : undefined}>
                      <BrainDrawing
                        drawing={d}
                        paint={paintRegion}
                        rings={rings}
                        selectedKey={selection?.kind === "drawn" ? selection.key : null}
                        showLabels={mode === "coverage" || activeEffects}
                        fitBox={atlas === "coronal"}
                        onHoverSub={(info) => setHoverInfo(info)}
                        onSelect={(k) => selectRegion(k, null)}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className={styles.legendRow}>
                {mode === "signal" ? (
                  <StudyEffectsLegend metric={activeMetric} />
                ) : (
                  <RegionLegend hasDrawnInVitro={hasDrawnInVitro} />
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

              {/* Broader brain buckets shown in BOTH modes (with k/n colours in Effects mode) */}
              <CoarseBuckets
                view="human"
                buckets={coarse}
                tallies={tallies}
                selectedKey={selection?.key ?? null}
                onHover={setBucketHover}
                onSelect={(k) => selectRegion(k, null)}
                heading={
                  mode === "signal"
                    ? "Broader brain regions (effects across studies)"
                    : "Broader brain regions (no lobe given)"
                }
                note={
                  mode === "signal"
                    ? "Studies tagged at whole-cortex, forebrain, or whole-brain resolution (including in-vitro organoids and iPSC neurons) are pooled here using the same k / n scale. Click any card to inspect the contributing studies."
                    : "Datasets tagged with the whole cortex, forebrain, or whole brain (including in-vitro organoids and iPSC neurons) sit here rather than inflating individual lobes. Hover to outline what they span."
                }
                paintBucket={mode === "signal" ? paintEffectsBucket : undefined}
              />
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
                  perturbedQuery={qPerturbed}
                  targetQuery={qTarget}
                  signal={signalData}
                  metric={activeMetric}
                  regionEffects={regionEffects}
                  filteredStudies={filteredStudies}
                  selectedRegionKey={selection?.key ?? null}
                  selectedAreaKey={areaParam}
                  excludedCount={excludedCount}
                  onSelectRegion={(k) => selectRegion(k, null)}
                  onClose={() => selectRegion(null, null)}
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
