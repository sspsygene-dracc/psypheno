import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/router";
import DataTable from "@/components/DataTable";
import DatasetToc, { useAssayGroups } from "@/components/DatasetToc";
import PageLayout from "@/components/PageLayout";
import Pagination from "@/components/Pagination";
import { formatTableName } from "@/lib/dataset-format";
import { BOX, LINK, TAG } from "@/lib/palette";
import { useMediaQuery } from "@/lib/use-media-query";

const PAGE_SIZE = 10;

type Regulation = "any" | "up" | "down";

type DatasetTableMeta = {
  tableName: string;
  shortLabel: string | null;
  mediumLabel: string | null;
  longLabel: string | null;
  pvalueColumn: string | null;
  fdrColumn: string | null;
  effectColumn: string | null;
  assay: string[] | null;
  condition: string[] | null;
  organismKey: string[] | null;
};

type DatasetSigResult = {
  rows: Record<string, unknown>[];
  totalRows: number;
  displayColumns: string[];
  scalarColumns: string[];
  geneColumns: string[];
  perturbedGeneColumns: string[];
  pvalueColumn: string | null;
  fdrColumn: string | null;
  fieldLabels: Record<string, string> | null;
  columnLabels: Record<string, string> | null;
  page: number;
};

/* --- Per-dataset significant rows section --- */
function DatasetSection({
  meta,
  filterBy,
  sortBy,
  regulation,
}: {
  meta: DatasetTableMeta;
  filterBy: "pvalue" | "fdr";
  sortBy: "pvalue" | "fdr";
  regulation: Regulation;
}) {
  const filterKey = `${filterBy}:${sortBy}:${regulation}`;
  const [prevFilterKey, setPrevFilterKey] = useState(filterKey);
  const [page, setPage] = useState(1);
  if (prevFilterKey !== filterKey) {
    setPrevFilterKey(filterKey);
    setPage(1);
  }

  const fetchKey = `${meta.tableName}:${page}:${filterKey}`;
  const [prevFetchKey, setPrevFetchKey] = useState(fetchKey);
  const [result, setResult] = useState<DatasetSigResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  if (prevFetchKey !== fetchKey) {
    setPrevFetchKey(fetchKey);
    setResult(null);
    setLoading(true);
    setError(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      tableName: meta.tableName,
      page: String(page),
      pageSize: String(PAGE_SIZE),
      filterBy,
      sortBy,
      regulation,
    });
    fetch(`/api/dataset-significant-rows?${params}`, {
      signal: controller.signal,
    })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        setResult({
          rows: data.rows,
          totalRows: data.totalRows,
          displayColumns: data.displayColumns,
          scalarColumns: data.scalarColumns,
          geneColumns: data.geneColumns ?? [],
          perturbedGeneColumns: data.perturbedGeneColumns ?? [],
          pvalueColumn: data.pvalueColumn ?? null,
          fdrColumn: data.fdrColumn ?? null,
          fieldLabels: data.fieldLabels,
          columnLabels: data.columnLabels ?? null,
          page: data.page,
        });
        setLoading(false);
      })
      .catch((err) => {
        if (err instanceof Error && err.name === "AbortError") return;
        setResult(null);
        setError(err instanceof Error ? err.message : "Failed to load");
        setLoading(false);
      });
    return () => controller.abort();
  }, [meta.tableName, page, filterBy, sortBy, regulation]);

  if (!loading && !error && (!result || result.totalRows === 0)) return null;

  const totalPages = result
    ? Math.max(1, Math.ceil(result.totalRows / PAGE_SIZE))
    : 1;

  return (
    <div
      style={{
        marginBottom: 16,
        background: "#ffffff",
        border: "1px solid #e5e7eb",
        borderRadius: 12,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          padding: "12px 14px",
          borderBottom: "1px solid #e5e7eb",
          fontWeight: 600,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <span>{formatTableName(meta.tableName, meta.mediumLabel)}</span>
        {result && (
          <span style={{ fontSize: 13, fontWeight: 400, color: "#6b7280" }}>
            {result.totalRows} significant row
            {result.totalRows !== 1 ? "s" : ""}
          </span>
        )}
      </div>
      {loading && (
        <div style={{ padding: 16, color: "#6b7280", fontSize: 14 }}>
          Loading...
        </div>
      )}
      {!loading && error && (
        <div
          role="alert"
          style={{
            margin: 12,
            padding: "10px 14px",
            borderRadius: 8,
            fontSize: 13,
            ...BOX.error,
          }}
        >
          Failed to load significant rows: {error}
        </div>
      )}
      {!loading && !error && result && result.rows.length > 0 && (
        <>
          <DataTable
            columns={result.displayColumns}
            rows={result.rows}
            scalarColumns={result.scalarColumns}
            geneColumns={result.geneColumns}
            perturbedGeneColumns={result.perturbedGeneColumns}
            pvalueColumn={result.pvalueColumn}
            fdrColumn={result.fdrColumn}
            highlightSignificantRows={false}
            fieldLabels={result.fieldLabels ?? undefined}
            columnLabels={result.columnLabels ?? undefined}
            showSummary={false}
          />
          {totalPages > 1 && (
            <Pagination
              page={page}
              totalPages={totalPages}
              total={result.totalRows}
              loading={loading}
              onPageChange={setPage}
              summary={`Page ${page} of ${totalPages} (${result.totalRows} rows)`}
              variant="bar"
            />
          )}
        </>
      )}
    </div>
  );
}

/* --- Main page --- */
export default function SignificantRowsPage() {
  const [sigFilterBy, setSigFilterBy] = useState<"pvalue" | "fdr">("pvalue");
  const [sigSortBy, setSigSortBy] = useState<"pvalue" | "fdr">("pvalue");
  const [datasetTables, setDatasetTables] = useState<DatasetTableMeta[]>([]);
  const [assayTypeLabels, setAssayTypeLabels] = useState<
    Record<string, string>
  >({});
  const [conditionTypeLabels, setConditionTypeLabels] = useState<
    Record<string, string>
  >({});
  const [organismTypeLabels, setOrganismTypeLabels] = useState<
    Record<string, string>
  >({});
  const [assayFilter, setAssayFilter] = useState<string | null>(null);
  const [conditionFilter, setConditionFilter] = useState<string | null>(null);
  const [organismFilter, setOrganismFilter] = useState<string | null>(null);
  const [regulation, setRegulation] = useState<Regulation>("any");
  const [datasetsLoading, setDatasetsLoading] = useState(true);
  const [datasetsError, setDatasetsError] = useState<string | null>(null);
  const showToc = useMediaQuery("(min-width: 900px)", false);
  const router = useRouter();

  const [prevRouterReady, setPrevRouterReady] = useState(false);
  if (router.isReady && !prevRouterReady) {
    setPrevRouterReady(true);
    const { assay, condition, organism, reg } = router.query;
    if (typeof assay === "string") setAssayFilter(assay);
    if (typeof condition === "string") setConditionFilter(condition);
    if (typeof organism === "string") setOrganismFilter(organism);
    if (typeof reg === "string" && ["any", "up", "down"].includes(reg)) {
      setRegulation(reg as Regulation);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/dataset-tables-with-pvalues", { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        setDatasetsError(null);
        setDatasetTables(data.tables);
        setAssayTypeLabels(data.assayTypeLabels ?? {});
        setConditionTypeLabels(data.conditionTypeLabels ?? {});
        setOrganismTypeLabels(data.organismTypeLabels ?? {});
        setDatasetsLoading(false);
      })
      .catch((err) => {
        if (err instanceof Error && err.name === "AbortError") return;
        setDatasetsError(
          err instanceof Error ? err.message : "Failed to load datasets",
        );
        setDatasetsLoading(false);
      });
    return () => controller.abort();
  }, []);

  const tocGroups = useAssayGroups(datasetTables, assayTypeLabels);
  const filteredTocGroups = useMemo(
    () =>
      tocGroups
        .filter((group) => !assayFilter || group.assayKey === assayFilter)
        .map((group) => ({
          ...group,
          items: (group.items as DatasetTableMeta[]).filter((t) => {
            const hasCol =
              sigFilterBy === "pvalue" ? t.pvalueColumn : t.fdrColumn;
            if (!hasCol) return false;
            if (regulation !== "any" && !t.effectColumn) return false;
            if (
              conditionFilter &&
              !(t.condition ?? []).includes(conditionFilter)
            )
              return false;
            if (
              organismFilter &&
              !(t.organismKey ?? []).includes(organismFilter)
            )
              return false;
            return true;
          }),
        }))
        .filter((group) => group.items.length > 0),
    [
      tocGroups,
      assayFilter,
      sigFilterBy,
      regulation,
      conditionFilter,
      organismFilter,
    ],
  );

  // Derive available assay/condition filters from dataset tables
  const availableAssays = [
    ...new Set(
      datasetTables.flatMap((t) => t.assay ?? []).filter(Boolean),
    ),
  ].sort();
  const availableConditions = [
    ...new Set(
      datasetTables.flatMap((t) => t.condition ?? []).filter(Boolean),
    ),
  ].sort();
  const availableOrganisms = [
    ...new Set(
      datasetTables.flatMap((t) => t.organismKey ?? []).filter(Boolean),
    ),
  ].sort();

  const radioLabelStyle: React.CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    cursor: "pointer",
    color: "#4b5563",
    whiteSpace: "nowrap",
    fontSize: 14,
  };

  return (
    <PageLayout
      title="Significant Rows by Dataset — SSPsyGene"
      maxWidth={showToc ? 1200 : 1000}
    >
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>
        Significant Rows (&lt; 0.05) by Dataset
      </h1>
      <p
        style={{
          color: "#4b5563",
          fontSize: 15,
          lineHeight: 1.7,
          marginBottom: 20,
        }}
      >
        Browse the most significant rows from each dataset table. Use the
        filters below to narrow by assay type, condition, and significance
        measure.{" "}
        <Link
          href="/most-significant"
          style={{ color: LINK.color, textDecoration: "none" }}
        >
          See gene ranking by combined p-values &rarr;
        </Link>
      </p>

      {/* Regulation, assay, condition, organism filters */}
      <div
        style={{
          marginBottom: 12,
          background: "#f9fafb",
          border: "1px solid #e5e7eb",
          borderRadius: 8,
          padding: "10px 14px",
          fontSize: 13,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 14,
            flexWrap: "wrap",
            marginBottom:
              availableAssays.length > 0 ||
              availableConditions.length > 0 ||
              availableOrganisms.length > 0
                ? 8
                : 0,
          }}
        >
          <span
            style={{
              fontWeight: 600,
              color: "#374151",
              whiteSpace: "nowrap",
            }}
          >
            Regulation:
          </span>
          <label style={radioLabelStyle}>
            <input
              type="radio"
              name="regulationFilter"
              checked={regulation === "any"}
              onChange={() => setRegulation("any")}
            />
            All
          </label>
          <label style={radioLabelStyle}>
            <input
              type="radio"
              name="regulationFilter"
              checked={regulation === "up"}
              onChange={() => setRegulation("up")}
            />
            Up-regulated
          </label>
          <label style={radioLabelStyle}>
            <input
              type="radio"
              name="regulationFilter"
              checked={regulation === "down"}
              onChange={() => setRegulation("down")}
            />
            Down-regulated
          </label>
        </div>
        {availableAssays.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 14,
              flexWrap: "wrap",
              marginBottom:
                availableConditions.length > 0 || availableOrganisms.length > 0
                  ? 8
                  : 0,
            }}
          >
            <span
              style={{
                fontWeight: 600,
                color: "#374151",
                whiteSpace: "nowrap",
              }}
            >
              Assay type:
            </span>
            <label style={radioLabelStyle}>
              <input
                type="radio"
                name="assayFilter"
                checked={assayFilter === null}
                onChange={() => setAssayFilter(null)}
              />
              All
            </label>
            {availableAssays.map((key) => (
              <label key={key} style={radioLabelStyle}>
                <input
                  type="radio"
                  name="assayFilter"
                  checked={assayFilter === key}
                  onChange={() => setAssayFilter(key)}
                />
                {assayTypeLabels[key] || key}
              </label>
            ))}
          </div>
        )}
        {availableConditions.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 14,
              flexWrap: "wrap",
              marginBottom: availableOrganisms.length > 0 ? 8 : 0,
            }}
          >
            <span
              style={{
                fontWeight: 600,
                color: "#374151",
                whiteSpace: "nowrap",
              }}
            >
              Condition:
            </span>
            <label style={radioLabelStyle}>
              <input
                type="radio"
                name="conditionFilter"
                checked={conditionFilter === null}
                onChange={() => setConditionFilter(null)}
              />
              All
            </label>
            {availableConditions.map((key) => (
              <label key={key} style={radioLabelStyle}>
                <input
                  type="radio"
                  name="conditionFilter"
                  checked={conditionFilter === key}
                  onChange={() => setConditionFilter(key)}
                />
                {conditionTypeLabels[key] || key}
              </label>
            ))}
          </div>
        )}
        {availableOrganisms.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 14,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontWeight: 600,
                color: "#374151",
                whiteSpace: "nowrap",
              }}
            >
              Organism:
            </span>
            <label style={radioLabelStyle}>
              <input
                type="radio"
                name="organismFilter"
                checked={organismFilter === null}
                onChange={() => setOrganismFilter(null)}
              />
              All
            </label>
            {availableOrganisms.map((key) => (
              <label key={key} style={radioLabelStyle}>
                <input
                  type="radio"
                  name="organismFilter"
                  checked={organismFilter === key}
                  onChange={() => setOrganismFilter(key)}
                />
                {organismTypeLabels[key] || key}
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Filter/sort controls */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          marginBottom: 12,
          flexWrap: "wrap",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            fontSize: 13,
          }}
        >
          <span style={{ color: "#6b7280" }}>Rows where</span>
          <select
            aria-label="Significance filter measure"
            value={sigFilterBy}
            onChange={(e) =>
              setSigFilterBy(e.target.value as "pvalue" | "fdr")
            }
            style={{
              padding: "4px 8px",
              borderRadius: 6,
              border: "1px solid #d1d5db",
              fontSize: 13,
            }}
          >
            <option value="pvalue">p-value</option>
            <option value="fdr">FDR</option>
          </select>
          <span style={{ color: "#6b7280" }}>&lt; 0.05, sorted by</span>
          <select
            aria-label="Significance sort measure"
            value={sigSortBy}
            onChange={(e) => setSigSortBy(e.target.value as "pvalue" | "fdr")}
            style={{
              padding: "4px 8px",
              borderRadius: 6,
              border: "1px solid #d1d5db",
              fontSize: 13,
            }}
          >
            <option value="pvalue">p-value</option>
            <option value="fdr">FDR</option>
          </select>
        </div>
      </div>

      <div style={{ display: "flex", gap: 24, alignItems: "flex-start" }}>
        {showToc && filteredTocGroups.length > 0 && (
          <DatasetToc groups={filteredTocGroups} anchorPrefix="sig-dataset-" />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          {datasetsLoading ? (
            <div style={{ color: "#6b7280", padding: "12px 0" }}>
              Loading datasets...
            </div>
          ) : datasetsError ? (
            <div
              role="alert"
              style={{
                padding: "12px 14px",
                borderRadius: 8,
                fontSize: 14,
                ...BOX.error,
              }}
            >
              Failed to load datasets: {datasetsError}
            </div>
          ) : (
            filteredTocGroups.map((group) => {
              const filtered = group.items as DatasetTableMeta[];
              return (
                <div key={group.assayKey}>
                  {filteredTocGroups.length > 1 && (
                    <div
                      style={{
                        marginTop: 24,
                        marginBottom: 6,
                        padding: "8px 0",
                        borderBottom: `2px solid ${TAG.assay.background}`,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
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
                        {filtered.length} dataset
                        {filtered.length !== 1 ? "s" : ""}
                      </span>
                    </div>
                  )}
                  {filtered.map((t) => (
                    <div
                      key={t.tableName}
                      id={`sig-dataset-${t.tableName}`}
                      style={{ scrollMarginTop: 16 }}
                    >
                      <DatasetSection
                        meta={t}
                        filterBy={sigFilterBy}
                        sortBy={sigSortBy}
                        regulation={regulation}
                      />
                    </div>
                  ))}
                </div>
              );
            })
          )}
        </div>
      </div>
    </PageLayout>
  );
}
