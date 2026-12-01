import { useState } from "react";
import { formatPvalue, formatTableName } from "@/lib/dataset-format";
import { BOX } from "@/lib/palette";
import styles from "./GeneSignificanceSummary.module.css";

export type CombinedPvalues = {
  fisher: number | null;
  fisherFdr: number | null;
  cauchy: number | null;
  cauchyFdr: number | null;
  hmp: number | null;
  hmpFdr: number | null;
  numTables: number;
  numPvalues: number;
};

export type ContributingTable = {
  tableName: string;
  shortLabel: string | null;
  mediumLabel: string | null;
  longLabel: string | null;
  description: string | null;
  bestPvalue: number | null;
  bestFdr: number | null;
  rowCount: number;
  assay: string[] | null;
};

export default function GeneSignificanceSummary({
  combinedPvalues,
  contributingTables,
  assayTypeLabels = {},
}: {
  combinedPvalues: CombinedPvalues | null;
  contributingTables: ContributingTable[];
  assayTypeLabels?: Record<string, string>;
}) {
  const [expanded, setExpanded] = useState(true);

  if (!combinedPvalues) return null;

  const cp = combinedPvalues;
  const tables = [...contributingTables].sort((a, b) => {
    const pa = a.bestPvalue ?? 1;
    const pb = b.bestPvalue ?? 1;
    return pa - pb;
  });

  return (
    <div
      className={styles.summary}
      style={{ border: BOX.info.border }}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={styles.toggleButton}
        style={{ color: BOX.info.color }}
      >
        <span>
          Significance Summary — {cp.numTables} dataset
          {cp.numTables !== 1 ? "s" : ""}, {cp.numPvalues} p-value
          {cp.numPvalues !== 1 ? "s" : ""}
        </span>
        <span className={styles.toggleHint}>
          {expanded ? "▲ Hide" : "▼ Show"}
        </span>
      </button>

      {expanded && (
        <div className={styles.content}>
          {/* Per-dataset breakdown */}
          {tables.length > 0 && (
            <div>
              <div className={styles.breakdownHeading}>
                Per-dataset breakdown
              </div>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th
                      className={`${styles.th} ${styles.wrapCell} ${styles.colDataset}`}
                    >
                      Dataset
                    </th>
                    <th
                      className={`${styles.th} ${styles.wrapCell} ${styles.colAssay}`}
                    >
                      Assay
                    </th>
                    <th className={styles.th}>Best p-value</th>
                    <th className={styles.th}>Best FDR</th>
                    <th className={`${styles.th} ${styles.numCell}`}>Rows</th>
                  </tr>
                </thead>
                <tbody>
                  {tables.map((t) => (
                    <tr key={t.tableName}>
                      <td
                        className={`${styles.td} ${styles.wrapCell} ${styles.colDataset}`}
                        data-label="Dataset"
                      >
                        {formatTableName(t.tableName, t.mediumLabel)}
                      </td>
                      <td
                        className={`${styles.td} ${styles.wrapCell} ${styles.colAssay}`}
                        data-label="Assay"
                      >
                        {t.assay
                          ? t.assay
                              .map((a) => assayTypeLabels[a] || a)
                              .join(", ")
                          : "—"}
                      </td>
                      <td className={styles.td} data-label="Best p-value">
                        {formatPvalue(t.bestPvalue, 3)}
                      </td>
                      <td className={styles.td} data-label="Best FDR">
                        {formatPvalue(t.bestFdr, 3)}
                      </td>
                      <td
                        className={`${styles.td} ${styles.numCell}`}
                        data-label="Rows"
                      >
                        {t.rowCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
