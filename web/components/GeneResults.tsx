import { TableResult } from "@/lib/table_result";
import { useState, useEffect, useRef } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import DataTable, { type SortMode } from "@/components/DataTable";
import DatasetDescription from "@/components/DatasetDescription";
import DatasetToc, { useAssayGroups } from "@/components/DatasetToc";
import GeneSidePanel, { type GeneInfoData } from "@/components/GeneSidePanel";
import InfoTooltip from "@/components/InfoTooltip";
import Pagination from "@/components/Pagination";
import DestinationBadge from "@/components/DestinationBadge";
import PillLegend from "@/components/PillLegend";
import { BOX, LINK, TAG, TEXT } from "@/lib/palette";
import { REGIONS_ENABLED } from "@/lib/features";
import { datasetHref, formatTableName } from "@/lib/dataset-format";
import { useMediaQuery } from "@/lib/use-media-query";

// Lazy-load the volcano so recharts (~80 kB gz) stays out of the home /
// gene-pair bundle until a result row that has effect+pvalue columns is
// actually expanded. ssr=false because the chart only makes sense in the
// browser (it fetches its own data via useEffect).
const EffectDistributionChart = dynamic(
  () => import("@/components/EffectDistributionChart"),
  { ssr: false },
);
import { ROW_LIMIT } from "@/lib/gene-query";
import { formatAuthors } from "@/lib/format-authors";
import type { SearchSuggestion } from "@/state/SearchSuggestion";
import type { DatasetRestriction } from "@/components/DatasetRestrictor";

type TablePageState = {
  page: number;
  rows: Record<string, unknown>[];
  totalRows: number;
  totalPages: number;
  loading: boolean;
  error: string | null;
};

type TableSortState = {
  sortBy: string | null;
  sortMode: SortMode;
};

export default function GeneResults({
  geneDisplayName,
  data,
  assayTypeLabels = {},
  perturbedGene,
  targetGene,
  restriction = { assay: null, condition: null, organism: null },
}: {
  geneDisplayName: string | null;
  data: TableResult[];
  assayTypeLabels?: Record<string, string>;
  perturbedGene: SearchSuggestion | null;
  targetGene: SearchSuggestion | null;
  // Dataset-restrictor facets so the per-gene breakdown subsets to the same
  // datasets the user restricted the main results to. No metaAnalysisOnly here
  // — the home page shows all p-values (incl. non-DEG / meta-excluded).
  restriction?: DatasetRestriction;
}) {
  const perturbedCentralGeneId = perturbedGene?.centralGeneId ?? null;
  const targetCentralGeneId = targetGene?.centralGeneId ?? null;
  const { assay: rAssay, condition: rCondition, organism: rOrganism } =
    restriction;
  const [perturbedInfo, setPerturbedInfo] = useState<GeneInfoData | null>(null);
  const [targetInfo, setTargetInfo] = useState<GeneInfoData | null>(null);

  useEffect(() => {
    let cancelled = false;
    setPerturbedInfo(null);
    // The "all controls" sentinel isn't a real gene — skip the
    // combined-pvalues lookup; per-gene aggregates are meaningless for
    // a synthetic gene set.
    if (perturbedCentralGeneId == null || perturbedCentralGeneId < 0) {
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams({
      centralGeneId: String(perturbedCentralGeneId),
      direction: "perturbed",
    });
    if (rAssay != null) params.set("assayFilter", rAssay);
    if (rCondition != null) params.set("conditionFilter", rCondition);
    if (rOrganism != null) params.set("organismFilter", rOrganism);
    fetch(`/api/combined-pvalues?${params}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setPerturbedInfo({
          geneDescription: d.geneDescription ?? null,
          llmResult: d.llmResult ?? null,
          combinedPvalues: d.combinedPvalues ?? null,
          contributingTables: d.contributingTables ?? [],
          orthologNotes: d.orthologNotes ?? null,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [perturbedCentralGeneId, rAssay, rCondition, rOrganism]);

  useEffect(() => {
    let cancelled = false;
    setTargetInfo(null);
    if (targetCentralGeneId == null || targetCentralGeneId < 0) {
      return;
    }
    const controller = new AbortController();
    const params = new URLSearchParams({
      centralGeneId: String(targetCentralGeneId),
      direction: "target",
    });
    if (rAssay != null) params.set("assayFilter", rAssay);
    if (rCondition != null) params.set("conditionFilter", rCondition);
    if (rOrganism != null) params.set("organismFilter", rOrganism);
    fetch(`/api/combined-pvalues?${params}`, {
      signal: controller.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d) return;
        setTargetInfo({
          geneDescription: d.geneDescription ?? null,
          llmResult: d.llmResult ?? null,
          combinedPvalues: d.combinedPvalues ?? null,
          contributingTables: d.contributingTables ?? [],
          orthologNotes: d.orthologNotes ?? null,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [targetCentralGeneId, rAssay, rCondition, rOrganism]);
  const [expandedDistributions, setExpandedDistributions] = useState<
    Set<string>
  >(new Set());
  const toggleDistribution = (tableName: string) =>
    setExpandedDistributions((prev) => {
      const next = new Set(prev);
      if (next.has(tableName)) next.delete(tableName);
      else next.add(tableName);
      return next;
    });
  const showToc = useMediaQuery("(min-width: 900px)");
  const [tablePageOverrides, setTablePageOverrides] = useState<
    Record<string, TablePageState>
  >({});
  const [tableSortStates, setTableSortStates] = useState<
    Record<string, TableSortState>
  >({});
  const abortControllers = useRef<Record<string, AbortController>>({});

  useEffect(() => {
    return () => {
      Object.values(abortControllers.current).forEach((c) => c.abort());
    };
  }, []);

  // Reset pagination overrides, collapse volcano plots (lazy-loaded on click),
  // and seed initial sort state when data changes (new gene selected).
  // Mark each table's initial sort to match what the API pre-sorted by
  // (FDR or pvalue ascending). Cosmetic — doesn't trigger a re-fetch.
  useEffect(() => {
    Object.values(abortControllers.current).forEach((c) => c.abort());
    abortControllers.current = {};
    setTablePageOverrides({});

    setExpandedDistributions(new Set());

    const initialSorts: Record<string, TableSortState> = {};
    for (const s of data) {
      const src = s.fdrColumn ?? s.pvalueColumn;
      if (!src) continue;
      const col = src.split(",")[0]?.trim();
      if (col) initialSorts[s.tableName] = { sortBy: col, sortMode: "asc" };
    }
    setTableSortStates(initialSorts);
  }, [data]);

  const scrollToTableTop = (tableName: string) => {
    const tableEl = document.getElementById(`table-${tableName}`);
    if (!tableEl) return;
    tableEl.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const fetchTablePage = async (
    tableName: string,
    page: number,
    sortBy?: string | null,
    sortMode?: SortMode,
  ) => {
    scrollToTableTop(tableName);

    // Abort any in-flight request for this table
    abortControllers.current[tableName]?.abort();
    const controller = new AbortController();
    abortControllers.current[tableName] = controller;
    const baseSection = data.find((section) => section.tableName === tableName);
    const fallbackRows = baseSection?.rows ?? [];
    const fallbackTotalRows =
      baseSection?.totalRows ?? baseSection?.rows.length ?? 0;
    const fallbackTotalPages = Math.max(
      1,
      Math.ceil(fallbackTotalRows / ROW_LIMIT),
    );

    setTablePageOverrides((prev) => ({
      ...prev,
      [tableName]: {
        page,
        rows: prev[tableName]?.rows ?? fallbackRows,
        totalRows: prev[tableName]?.totalRows ?? fallbackTotalRows,
        totalPages: prev[tableName]?.totalPages ?? fallbackTotalPages,
        loading: true,
        error: null,
      },
    }));

    try {
      const params = new URLSearchParams({
        tableName,
        page: String(page),
      });
      if (perturbedCentralGeneId != null) {
        params.set("perturbedCentralGeneId", String(perturbedCentralGeneId));
      }
      if (targetCentralGeneId != null) {
        params.set("targetCentralGeneId", String(targetCentralGeneId));
      }
      // Add sort params if present
      if (sortBy && sortMode && sortMode !== "none") {
        params.set("sortBy", sortBy);
        params.set("sortMode", sortMode);
      }

      const res = await fetch(`/api/gene-table-page?${params}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      const payload = await res.json();

      setTablePageOverrides((prev) => ({
        ...prev,
        [tableName]: {
          page: payload.page,
          rows: payload.rows,
          totalRows: payload.totalRows,
          totalPages: payload.totalPages,
          loading: false,
          error: null,
        },
      }));

    } catch (e: unknown) {
      if (
        e &&
        typeof e === "object" &&
        "name" in e &&
        e.name === "AbortError"
      ) {
        return;
      }
      const message =
        e instanceof Error
          ? e.message
          : e &&
              typeof e === "object" &&
              "message" in e &&
              typeof e.message === "string"
            ? e.message
            : "Failed to load page";
      setTablePageOverrides((prev) => {
        const existing = prev[tableName];
        return {
          ...prev,
          [tableName]: {
            page: existing?.page ?? page,
            rows: existing?.rows ?? fallbackRows,
            totalRows: existing?.totalRows ?? fallbackTotalRows,
            totalPages: existing?.totalPages ?? fallbackTotalPages,
            loading: false,
            error: message || "Failed to load page",
          },
        };
      });
    }
  };

  const handleTableSort = (
    tableName: string,
    column: string,
    mode: SortMode,
  ) => {
    const newSortState: TableSortState = {
      sortBy: mode === "none" ? null : column,
      sortMode: mode,
    };
    setTableSortStates((prev) => ({ ...prev, [tableName]: newSortState }));

    if (mode === "none") {
      // Clear override to go back to original data
      setTablePageOverrides((prev) => {
        const next = { ...prev };
        delete next[tableName];
        return next;
      });
    } else {
      fetchTablePage(tableName, 1, column, mode);
    }
  };

  const groups = useAssayGroups(data, assayTypeLabels);

  if (!geneDisplayName) {
    return null;
  }

  const hasMultipleGroups = groups.length > 1;

  return (
    <div
      style={{
        width: showToc ? "min(1400px, 96%)" : "min(1100px, 96%)",
        margin: "28px auto",
        color: "#1f2937",
        display: "flex",
        gap: 24,
        alignItems: "flex-start",
      }}
    >
      {showToc && data.length > 0 && (
        <DatasetToc
          groups={groups}
          anchorPrefix="table-"
          style={{ marginTop: 50 }}
        />
      )}
      <div
        style={{
          flex: 1,
          minWidth: 0,
          marginLeft: showToc && data.length === 0 ? 244 : undefined,
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            flexWrap: "wrap",
            gap: 8,
            marginBottom: 4,
          }}
        >
          <h2 style={{ margin: 0 }}>Results for {geneDisplayName}</h2>
          {REGIONS_ENABLED &&
            ((perturbedGene && perturbedGene.kind !== "control") ||
              (targetGene && targetGene.kind !== "control")) && (() => {
              const pSym =
                perturbedGene && perturbedGene.kind !== "control"
                  ? (perturbedGene.humanSymbol ??
                    perturbedGene.mouseSymbols?.[0] ??
                    perturbedGene.displayLabel)
                  : null;
              const tSym =
                targetGene && targetGene.kind !== "control"
                  ? (targetGene.humanSymbol ??
                    targetGene.mouseSymbols?.[0] ??
                    targetGene.displayLabel)
                  : null;
              const q = new URLSearchParams({ mode: "signal" });
              if (pSym) q.set("perturbed", pSym);
              if (tSym) q.set("target", tSym);
              if (pSym && !tSym) {
                q.set("atlas", "coronal");
                q.set("slice", "3");
              }
              return (
                <Link
                  href={`/regions?${q.toString()}`}
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: LINK.color,
                    textDecoration: "none",
                  }}
                >
                  Explore on Brain Atlas →
                </Link>
              );
            })()}
        </div>
        <PillLegend dimensions={["assay"]} roles style={{ marginBottom: 12 }} />
        {/* The "all controls" sentinel isn't a real gene to describe, so it
            gets no side panel — otherwise it renders a misleading
            "Perturbed/Target gene: CONTROL" header over an empty blurb (#192). */}
        {perturbedGene && perturbedGene.kind !== "control" && (
          <GeneSidePanel
            label="Perturbed"
            geneSymbol={
              perturbedGene.humanSymbol ?? perturbedGene.displayLabel ?? "—"
            }
            info={perturbedInfo}
            assayTypeLabels={assayTypeLabels}
            tone="perturbed"
          />
        )}
        {targetGene && targetGene.kind !== "control" && (
          <GeneSidePanel
            label="Target"
            geneSymbol={
              targetGene.humanSymbol ?? targetGene.displayLabel ?? "—"
            }
            info={targetInfo}
            assayTypeLabels={assayTypeLabels}
            tone="target"
          />
        )}
        {data.length === 0 && (
          <div style={{ color: TEXT.secondary }}>No results found in any dataset.</div>
        )}
        {groups.map((group) => (
          <div key={group.assayKey}>
            {hasMultipleGroups && (
              <div
                id={`assay-group-${group.assayKey}`}
                style={{
                  marginTop: 24,
                  marginBottom: 6,
                  padding: "8px 0",
                  borderBottom: `2px solid ${TAG.assay.background}`,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  scrollMarginTop: 16,
                }}
              >
                <span
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: TAG.assay.color,
                    backgroundColor: TAG.assay.background,
                    borderRadius: 9999,
                    padding: "3px 10px",
                    textTransform: "uppercase",
                    letterSpacing: "0.03em",
                  }}
                >
                  {group.label}
                </span>
                <span style={{ fontSize: 13, color: "#6b7280" }}>
                  {group.items.length} dataset
                  {group.items.length !== 1 ? "s" : ""}
                </span>
              </div>
            )}
            {group.items.map((section) => {
              const override = tablePageOverrides[section.tableName];
              const effectiveRows = override ? override.rows : section.rows;
              const effectiveTotalRows = override
                ? override.totalRows
                : (section.totalRows ?? section.rows.length);
              const effectivePage = override ? override.page : 1;
              const effectiveTotalPages = override
                ? override.totalPages
                : Math.max(1, Math.ceil(effectiveTotalRows / ROW_LIMIT));
              const isPageLoading = override?.loading ?? false;
              const pageError = override?.error ?? null;
              const hasPagination = effectiveTotalPages > 1;
              const currentSort = tableSortStates[section.tableName];

              return (
                <div
                  key={section.tableName}
                  id={`table-${section.tableName}`}
                  style={{
                    marginTop: 18,
                    background: "#ffffff",
                    border: "1px solid #e5e7eb",
                    borderRadius: 12,
                    overflow: "hidden",
                    scrollMarginTop: 16,
                  }}
                >
                  <div
                    style={{
                      padding: "12px 14px",
                      borderBottom: "1px solid #e5e7eb",
                      fontWeight: 600,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 12,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                      {formatTableName(section.tableName, section.mediumLabel)}
                      {section.source && (
                        <InfoTooltip
                          text={`Source: ${section.source}`}
                          size={14}
                        />
                      )}
                      <DestinationBadge destinations={section.destinations} />
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        flexShrink: 0,
                        flexWrap: "wrap",
                        fontSize: 13,
                        fontWeight: 500,
                      }}
                    >
                      <a
                        href={`/api/download/tables/${encodeURIComponent(section.tableName)}.tsv`}
                        style={{
                          padding: "3px 8px",
                          background: "#ffffff",
                          border: "1px solid #d1d5db",
                          borderRadius: 6,
                          color: "#1f2937",
                          textDecoration: "none",
                          whiteSpace: "nowrap",
                        }}
                        title="Download the full table as TSV"
                      >
                        TSV
                      </a>
                      <a
                        href={`/api/download/metadata/${encodeURIComponent(section.tableName)}.yaml`}
                        style={{
                          padding: "3px 8px",
                          background: "#ffffff",
                          border: "1px solid #d1d5db",
                          borderRadius: 6,
                          color: "#1f2937",
                          textDecoration: "none",
                          whiteSpace: "nowrap",
                        }}
                        title="Download metadata YAML"
                      >
                        YAML
                      </a>
                      <Link
                        href={datasetHref(
                          {
                            table_name: section.tableName,
                            short_label: section.shortLabel,
                          },
                          "open",
                        )}
                        style={{
                          color: LINK.color,
                          textDecoration: "none",
                          whiteSpace: "nowrap",
                        }}
                        title="Open the full data table for this dataset"
                      >
                        View full data table →
                      </Link>
                    </div>
                  </div>
                  {section.description && (
                    <div
                      style={{
                        padding: "10px 14px",
                        color: "#6b7280",
                        fontSize: 14,
                      }}
                    >
                      <DatasetDescription text={section.description} />
                    </div>
                  )}
                  {(section.publicationFirstAuthor ||
                    section.publicationLastAuthor ||
                    section.publicationYear ||
                    section.publicationJournal ||
                    section.publicationDoi) && (
                    <div
                      style={{
                        padding: "4px 14px 8px",
                        fontSize: 13,
                        color: "#6b7280",
                      }}
                    >
                      <span style={{ fontWeight: 500 }}>Publication:</span>{" "}
                      {formatAuthors(
                        section.publicationFirstAuthor,
                        section.publicationLastAuthor,
                        section.publicationAuthorCount,
                      )}
                      {section.publicationYear
                        ? ` (${section.publicationYear})`
                        : ""}
                      {section.publicationJournal
                        ? `, ${section.publicationJournal}`
                        : ""}
                      {section.publicationDoi && (
                        <>
                          {", "}
                          <a
                            href={`https://doi.org/${section.publicationDoi}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{
                              color: LINK.color,
                              textDecoration: "underline",
                            }}
                          >
                            DOI: {section.publicationDoi}
                          </a>
                        </>
                      )}
                    </div>
                  )}
                  <div
                    style={{
                      opacity: isPageLoading ? 0.5 : 1,
                      pointerEvents: isPageLoading ? "none" : "auto",
                      position: "relative",
                      transition: "opacity 0.15s",
                    }}
                  >
                    <DataTable
                      columns={section.displayColumns}
                      rows={effectiveRows}
                      totalRows={effectiveTotalRows}
                      scalarColumns={section.scalarColumns}
                      fieldLabels={section.fieldLabels}
                      columnLabels={section.columnLabels}
                      geneColumns={section.geneColumns}
                      perturbedGeneColumns={section.perturbedGeneColumns}
                      pvalueColumn={section.pvalueColumn}
                      fdrColumn={section.fdrColumn}
                      showSummary={false}
                      sortColumn={currentSort?.sortBy ?? null}
                      sortMode={currentSort?.sortMode ?? "none"}
                      onSort={(col, mode) =>
                        handleTableSort(section.tableName, col, mode)
                      }
                      currentPerturbedSymbol={
                        perturbedGene?.humanSymbol ?? null
                      }
                      currentTargetSymbol={targetGene?.humanSymbol ?? null}
                    />
                    {isPageLoading && (
                      <div
                        style={{
                          position: "absolute",
                          top: "50%",
                          left: "50%",
                          transform: "translate(-50%, -50%)",
                          fontSize: 14,
                          color: "#6b7280",
                          background: "rgba(255, 255, 255, 0.92)",
                          border: "1px solid #d1d5db",
                          borderRadius: 9999,
                          padding: "6px 12px",
                        }}
                      >
                        Loading page {effectivePage}...
                      </div>
                    )}
                  </div>
                  {pageError && (
                    <div
                      style={{
                        padding: "8px 14px",
                        fontSize: 13,
                        color: BOX.error.color,
                        borderTop: "1px solid #e5e7eb",
                        background: BOX.error.background,
                      }}
                    >
                      Failed to load page. {pageError}
                    </div>
                  )}
                  {(effectiveRows.length > 0 || hasPagination) && (
                    <Pagination
                      variant="bar"
                      ariaLabel={`Pagination for ${formatTableName(section.tableName, section.mediumLabel)}`}
                      page={effectivePage}
                      totalPages={effectiveTotalPages}
                      loading={isPageLoading}
                      showWhenSinglePage
                      summary={
                        hasPagination
                          ? `Showing rows ${((effectivePage - 1) * ROW_LIMIT + 1).toLocaleString()}\u2013${((effectivePage - 1) * ROW_LIMIT + effectiveRows.length).toLocaleString()} of ${effectiveTotalRows.toLocaleString()}`
                          : `Showing all ${effectiveRows.length}`
                      }
                      onPageChange={(targetPage) =>
                        fetchTablePage(
                          section.tableName,
                          targetPage,
                          currentSort?.sortBy,
                          currentSort?.sortMode,
                        )
                      }
                    />
                  )}
                  {section.effectColumn && (
                    <div
                      style={{
                        borderTop: "1px solid #e5e7eb",
                        background: "#f8fafc",
                      }}
                    >
                      <button
                        type="button"
                        aria-expanded={expandedDistributions.has(
                          section.tableName,
                        )}
                        onClick={() => toggleDistribution(section.tableName)}
                        style={{
                          width: "100%",
                          padding: "8px 14px",
                          background: "none",
                          border: "none",
                          cursor: "pointer",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          fontSize: 13,
                          fontWeight: 600,
                          color: BOX.info.color,
                        }}
                      >
                        <span>
                          Volcano plot ({section.effectColumn} vs p-value)
                        </span>
                        <span style={{ fontSize: 12, color: "#6b7280" }}>
                          {expandedDistributions.has(section.tableName)
                            ? "▲ Hide"
                            : "▼ Show"}
                        </span>
                      </button>
                      {expandedDistributions.has(section.tableName) && (
                        <div style={{ padding: "0 14px 14px" }}>
                          <EffectDistributionChart
                            tableName={section.tableName}
                            perturbedCentralGeneId={
                              perturbedCentralGeneId ?? undefined
                            }
                            targetCentralGeneId={
                              targetCentralGeneId ?? undefined
                            }
                            geneSymbol={targetGene?.humanSymbol ?? undefined}
                            perturbedGeneSymbol={
                              perturbedGene?.humanSymbol ?? undefined
                            }
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
