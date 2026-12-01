import type { ReactNode } from "react";
import type { CollatedMatrixResponse, MatrixMode } from "@/lib/collated-matrix-types";
import type { LowerTriangleMode } from "@/lib/matrix-canvas";
import { COLS_PER_DATASET_OPTIONS, READOUT_OPTIONS } from "@/lib/matrix-formatters";
import { COLUMN_GROUP_OPTIONS, type ColumnGroupKey } from "@/lib/matrix-grouping";
import { TOGGLE_ON } from "@/lib/palette";
import styles from "./Matrix.module.css";

function ToggleButton({
  active,
  onClick,
  disabled,
  children,
}: {
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      disabled={disabled}
      style={{
        padding: "4px 10px",
        background: active ? TOGGLE_ON.background : "#ffffff",
        border: `1px solid ${active ? TOGGLE_ON.background : "#d1d5db"}`,
        color: active ? TOGGLE_ON.color : disabled ? "#9ca3af" : "#1f2937",
        borderRadius: 6,
        cursor: disabled ? "default" : "pointer",
        fontSize: 13,
        fontWeight: active ? 700 : 500,
      }}
    >
      {children}
    </button>
  );
}

export interface MatrixToolbarProps {
  mode: MatrixMode;
  colsPerDataset: number;
  readouts: number;
  lowerMode: LowerTriangleMode;
  clusterRows: boolean;
  clusterCols: boolean;
  groupBy: ColumnGroupKey;
  hiddenCount: number;
  loading: boolean;
  data: CollatedMatrixResponse | null;
  onSelectStudyMode: () => void;
  onSelectCollatedMode: () => void;
  onToggleClusterRows: () => void;
  onToggleClusterCols: () => void;
  onUnhideAll: () => void;
  onChangeGroupBy: (key: ColumnGroupKey) => void;
  onChangeReadouts: (n: number) => void;
  onChangeLowerMode: (mode: LowerTriangleMode) => void;
  onSelectSummaryMode: () => void;
  onSelectColsPerDataset: (n: number) => void;
}

export function MatrixToolbar({
  mode,
  colsPerDataset,
  readouts,
  lowerMode,
  clusterRows,
  clusterCols,
  groupBy,
  hiddenCount,
  loading,
  data,
  onSelectStudyMode,
  onSelectCollatedMode,
  onToggleClusterRows,
  onToggleClusterCols,
  onUnhideAll,
  onChangeGroupBy,
  onChangeReadouts,
  onChangeLowerMode,
  onSelectSummaryMode,
  onSelectColsPerDataset,
}: MatrixToolbarProps) {
  return (
    <>
      <div className={styles.toolbarRow}>
        <span className={styles.toolbarLabel}>View:</span>
        <ToggleButton
          active={mode !== "collated"}
          disabled={loading}
          onClick={onSelectStudyMode}
        >
          By study
        </ToggleButton>
        <ToggleButton
          active={mode === "collated"}
          /* Overview DBs built before the collated tables existed. */
          disabled={loading || (data != null && !data.meta.collatedAvailable)}
          onClick={onSelectCollatedMode}
        >
          By readout, across studies
        </ToggleButton>
      </div>

      <div className={styles.toolbarRow}>
        <span className={styles.toolbarLabel}>Cluster:</span>
        <ToggleButton
          active={clusterRows}
          disabled={loading}
          onClick={onToggleClusterRows}
        >
          Rows
        </ToggleButton>
        <ToggleButton
          active={clusterCols}
          disabled={loading}
          onClick={onToggleClusterCols}
        >
          Columns
        </ToggleButton>
        <ToggleButton
          active={false}
          disabled={hiddenCount === 0}
          onClick={onUnhideAll}
        >
          Unhide all datasets
        </ToggleButton>
      </div>

      {mode !== "collated" && (
        <div
          role="group"
          aria-label="Group columns by"
          className={styles.toolbarRow}
        >
          <span className={styles.toolbarLabel}>Group columns by:</span>
          {COLUMN_GROUP_OPTIONS.map((o) => (
            <ToggleButton
              key={o.key}
              active={!clusterCols && groupBy === o.key}
              disabled={loading || clusterCols}
              onClick={() => onChangeGroupBy(o.key)}
            >
              {o.label}
            </ToggleButton>
          ))}
          {clusterCols && (
            <span style={{ fontSize: 12, color: "#6b7280" }}>
              off while columns are clustered
            </span>
          )}
        </div>
      )}

      <div className={styles.toolbarRow}>
        {mode === "collated" ? (
          <>
            <span className={styles.toolbarLabel}>Readout columns:</span>
            {READOUT_OPTIONS.map((k) => (
              <ToggleButton
                key={k}
                active={k === readouts}
                disabled={loading}
                onClick={() => onChangeReadouts(k)}
              >
                {k}
              </ToggleButton>
            ))}
            <span className={styles.toolbarLabel} style={{ marginLeft: 12 }}>
              Lower triangle:
            </span>
            <ToggleButton
              active={lowerMode === "direction"}
              disabled={loading}
              onClick={() => onChangeLowerMode("direction")}
            >
              Direction
            </ToggleButton>
            <ToggleButton
              active={lowerMode === "agreement"}
              disabled={loading}
              onClick={() => onChangeLowerMode("agreement")}
            >
              Agreement
            </ToggleButton>
          </>
        ) : (
          <>
            <span className={styles.toolbarLabel}>Columns per dataset:</span>
            <ToggleButton
              active={mode === "summary"}
              /* An overview DB built before #234 has no summary tables; the
                 control is disabled rather than serving an empty matrix. */
              disabled={loading || (data != null && !data.meta.summaryAvailable)}
              onClick={onSelectSummaryMode}
            >
              Summary
            </ToggleButton>
            {COLS_PER_DATASET_OPTIONS.map((k) => (
              <ToggleButton
                key={k}
                active={mode === "expanded" && k === colsPerDataset}
                disabled={loading}
                onClick={() => onSelectColsPerDataset(k)}
              >
                {k}
              </ToggleButton>
            ))}
          </>
        )}
      </div>
    </>
  );
}
