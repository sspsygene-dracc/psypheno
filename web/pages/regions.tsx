import type { GetServerSideProps } from "next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/router";
import type { Dataset } from "@/components/DatasetItem";
import PageLayout from "@/components/PageLayout";
import BrainDrawing, { type RegionPaint, type Ring } from "@/components/regions/BrainDrawing";
import { CoarseBuckets, NotRegionSpecific } from "@/components/regions/CoarseBuckets";
import { DashedSample, RegionLegend } from "@/components/regions/RegionLegend";
import type { AssayLabeler, GeneInPanel } from "@/components/regions/RegionPanel";
import { GeneBanner, RegionQueryBar } from "@/components/regions/RegionQueryBar";
import { RegionIntro, RegionSelectionPanel } from "@/components/regions/RegionSelectionPanel";
import styles from "@/components/regions/regions.module.css";
import {
  ALL_SOURCES,
  BRAIN_VIEWS,
  BRAIN_VIEW_LABELS,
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
  type BrainView,
  type RegionDef,
  type SourceKey,
} from "@/lib/brain-regions";
import { REGIONS_ENABLED } from "@/lib/features";
import { ERROR_TEXT, IN_VITRO, TOGGLE_ON } from "@/lib/palette";
import { REGION_DRAWINGS, type RegionDrawing } from "@/lib/region-drawings";
import type { GeneRegionsResponse } from "@/pages/api/gene-regions";
import type { Modality } from "@/pages/api/modalities";
import type { RegionGenesResponse } from "@/pages/api/region-genes";

/**
 * /regions — brain-region dataset navigator. One human brain (lateral and
 * medial views of the DKT atlas) is the default; every dataset with an
 * anatomy tag is mapped onto it through its UBERON terms, whatever species or
 * model system it comes from (lib/brain-regions.ts has the rules). A mouse
 * brain (Allen P56 sagittal section) is the optional second view. Source
 * chips pick which datasets are counted; in-vitro data keep a dashed violet
 * style everywhere so they never read as tissue. Datasets tagged above the
 * drawn level sit in "coarse" buckets next to the drawing; datasets with no
 * brain region at all in "Not region-specific".
 *
 * URL: ?view=human|mouse &side=lateral|medial &sources=<SourceKey,...>
 * &region=<region key> &perturbed=SYMBOL &target=SYMBOL (gene view, same
 * semantics as the home page search) &gene=SYMBOL (old links: perturbed or
 * measured). Old ?species=mouse and ?view=lateral|medial links still work.
 */

function parseView(q: Record<string, unknown>): BrainView {
  const v = q.view ?? q.species;
  return v === "mouse" ? "mouse" : "human";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Drawing label count: "3" (tissue), or "3 + 2" (tissue + in vitro; see the legend). */
function countText(tissue: number, inVitro: number): string {
  return inVitro === 0 ? String(tissue) : `${tissue} + ${inVitro}`;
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
  const [genes, setGenes] = useState<RegionGenesResponse | null>(null);
  const [genesLoading, setGenesLoading] = useState(false);
  const [geneData, setGeneData] = useState<GeneRegionsResponse | null>(null);
  const [geneLoading, setGeneLoading] = useState(false);
  const tabRefs = useRef<Partial<Record<BrainView, HTMLButtonElement | null>>>({});

  const view = parseView(router.query);
  const drawings: readonly RegionDrawing[] = REGION_DRAWINGS[view];
  const sideParam = str(router.query.side) ?? str(router.query.view);
  const drawing = drawings.find((d) => d.key === sideParam) ?? drawings[0];
  const sources = useMemo(() => parseSources(router.query.sources), [router.query.sources]);

  const qPerturbed = str(router.query.perturbed);
  const qTarget = str(router.query.target);
  const qGene = qPerturbed || qTarget ? null : str(router.query.gene);
  const geneMode = !!(qPerturbed || qTarget || qGene);
  const geneKey = geneMode ? `${qPerturbed ?? ""}|${qTarget ?? ""}|${qGene ?? ""}` : "";

  const regionParam = str(router.query.region);
  const selection: RegionDef | null = useMemo(() => {
    if (!regionParam) return null;
    return (
      findRegion(view, regionParam) ??
      REGIONS[view].find((x) => x.uberon === regionParam && x.kind === "drawn") ??
      null
    );
  }, [regionParam, view]);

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

  // Modality label for a dataset's (first) assay, as the matrix names it.
  const assayLabel: AssayLabeler = useMemo(() => {
    const byAssay = new Map<string, string>();
    for (const m of modalities) for (const a of m.assayTypes) if (!byAssay.has(a)) byAssay.set(a, m.label);
    return (d: Dataset) => {
      const a = (d.assay ?? "").split(",")[0]?.trim() ?? "";
      if (!a) return "Other";
      return byAssay.get(a) ?? assayTypes[a] ?? a;
    };
  }, [modalities, assayTypes]);

  // Gene view: fetch which tables the query matches, then run the same
  // region logic on just those tables.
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
          setGeneData({ perturbed: null, target: null, either: null, notFound: [], tables: [], excluded: [] });
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setGeneLoading(false);
      });
    return () => ctrl.abort();
    // geneKey covers qPerturbed / qTarget / qGene.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [geneKey]);

  const geneRoles = useMemo(
    () => new Map((geneData?.tables ?? []).map((t) => [t.table, t])),
    [geneData],
  );
  const gene: GeneInPanel | null =
    geneMode && geneData && geneData.notFound.length === 0
      ? { perturbed: geneData.perturbed, target: geneData.target, either: geneData.either, roles: geneRoles }
      : null;

  // Datasets before / after the source toggle (gene view: only the gene's tables).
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

  const tallies = useMemo(() => regionTallies(viewDatasets, view), [viewDatasets, view]);
  const coarse = REGIONS[view].filter((r) => r.kind === "coarse");
  const noneRegion = REGIONS[view].find((r) => r.kind === "none")!;

  const setQuery = (patch: Record<string, string | null>) => {
    const q: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...router.query, ...patch })) {
      if (typeof v === "string" && v !== "") q[k] = v;
    }
    // Old-style params are rewritten to the current ones.
    delete q.species;
    if (q.view && q.view !== "human" && q.view !== "mouse") delete q.view;
    if (q.view === "human") delete q.view;
    void router.replace({ pathname: router.pathname, query: q }, undefined, { shallow: true, scroll: false });
  };
  const selectRegion = (key: string | null) => setQuery({ region: key });

  const toggleSource = (s: SourceKey) => {
    const next = new Set(sources);
    if (next.has(s)) next.delete(s);
    else next.add(s);
    if (next.size === 0) return; // keep at least one
    setQuery({ sources: sourcesParam(next) });
  };

  // Datasets the panel lists, and so the tables whose genes it needs.
  const panel = selection ? (tallies.get(selection.key) ?? { specific: [], broader: [] }) : null;
  const panelTablesKey = panel
    ? Array.from(new Set([...panel.specific, ...panel.broader].map((d) => d.table_name))).sort().join(",")
    : "";

  useEffect(() => {
    if (!panelTablesKey) {
      setGenes(null);
      return;
    }
    const ctrl = new AbortController();
    setGenesLoading(true);
    fetch(`/api/region-genes?tables=${encodeURIComponent(panelTablesKey)}`, { signal: ctrl.signal })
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

  const rings: Ring[] = useMemo(() => {
    const out: Ring[] = [];
    for (const r of REGIONS[view]) {
      if (r.kind !== "drawn") continue;
      if (splitInVitro(tallies.get(r.key)?.specific ?? []).inVitro.length > 0) {
        out.push({ key: r.key, style: "invitro" });
      }
    }
    const bucket = findRegion(view, bucketHover ?? "") ?? (selection?.kind === "coarse" ? selection : null);
    for (const k of bucket?.covers ?? []) out.push({ key: k, style: "cover" });
    if (selection?.kind === "drawn") out.push({ key: selection.key, style: "selected" });
    return out;
  }, [view, tallies, bucketHover, selection]);

  const paint = useCallback(
    (key: string): RegionPaint => {
      const { tissue, inVitro } = splitInVitro(tallies.get(key)?.specific ?? []);
      const label = findRegion(view, key)?.label ?? key;
      return {
        fill: regionFill(tissue.length, inVitro.length),
        ink: tissue.length > 0 ? countInk(tissue.length) : "#1f2937",
        countText: countText(tissue.length, inVitro.length),
        ariaLabel: `${label}: ${plural(tissue.length, "tissue dataset")}${
          inVitro.length ? `, ${inVitro.length} in vitro` : ""
        }`,
      };
    },
    [tallies, view],
  );

  const noneTally = tallies.get(noneRegion.key)!;

  return (
    <PageLayout title="Brain regions — SSPsyGene" maxWidth={1280}>
      <h1 className={styles.title}>Brain regions</h1>
      <p className={styles.introCopy}>
        {view === "human" ? (
          <>
            Where in the brain the datasets come from, shown on one human brain. Every dataset
            with an anatomy tag is placed on the matching human region, whatever species or
            model it comes from: anatomy terms (UBERON) are cross-species, so mouse cortex lands
            on the human cortex and a cortical organoid on the cortex it was patterned towards.
          </>
        ) : (
          <>
            The same datasets mapped onto mouse anatomy instead: human lobe and Brodmann-area
            data land on the mouse cerebral cortex, organoids on the region they were patterned
            towards.
          </>
        )}{" "}
        A region is coloured by its number of <strong>tissue</strong> datasets; <DashedSample />{" "}
        marks <strong>in-vitro</strong> data (organoids, iPSC-derived cells, cultures), which
        are an intended identity, not tissue. Datasets that name no{" "}
        {view === "human" ? "lobe" : "drawn structure"} sit in the boxes under the drawing
        instead of colouring every region. Click a region for its datasets.
      </p>

      <RegionQueryBar
        perturbed={qPerturbed}
        target={qTarget}
        onChange={(p) => setQuery({ ...p, gene: null, region: null })}
      />
      {geneMode && (
        <GeneBanner
          loading={geneLoading}
          data={geneData}
          query={{ perturbed: qPerturbed, target: qTarget, gene: qGene }}
          datasets={datasets}
          shown={viewDatasets}
          candidates={candidates}
        />
      )}

      <div className={styles.controlsRow}>
        <div role="tablist" aria-label="Brain" className={styles.tabList}>
          {BRAIN_VIEWS.map((v, idx) => {
            const active = v === view;
            return (
              <button
                key={v}
                id={`brain-tab-${v}`}
                ref={(el) => {
                  tabRefs.current[v] = el;
                }}
                role="tab"
                type="button"
                aria-selected={active}
                aria-controls="brain-tabpanel"
                tabIndex={active ? 0 : -1}
                onClick={() => setQuery({ view: v === "human" ? null : v, side: null, region: null })}
                onKeyDown={(e) => {
                  let next: BrainView | null = null;
                  if (e.key === "ArrowRight") {
                    next = BRAIN_VIEWS[(idx + 1) % BRAIN_VIEWS.length];
                  } else if (e.key === "ArrowLeft") {
                    next = BRAIN_VIEWS[(idx - 1 + BRAIN_VIEWS.length) % BRAIN_VIEWS.length];
                  } else if (e.key === "Home") {
                    next = BRAIN_VIEWS[0];
                  } else if (e.key === "End") {
                    next = BRAIN_VIEWS[BRAIN_VIEWS.length - 1];
                  }
                  if (next) {
                    e.preventDefault();
                    setQuery({ view: next === "human" ? null : next, side: null, region: null });
                    tabRefs.current[next]?.focus();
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
                {BRAIN_VIEW_LABELS[v]}
              </button>
            );
          })}
        </div>
        {drawings.length > 1 && (
          <div role="group" aria-label="Side" className={styles.sideGroup}>
            {drawings.map((d) => {
              const active = d.key === drawing.key;
              return (
                <button
                  key={d.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setQuery({ side: d.key === drawings[0].key ? null : d.key })}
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
                  {d.label}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div
        role="group"
        aria-label="Data sources"
        className={styles.sourcesRow}
      >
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

      {error && <p style={{ color: ERROR_TEXT }}>{error}</p>}

      <div id="brain-tabpanel" role="tabpanel" aria-labelledby={`brain-tab-${view}`}>
        <div className={styles.layoutColumns}>
          <div className={styles.drawingColumn}>
            <div className={styles.card}>
              <div className={styles.drawingWrap}>
                <BrainDrawing
                  drawing={drawing}
                  paint={paint}
                  rings={rings}
                  selectedKey={selection?.kind === "drawn" ? selection.key : null}
                  onSelect={(k) => selectRegion(k)}
                />
              </div>
              <div className={styles.legendRow}>
                <RegionLegend />
                <span className={styles.drawingCaption}>
                  {drawing.caption}
                  {drawing.credit && (
                    <>
                      {" · "}
                      <a
                        href={drawing.credit.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.drawingCreditLink}
                      >
                        {drawing.credit.text}
                      </a>
                    </>
                  )}
                </span>
              </div>
              <CoarseBuckets
                view={view}
                buckets={coarse}
                tallies={tallies}
                selectedKey={selection?.key ?? null}
                onHover={setBucketHover}
                onSelect={selectRegion}
              />
            </div>
            <NotRegionSpecific
              region={noneRegion}
              datasets={noneTally.specific}
              selected={selection?.key === noneRegion.key}
              onSelect={() => selectRegion(noneRegion.key)}
            />
          </div>

          <div className={styles.panelColumn}>
            <div aria-live="polite" className={styles.visuallyHidden}>
              {selection && panel
                ? `Selected ${selection.label}: ${plural(panel.specific.length, "dataset")}`
                : ""}
            </div>
            <div className={styles.card}>
              {loading ? (
                <p className={styles.loadingText}>Loading datasets…</p>
              ) : selection && panel ? (
                <RegionSelectionPanel
                  region={selection}
                  view={view}
                  specific={panel.specific}
                  broader={panel.broader}
                  assayLabel={assayLabel}
                  matrixTables={matrixTables}
                  genes={genes}
                  genesLoading={genesLoading}
                  gene={gene}
                  onClose={() => selectRegion(null)}
                />
              ) : (
                <RegionIntro datasets={viewDatasets} view={view} geneMode={geneMode} />
              )}
            </div>
          </div>
        </div>
      </div>
    </PageLayout>
  );
}
