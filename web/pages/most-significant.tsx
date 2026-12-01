import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import PageLayout from "@/components/PageLayout";
import GeneFilterBox from "@/components/most-significant/GeneFilterBox";
import IncludedDatasetsDetails from "@/components/most-significant/IncludedDatasetsDetails";
import RankedGenesTable from "@/components/most-significant/RankedGenesTable";
import RankingControls from "@/components/most-significant/RankingControls";
import {
  METHOD_DESCRIPTIONS,
  MOST_SIG_PAGE_SIZE,
  type CpGroup,
  type DatasetTableMeta,
  type MetaStatus,
  type RankedRow,
} from "@/lib/meta-analysis-constants";
import { BOX } from "@/lib/palette";
import { useUrlSyncedRankingState } from "@/lib/use-url-synced-ranking-state";
import styles from "./most-significant.module.css";

const DATASETS_EXPANDED_KEY = "ms.datasetsExpanded";

function subscribeDatasetsExpanded(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === DATASETS_EXPANDED_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

function getDatasetsExpandedSnapshot(): boolean {
  try {
    return localStorage.getItem(DATASETS_EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

function getDatasetsExpandedServerSnapshot(): boolean {
  return false;
}

export default function MostSignificantPage() {
  const {
    page,
    method,
    direction,
    regulation,
    biotype,
    hideFlags,
    showFlags,
    showOther,
    geneSearch,
    assayFilter,
    conditionFilter,
    organismFilter,
    urlInitialized,
    setPage,
    selectMethod,
    selectDirection,
    selectRegulation,
    selectBiotype,
    selectGeneSearch,
    selectRestriction,
    toggleHideFlag,
    toggleShowFlag,
    toggleShowOther,
    includeAllShowFlags,
    includeNoneShowFlags,
    excludeNoneHideFlags,
    excludeAllHideFlags,
  } = useUrlSyncedRankingState();

  const [rows, setRows] = useState<RankedRow[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [loading, setLoading] = useState(true);
  const [noTable, setNoTable] = useState<{ numSourceTables: number } | null>(
    null,
  );
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());

  const [assayTypeLabels, setAssayTypeLabels] = useState<
    Record<string, string>
  >({});
  const [conditionTypeLabels, setConditionTypeLabels] = useState<
    Record<string, string>
  >({});
  const [organismTypeLabels, setOrganismTypeLabels] = useState<
    Record<string, string>
  >({});
  const [cpGroups, setCpGroups] = useState<CpGroup[]>([]);
  const [metaStatus, setMetaStatus] = useState<MetaStatus | null>(null);
  const [datasetTables, setDatasetTables] = useState<DatasetTableMeta[]>([]);

  // Expand/collapse state for the "datasets included" panel.
  // Collapsed by default; persisted in localStorage.
  const storedDatasetsExpanded = useSyncExternalStore(
    subscribeDatasetsExpanded,
    getDatasetsExpandedSnapshot,
    getDatasetsExpandedServerSnapshot,
  );
  const [sessionDatasetsExpanded, setSessionDatasetsExpanded] = useState<
    boolean | null
  >(null);
  const datasetsExpanded = sessionDatasetsExpanded ?? storedDatasetsExpanded;

  const toggleLlmRow = useCallback((symbol: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(symbol)) next.delete(symbol);
      else next.add(symbol);
      return next;
    });
  }, []);

  const handlePageChange = useCallback(
    (p: number) => {
      setPage(p);
    },
    [setPage],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/dataset-tables-with-pvalues", { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        setAssayTypeLabels(data.assayTypeLabels ?? {});
        setConditionTypeLabels(data.conditionTypeLabels ?? {});
        setOrganismTypeLabels(data.organismTypeLabels ?? {});
        setCpGroups(data.combinedPvalueGroups ?? []);
        setDatasetTables(data.tables ?? []);
        setMetaStatus(data.meta ?? null);
      })
      .catch((err) => {
        if (err instanceof Error && err.name === "AbortError") return;
      });
    return () => controller.abort();
  }, []);

  const selectedMethod =
    METHOD_DESCRIPTIONS.find((m) => m.key === method) ?? METHOD_DESCRIPTIONS[0];

  const fetchKey = urlInitialized
    ? `${page}:${method}:${direction}:${regulation}:${biotype}:${hideFlags.join(",")}:${showFlags.join(",")}:${showOther}:${assayFilter ?? ""}:${conditionFilter ?? ""}:${organismFilter ?? ""}:${geneSearch}`
    : null;
  const [prevFetchKey, setPrevFetchKey] = useState<string | null>(null);
  if (fetchKey !== null && prevFetchKey !== fetchKey) {
    setPrevFetchKey(fetchKey);
    setLoading(true);
  }

  // Fetch ranked table
  useEffect(() => {
    if (!urlInitialized) return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      page: String(page),
      pageSize: String(MOST_SIG_PAGE_SIZE),
      method,
      direction,
      regulation,
      biotype,
      showFlags: showFlags.join(","),
      showOther: String(showOther),
    });
    if (hideFlags.length > 0) params.set("hideFlags", hideFlags.join(","));
    if (assayFilter) params.set("assayFilter", assayFilter);
    if (conditionFilter) params.set("conditionFilter", conditionFilter);
    if (organismFilter) params.set("organismFilter", organismFilter);
    if (geneSearch) params.set("geneSearch", geneSearch);
    fetch(`/api/combined-pvalues-table?${params}`, {
      signal: controller.signal,
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        setRows(data.rows);
        setTotalRows(data.totalRows);
        setNoTable(
          data.noTable
            ? { numSourceTables: data.numSourceTables ?? 0 }
            : null,
        );
        setLoading(false);
      })
      .catch((err) => {
        if (err instanceof Error && err.name === "AbortError") return;
        setLoading(false);
      });
    return () => controller.abort();
  }, [
    urlInitialized,
    page,
    method,
    direction,
    regulation,
    biotype,
    hideFlags,
    showFlags,
    showOther,
    assayFilter,
    conditionFilter,
    organismFilter,
    geneSearch,
  ]);

  const totalPages = Math.max(1, Math.ceil(totalRows / MOST_SIG_PAGE_SIZE));
  const sigRowsQuery =
    assayFilter || conditionFilter || organismFilter
      ? "?" +
        [
          assayFilter && `assay=${encodeURIComponent(assayFilter)}`,
          conditionFilter &&
            `condition=${encodeURIComponent(conditionFilter)}`,
          organismFilter && `organism=${encodeURIComponent(organismFilter)}`,
        ]
          .filter(Boolean)
          .join("&")
      : "";

  return (
    <PageLayout
      title="Gene Ranking by Cross-Study Significance — SSPsyGene"
      maxWidth={1000}
    >
      <h1 className={styles.heading}>
        Gene Ranking by Cross-Study Significance Across Differential-Expression
        Studies
      </h1>
      <p className={styles.intro}>
        This page ranks genes by their aggregate cross-study significance
        across the <strong>differential-expression (DEG) studies</strong> in
        SSPsyGene — RNA-seq differential expression and perturbation
        differential-expression assays (Perturb-seq / ECCITE-seq / bulk-RNA).
        The combination is deliberately restricted to these comparable assays,
        so the ranking stays interpretable and doesn&apos;t reshuffle when
        datasets of other assay types (regulatory-network edges, cell-proportion
        shifts, curated lists) are added. It identifies genes with the
        strongest cumulative p-values across multiple experiments, highlighting
        candidates for follow-up analysis, cross-study validation, or pathway
        enrichment. Use the method selector below to compare how rankings change
        depending on the statistical combination approach.
      </p>
      <p className={styles.introLast}>
        <strong>Note on combined p-values.</strong> The values below are
        computed from the <strong>raw, unadjusted</strong>&nbsp;per-study
        p-values reported by each dataset (not from the FDR-adjusted columns).
        Combining many small nominal p-values can produce extreme combined
        p-values — that&apos;s expected, and it&apos;s what allows the ranking
        to highlight genes with consistent cross-study evidence. See the{" "}
        <Link href="/methods" className={styles.link}>
          methods page
        </Link>{" "}
        for the exact pipeline.
      </p>

      {/* Meta-analysis availability / freshness banner */}
      {metaStatus && !metaStatus.attached && (
        <div className={styles.metaBanner} style={BOX.error}>
          <strong>Cross-study meta-analysis not yet computed.</strong> The
          combined p-value rankings are unavailable for this instance until the
          meta-analysis has been run.
        </div>
      )}

      <p className={styles.browseLinkWrap}>
        <Link href="/significant-rows" className={styles.link}>
          Browse significant rows (&lt; 0.05) by individual dataset &rarr;
        </Link>
      </p>

      <RankingControls
        cpGroups={cpGroups}
        method={method}
        direction={direction}
        regulation={regulation}
        assayFilter={assayFilter}
        conditionFilter={conditionFilter}
        organismFilter={organismFilter}
        assayTypeLabels={assayTypeLabels}
        conditionTypeLabels={conditionTypeLabels}
        organismTypeLabels={organismTypeLabels}
        onMethodChange={selectMethod}
        onDirectionChange={selectDirection}
        onRegulationChange={selectRegulation}
        onRestrictionChange={selectRestriction}
      />

      <IncludedDatasetsDetails
        cpGroups={cpGroups}
        datasetTables={datasetTables}
        assayFilter={assayFilter}
        conditionFilter={conditionFilter}
        organismFilter={organismFilter}
        direction={direction}
        regulation={regulation}
        expanded={datasetsExpanded}
        onExpandedChange={setSessionDatasetsExpanded}
      />

      <GeneFilterBox
        biotype={biotype}
        showFlags={showFlags}
        showOther={showOther}
        hideFlags={hideFlags}
        onBiotypeChange={selectBiotype}
        onToggleShowFlag={toggleShowFlag}
        onToggleShowOther={toggleShowOther}
        onIncludeAll={includeAllShowFlags}
        onIncludeNone={includeNoneShowFlags}
        onToggleHideFlag={toggleHideFlag}
        onExcludeNone={excludeNoneHideFlags}
        onExcludeAll={excludeAllHideFlags}
      />

      {/* No-table message for invalid assay x condition x organism combinations */}
      {noTable && !loading && (
        <div className={styles.noTableBanner} style={BOX.warning}>
          {noTable.numSourceTables === 1 ? (
            <>
              Only one dataset matches this combination — no meta-analysis
              needed.{" "}
              <Link
                href={`/significant-rows${sigRowsQuery}`}
                className={styles.noTableLink}
                style={{ color: BOX.warning.color }}
              >
                Browse individual dataset results &rarr;
              </Link>
            </>
          ) : (
            "No datasets match this combination."
          )}
        </div>
      )}

      {!noTable && (
        <RankedGenesTable
          rows={rows}
          totalRows={totalRows}
          page={page}
          totalPages={totalPages}
          loading={loading}
          method={method}
          selectedMethod={selectedMethod}
          direction={direction}
          regulation={regulation}
          assayFilter={assayFilter}
          conditionFilter={conditionFilter}
          organismFilter={organismFilter}
          geneSearch={geneSearch}
          assayTypeLabels={assayTypeLabels}
          expandedRows={expandedRows}
          onGeneSearchChange={selectGeneSearch}
          onToggleRow={toggleLlmRow}
          onPageChange={handlePageChange}
        />
      )}
    </PageLayout>
  );
}
