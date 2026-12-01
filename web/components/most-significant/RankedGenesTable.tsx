import React from "react";
import Link from "next/link";
import DoubleScrollX from "@/components/DoubleScrollX";
import GeneInfoBox from "@/components/GeneInfoBox";
import Pagination from "@/components/Pagination";
import GeneSignificanceFetcher from "@/components/most-significant/GeneSignificanceFetcher";
import { formatPvalue } from "@/lib/dataset-format";
import {
  MOST_SIG_NUM_COLS,
  type Direction,
  type Method,
  type MethodDescription,
  type RankedRow,
  type Regulation,
} from "@/lib/meta-analysis-constants";
import styles from "@/pages/most-significant.module.css";

type RankedGenesTableProps = {
  rows: RankedRow[];
  totalRows: number;
  page: number;
  totalPages: number;
  loading: boolean;
  method: Method;
  selectedMethod: MethodDescription;
  direction: Direction;
  regulation: Regulation;
  assayFilter: string | null;
  conditionFilter: string | null;
  organismFilter: string | null;
  geneSearch: string;
  assayTypeLabels: Record<string, string>;
  expandedRows: Set<string>;
  onGeneSearchChange: (value: string) => void;
  onToggleRow: (symbol: string) => void;
  onPageChange: (page: number) => void;
};

export default function RankedGenesTable({
  rows,
  totalRows,
  page,
  totalPages,
  loading,
  method,
  selectedMethod,
  direction,
  regulation,
  assayFilter,
  conditionFilter,
  organismFilter,
  geneSearch,
  assayTypeLabels,
  expandedRows,
  onGeneSearchChange,
  onToggleRow,
  onPageChange,
}: RankedGenesTableProps) {
  return (
    <div id="ranked-genes-table" className={styles.tableCard}>
      {loading && rows.length > 0 && (
        <div className={styles.loadingPill}>
          <span className={styles.spinner} />
          Loading...
        </div>
      )}
      <DoubleScrollX>
        <table
          className={
            loading && rows.length > 0
              ? `${styles.table} ${styles.tableDimmed}`
              : styles.table
          }
        >
          <thead>
            <tr className={styles.theadRow}>
              <th className={`${styles.th} ${styles.thRight}`}>
                {selectedMethod.shortLabel} rank
              </th>
              <th className={styles.th}>
                <div className={styles.geneHeaderWrap}>
                  Gene
                  <input
                    type="text"
                    aria-label="Filter by gene symbol"
                    placeholder="Filter..."
                    value={geneSearch}
                    onChange={(e) => onGeneSearchChange(e.target.value)}
                    className={styles.geneFilterInput}
                  />
                </div>
              </th>
              <th className={styles.th}>
                {selectedMethod.shortLabel} p-value
              </th>
              <th className={`${styles.th} ${styles.thRight}`}>Tables</th>
              <th className={`${styles.th} ${styles.thRight}`}>P-values</th>
              <th className={`${styles.th} ${styles.thCenter}`}>Gene Info</th>
            </tr>
          </thead>
          <tbody key={`page-${page}-${method}`}>
            {rows.length === 0 && loading && (
              <tr>
                <td colSpan={MOST_SIG_NUM_COLS} className={styles.emptyCell}>
                  Loading...
                </td>
              </tr>
            )}
            {rows.length === 0 && !loading && (
              <tr>
                <td colSpan={MOST_SIG_NUM_COLS} className={styles.emptyCell}>
                  No genes match the current filters.
                  {geneSearch
                    ? ` No gene name contains "${geneSearch}".`
                    : " Try broadening the method, direction, regulation, or flag filters."}
                </td>
              </tr>
            )}
            {rows.map((row, idx) => {
              const isExpanded = expandedRows.has(row.human_symbol);

              return (
                <React.Fragment key={`${row.human_symbol}-${idx}`}>
                  <tr className={styles.row}>
                    {/* Rank */}
                    <td className={styles.tdRank}>{row.rank}</td>
                    {/* Gene */}
                    <td className={styles.td}>
                      <Link
                        href={`/?${direction}=${encodeURIComponent(row.human_symbol)}`}
                        className={styles.geneLink}
                      >
                        {row.human_symbol}
                      </Link>
                    </td>
                    {/* P-value */}
                    <td className={styles.td}>
                      {formatPvalue(row.method_pvalue)}
                    </td>
                    {/* Tables */}
                    <td className={`${styles.td} ${styles.tdRight}`}>
                      {row.num_tables}
                    </td>
                    {/* P-values count */}
                    <td className={`${styles.td} ${styles.tdRight}`}>
                      {row.num_pvalues}
                    </td>
                    {/* Gene Info toggle */}
                    <td className={styles.tdCenter}>
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => onToggleRow(row.human_symbol)}
                        title={
                          isExpanded ? "Hide gene info" : "Show gene info"
                        }
                        className={
                          isExpanded
                            ? `${styles.expandBtn} ${styles.expandBtnActive}`
                            : styles.expandBtn
                        }
                      >
                        {isExpanded ? "\u25B4 Hide" : "\u25BE Show"}
                      </button>
                    </td>
                  </tr>
                  {isExpanded && (
                    <tr className={styles.expandedRow}>
                      <td
                        colSpan={MOST_SIG_NUM_COLS}
                        className={styles.geneInfoCell}
                      >
                        <GeneSignificanceFetcher
                          centralGeneId={row.central_gene_id}
                          direction={direction}
                          regulation={regulation}
                          assayFilter={assayFilter}
                          conditionFilter={conditionFilter}
                          organismFilter={organismFilter}
                          assayTypeLabels={assayTypeLabels}
                        />
                        <GeneInfoBox
                          geneDescription={row.gene_description}
                          llmResult={{
                            summary: row.llm_summary,
                            pubmedLinks: row.llm_pubmed_links,
                            status: row.llm_status ?? "not_searched",
                            searchDate: row.llm_search_date,
                          }}
                        />
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </DoubleScrollX>
      {totalPages > 1 && (
        <Pagination
          page={page}
          totalPages={totalPages}
          total={totalRows}
          loading={loading}
          onPageChange={onPageChange}
          summary={`Page ${page} of ${totalPages} (${totalRows} genes)`}
          variant="bar"
        />
      )}
    </div>
  );
}
