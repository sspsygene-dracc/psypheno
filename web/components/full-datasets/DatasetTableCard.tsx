import Link from "next/link";
import DataTable, { type SortMode } from "@/components/DataTable";
import type { Dataset } from "@/components/DatasetItem";
import DatasetTagChips from "@/components/DatasetTagChips";
import InfoTooltip from "@/components/InfoTooltip";
import Pagination from "@/components/Pagination";
import { formatTableName } from "@/lib/dataset-format";
import type { DatasetData } from "@/lib/use-dataset-table-query";
import styles from "@/pages/full-datasets.module.css";

export default function DatasetTableCard({
  selectedDataset,
  datasetMeta,
  datasetData,
  loadingData,
  loadingPage,
  sortBy,
  sortMode,
  columnFilters,
  onSort,
  onColumnFilterChange,
  onPageChange,
}: {
  selectedDataset: string;
  datasetMeta: Dataset | null;
  datasetData: DatasetData | null;
  loadingData: boolean;
  loadingPage: boolean;
  sortBy: string | null;
  sortMode: SortMode;
  columnFilters: Record<string, string>;
  onSort: (col: string, mode: SortMode) => void;
  onColumnFilterChange: (col: string, value: string) => void;
  onPageChange: (page: number) => void;
}) {
  const currentPage = datasetData?.page ?? 1;
  const totalPages = datasetData?.totalPages ?? 1;
  const hasPagination = totalPages > 1;
  const isPageBusy = loadingData || loadingPage;

  const total = datasetData ? (datasetData.totalRows ?? datasetData.rows.length) : 0;
  const summaryText = datasetData
    ? (() => {
        if (hasPagination) {
          const pageSize = datasetData.pageSize ?? 10;
          const rangeStart = (currentPage - 1) * pageSize + 1;
          const rangeEnd = rangeStart + datasetData.rows.length - 1;
          return `Showing rows ${rangeStart.toLocaleString()}–${rangeEnd.toLocaleString()} of ${total.toLocaleString()}`;
        }
        return `Showing all ${total.toLocaleString()} rows`;
      })()
    : undefined;

  return (
    <div className={styles.tableSection}>
      <div id="dataset-table-top" />
      <div className={styles.tableCard}>
        <div className={styles.tableCardHeader}>
          <div>
            {formatTableName(
              selectedDataset,
              datasetData?.mediumLabel ?? datasetData?.shortLabel,
            )}
            {datasetData?.source && (
              <InfoTooltip text={`Source: ${datasetData.source}`} size={14} />
            )}
            {datasetMeta && (
              <DatasetTagChips
                tags={datasetMeta}
                maxRegions={8}
                style={{
                  display: "flex",
                  marginTop: 6,
                  fontWeight: 500,
                }}
              />
            )}
          </div>
          <div className={styles.tableCardActions}>
            <a
              href={`/api/download/tables/${encodeURIComponent(selectedDataset)}.tsv`}
              className={styles.actionButtonLink}
              title="Download the full table as TSV"
            >
              Download TSV
            </a>
            <a
              href={`/api/download/metadata/${encodeURIComponent(selectedDataset)}.yaml`}
              className={styles.actionButtonLink}
              title="Download the table's metadata as YAML"
            >
              Metadata YAML
            </a>
            {datasetData?.publication?.doi && (
              <Link
                href={`/publications#pub-${encodeURIComponent(
                  datasetData.publication.doi,
                )}`}
                className={styles.inlineLink}
              >
                See on Publications page
              </Link>
            )}
          </div>
        </div>

        {loadingData && !loadingPage && (
          <div className={styles.loadingDataBody}>Loading data...</div>
        )}

        {datasetData && (
          <>
            <div
              className={[
                styles.tableWrap,
                loadingPage ? styles.tableWrapBusy : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <DataTable
                columns={datasetData.displayColumns}
                rows={datasetData.rows}
                scalarColumns={datasetData.scalarColumns}
                geneColumns={datasetData.geneColumns}
                perturbedGeneColumns={datasetData.perturbedGeneColumns}
                pvalueColumn={datasetData.pvalueColumn}
                fdrColumn={datasetData.fdrColumn}
                fieldLabels={datasetData.fieldLabels}
                columnLabels={datasetData.columnLabels}
                showSummary={false}
                sortColumn={sortBy}
                sortMode={sortMode}
                onSort={onSort}
                columnFilters={columnFilters}
                onColumnFilterChange={onColumnFilterChange}
              />
              {loadingPage && (
                <div className={styles.loadingPageOverlay}>Loading...</div>
              )}
            </div>
            <Pagination
              variant="bar"
              page={currentPage}
              totalPages={totalPages}
              loading={isPageBusy}
              onPageChange={onPageChange}
              summary={summaryText}
            />
          </>
        )}
      </div>
    </div>
  );
}
