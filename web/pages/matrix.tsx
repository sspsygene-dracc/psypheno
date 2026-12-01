import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/router";
import PageLayout from "@/components/PageLayout";
import CollatedMatrix, { type MetricDomains } from "@/components/CollatedMatrix";
import { MetricLegend } from "@/components/matrix/MatrixLegend";
import { MatrixMethods } from "@/components/matrix/MatrixMethods";
import { MatrixToolbar } from "@/components/matrix/MatrixToolbar";
import { TablesFilterNote } from "@/components/matrix/TablesFilterNote";
import type { LowerTriangleMode } from "@/lib/matrix-canvas";
import { orderColumns, orderRows } from "@/lib/matrix-clustering";
import {
  groupColumns,
  parseTablesParam,
  restrictToTables,
  type ColumnGroupKey,
} from "@/lib/matrix-grouping";
import type {
  CollatedMatrixResponse,
  MatrixMode,
} from "@/lib/collated-matrix-types";
import { ERROR_TEXT } from "@/lib/palette";

export default function MatrixPage() {
  const [mode, setMode] = useState<MatrixMode>("expanded");
  const [colsPerDataset, setColsPerDataset] = useState(25);
  const [readouts, setReadouts] = useState(100);
  // By-readout view: lower triangle shows direction (default) or agreement.
  const [lowerMode, setLowerMode] = useState<LowerTriangleMode>("direction");
  // The per-study views remember which one was last shown, so toggling the
  // collated view off returns to it.
  const [lastStudyMode, setLastStudyMode] = useState<MatrixMode>("expanded");
  const fetchKey = `${colsPerDataset}:${mode}:${readouts}`;
  const [fetchState, setFetchState] = useState<{
    key: string;
    data: CollatedMatrixResponse | null;
    error: string | null;
  } | null>(null);
  const [clusterRows, setClusterRows] = useState(false);
  const [clusterCols, setClusterCols] = useState(false);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  // By study views: which dataset property groups the columns.
  const [groupBy, setGroupBy] = useState<ColumnGroupKey>("modality");

  const toggleHide = (sourceTable: string) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(sourceTable)) next.delete(sourceTable);
      else next.add(sourceTable);
      return next;
    });

  useEffect(() => {
    let cancelled = false;
    fetch(
      `/api/collated-matrix?colsPerDataset=${colsPerDataset}&mode=${mode}` +
        `&readouts=${readouts}`,
    )
      .then((res) => {
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        return res.json() as Promise<CollatedMatrixResponse>;
      })
      .then((json) => {
        if (!cancelled) {
          setFetchState({ key: fetchKey, data: json, error: null });
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setFetchState((prev) => ({
            key: fetchKey,
            data: prev?.data ?? null,
            error: e instanceof Error ? e.message : "Failed to load matrix",
          }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [colsPerDataset, mode, readouts, fetchKey]);

  const loading = fetchState?.key !== fetchKey;
  const data = fetchState?.data ?? null;
  const error = fetchState?.key === fetchKey ? fetchState.error : null;

  // ?tables=a,b (e.g. from /regions): the By study views show only those
  // source tables, and only the genes with data in them. The by-readout view
  // pools readouts across studies, so the restriction doesn't apply there.
  const router = useRouter();
  const tablesFilter = useMemo(
    () => parseTablesParam(router.query.tables),
    [router.query.tables],
  );
  const restriction = mode === "collated" ? null : tablesFilter;
  const restricted = useMemo(
    () => restrictToTables(data?.columns ?? [], data?.genes ?? [], restriction),
    [data, restriction],
  );
  const genes = restricted.genes;
  const sections = useMemo(() => data?.sections ?? [], [data]);
  const columns = restricted.columns;
  const meta = data?.meta;

  const metricDomains: MetricDomains = useMemo(() => {
    const out: MetricDomains = {};
    for (const m of meta?.metrics ?? []) out[m.id] = m.domain;
    return out;
  }, [meta]);

  // Visible columns (hidden datasets dropped) then optional clustering.
  const visibleColumns = useMemo(
    () => columns.filter((c) => !hidden.has(c.sourceTable)),
    [columns, hidden],
  );

  // "Group columns by" (By study only). Clustering replaces the grouping.
  const sectionLabel = useMemo(
    () => new Map(sections.map((s) => [s.key, s.label])),
    [sections],
  );
  const grouped = useMemo(
    () =>
      mode === "collated" || clusterCols
        ? null
        : groupColumns(visibleColumns, groupBy, sectionLabel, data?.datasetGroups),
    [mode, clusterCols, visibleColumns, groupBy, sectionLabel, data],
  );

  const orderedColumns = useMemo(
    () =>
      clusterCols
        ? orderColumns(genes, visibleColumns).map((i) => visibleColumns[i])
        : (grouped?.columns ?? visibleColumns),
    [clusterCols, genes, visibleColumns, grouped],
  );

  const orderedGenes = useMemo(
    () =>
      clusterRows
        ? orderRows(genes, visibleColumns).map((i) => genes[i])
        : genes,
    [clusterRows, genes, visibleColumns],
  );

  return (
    <PageLayout
      title="Cross-modality matrix — SSPsyGene"
      maxWidth="94vw"
      mainStyle={{ padding: "32px 16px" }}
    >
      <h1
        style={{
          color: "#1f2937",
          fontSize: 32,
          fontWeight: 700,
          marginBottom: 8,
        }}
      >
        Cross-modality matrix
      </h1>
      <p
        style={{
          color: "#4b5563",
          marginBottom: 16,
          lineHeight: 1.5,
          maxWidth: 840,
        }}
      >
        Every experimentally perturbed SSPsyGene target gene (rows) against{" "}
        {mode === "collated"
          ? "the readouts measured after perturbing it"
          : "each experimental dataset"}{" "}
        (columns).{" "}
        {mode === "collated" ? (
          <>
            Columns are <strong>readouts pooled across studies</strong>:
            phenotypes, then genes. Each cell asks: of the studies that measured
            this readout after perturbing this gene, how many found a significant
            change? The upper-left triangle shows that percentage; the lower-right
            shows whether the significant studies agree on the direction. Click a
            cell for the studies behind it.
          </>
        ) : mode === "summary" ? (
          <>
            Each dataset is collapsed to a single column, colored by{" "}
            <strong>how many of its readouts</strong> came back significant for
            that gene &mdash; counted over every readout the dataset measured.
            Click a cell for the exact counts.
          </>
        ) : (
          <>
            Each dataset fans out into its raw measurements &mdash; one column per
            measured target gene or phenotype &mdash; colored by its own metric
            (see the legends).
          </>
        )}{" "}
        Row and column gene names link to their gene search; each dataset heading
        links to its full table. The matrix is{" "}
        <strong>intentionally sparse</strong> &mdash; gaps are expected.
      </p>

      {data && <MatrixMethods data={data} />}

      <MatrixToolbar
        mode={mode}
        colsPerDataset={colsPerDataset}
        readouts={readouts}
        lowerMode={lowerMode}
        clusterRows={clusterRows}
        clusterCols={clusterCols}
        groupBy={groupBy}
        hiddenCount={hidden.size}
        loading={loading}
        data={data}
        onSelectStudyMode={() => setMode(lastStudyMode)}
        onSelectCollatedMode={() => {
          if (mode !== "collated") setLastStudyMode(mode);
          setHidden(new Set());
          setMode("collated");
        }}
        onToggleClusterRows={() => setClusterRows((v) => !v)}
        onToggleClusterCols={() => setClusterCols((v) => !v)}
        onUnhideAll={() => setHidden(new Set())}
        onChangeGroupBy={setGroupBy}
        onChangeReadouts={setReadouts}
        onChangeLowerMode={setLowerMode}
        onSelectSummaryMode={() => setMode("summary")}
        onSelectColsPerDataset={(k) => {
          setColsPerDataset(k);
          setMode("expanded");
        }}
      />

      {tablesFilter && data && (
        <TablesFilterNote
          tables={tablesFilter}
          allColumns={data.columns}
          collated={mode === "collated"}
        />
      )}

      {loading && !data && (
        <div style={{ color: "#6b7280", marginTop: 16 }}>
          Loading matrix&hellip;
        </div>
      )}

      {error && <div style={{ color: ERROR_TEXT, marginTop: 16 }}>{error}</div>}

      {!error && data && genes.length === 0 && (
        <div style={{ color: "#6b7280", marginTop: 16 }}>
          No perturbed-gene data available yet.
        </div>
      )}

      {!error && data && genes.length > 0 && (
        <div
          style={{
            opacity: loading ? 0.55 : 1,
            pointerEvents: loading ? "none" : "auto",
            transition: "opacity 0.15s",
          }}
        >
          <div style={{ fontSize: 13, color: "#6b7280", marginBottom: 6 }}>
            {orderedGenes.length.toLocaleString()} perturbed genes &times;{" "}
            {orderedColumns.length.toLocaleString()}{" "}
            {mode === "summary"
              ? "datasets"
              : mode === "collated"
                ? `readouts, pooled over ${meta?.collatedStudies?.length ?? 0} studies`
                : "columns"}
            {mode === "collated" &&
              (meta?.collatedStudiesInSeveralSections?.length ?? 0) > 0 && (
                <span>
                  {" "}
                  ({meta!.collatedStudiesInSeveralSections!.join(", ")}{" "}
                  {meta!.collatedStudiesInSeveralSections!.length === 1
                    ? "contributes"
                    : "contribute"}{" "}
                  to more than one section, so the section counts add up to more)
                </span>
              )}
            {hidden.size > 0 && (
              <span style={{ color: "#6b7280" }}>
                {" "}
                &mdash; {hidden.size} dataset{hidden.size === 1 ? "" : "s"} hidden
              </span>
            )}
            {mode === "expanded" && meta?.expandedColumnsTruncated && (
              <span style={{ color: "#6b7280" }}>
                {" "}
                &mdash; top {meta.colsPerDataset} per dataset shown
              </span>
            )}{" "}
            <span style={{ color: "#111827", fontWeight: 700 }}>
              &mdash; click any cell for its value
            </span>
          </div>
          {data && (
            <MetricLegend
              data={data}
              lowerMode={mode === "collated" ? lowerMode : "direction"}
            />
          )}
          <CollatedMatrix
            sections={sections}
            columns={orderedColumns}
            genes={orderedGenes}
            metricDomains={metricDomains}
            bandsVisible={mode === "summary" ? false : !clusterCols}
            summary={mode === "summary"}
            lowerMode={mode === "collated" ? lowerMode : "direction"}
            onToggleHide={toggleHide}
            groupBands={grouped?.groups ?? null}
            groupBy={groupBy}
          />
        </div>
      )}
    </PageLayout>
  );
}
