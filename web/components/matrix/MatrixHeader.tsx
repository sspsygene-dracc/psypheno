import type { MouseEvent, RefObject } from "react";
import Link from "next/link";
import type { MatrixColumn } from "@/lib/collated-matrix-types";
import type { ColumnGroupBand, DatasetBand } from "@/lib/matrix-grouping";
import { CONTAINS_PANEL_MAX_H, GROUP_LABEL_MIN_W } from "@/lib/use-matrix-viewport";
import type { ContainsState } from "./CellPopover";
import styles from "./Matrix.module.css";

function ColumnLabel({
  column,
  datasetText,
  linkToDataset = false,
  horizontal = false,
  onShowContains,
}: {
  column: MatrixColumn;
  datasetText: string | null;
  /** Summary mode: the label *is* the dataset, so it carries the dataset link
   *  that the (suppressed) band row would otherwise provide. */
  linkToDataset?: boolean;
  /** Render across the column instead of rotated along it (wide columns). */
  horizontal?: boolean;
  /** Pooled phenotype columns: open the list of measures the column combines. */
  onShowContains?: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <div
      className={horizontal ? styles.hLabel : styles.vLabel}
      title={
        column.contains
          ? `Combines ${column.contains.length} measures: ` +
            [...new Set(column.contains.map((c) => c.column))].join(", ")
          : undefined
      }
    >
      {column.contains && onShowContains ? (
        <button
          type="button"
          data-contains-trigger=""
          onClick={onShowContains}
          className={styles.containsButton}
        >
          {column.label} ({column.contains.length})
        </button>
      ) : column.columnIsGene ? (
        <Link
          className="matrix-link"
          href={`/?target=${encodeURIComponent(column.label)}`}
          prefetch={false}
        >
          {column.label}
        </Link>
      ) : linkToDataset ? (
        <Link
          className="matrix-link"
          href={`/full-datasets?select=${encodeURIComponent(column.sourceTable)}`}
          prefetch={false}
        >
          {column.label}
        </Link>
      ) : (
        column.label
      )}
      {datasetText && (
        <>
          {" · "}
          <Link
            className="matrix-link"
            href={`/full-datasets?select=${encodeURIComponent(column.sourceTable)}`}
            prefetch={false}
          >
            {datasetText}
          </Link>
        </>
      )}
    </div>
  );
}

export interface MatrixHeaderProps {
  headerRef: RefObject<HTMLDivElement | null>;
  groupInnerRef: RefObject<HTMLDivElement | null>;
  bandInnerRef: RefObject<HTMLDivElement | null>;
  labelStripRef: RefObject<HTMLDivElement | null>;
  labelInnerRef: RefObject<HTMLDivElement | null>;
  containsTriggerRef: RefObject<HTMLElement | null>;
  columns: MatrixColumn[];
  colWindow: { start: number; end: number };
  colW: number;
  summary: boolean;
  bandsVisible: boolean;
  bandH: number;
  groupH: number;
  stripContentH: number;
  firstVisibleCol: number;
  sectionLabel: ReadonlyMap<string, string>;
  bandLayout: DatasetBand[];
  groupBands: ColumnGroupBand[] | null;
  groupStarts: ReadonlySet<number>;
  onToggleHide: (sourceTable: string) => void;
  onToggleContains: (updater: (prev: ContainsState | null) => ContainsState | null) => void;
}

export function MatrixHeader({
  headerRef,
  groupInnerRef,
  bandInnerRef,
  labelStripRef,
  labelInnerRef,
  containsTriggerRef,
  columns,
  colWindow,
  colW,
  summary,
  bandsVisible,
  bandH,
  groupH,
  stripContentH,
  firstVisibleCol,
  sectionLabel,
  bandLayout,
  groupBands,
  groupStarts,
  onToggleHide,
  onToggleContains,
}: MatrixHeaderProps) {
  const nCols = columns.length;

  return (
    <div ref={headerRef} className={styles.header}>
      {/* "Group columns by" row, stacked above the dataset bands. */}
      {groupH > 0 && groupBands && (
        <div
          data-testid="matrix-group-row"
          className={styles.bandRowWrap}
          style={{ height: groupH }}
        >
          <div
            ref={groupInnerRef}
            className={styles.bandInner}
            style={{ width: nCols * colW, height: groupH }}
          >
            {groupBands
              .filter(
                (g) => g.startCol < colWindow.end && g.startCol + g.span > colWindow.start,
              )
              .map((g, idx) => {
                const width = g.span * colW;
                // Keep the label in view while its group is scrolled past.
                const shift = Math.max(
                  0,
                  Math.min(
                    (firstVisibleCol - g.startCol) * colW,
                    width - GROUP_LABEL_MIN_W,
                  ),
                );
                return (
                  <div
                    key={g.key}
                    title={g.tooltip ? `${g.label} — ${g.tooltip}` : g.label}
                    className={styles.groupBand}
                    style={{
                      left: g.startCol * colW,
                      width,
                      height: groupH,
                      borderLeft:
                        g.startCol === 0 && idx === 0 ? "none" : "2px solid #9ca3af",
                      paddingLeft: 4 + shift,
                    }}
                  >
                    {g.label}
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {/* Dataset bands (grouped mode only) — fixed, doesn't scroll. */}
      {bandsVisible && (
        <div className={styles.bandRowWrap} style={{ height: bandH }}>
          <div
            ref={bandInnerRef}
            className={styles.bandInner}
            style={{ width: nCols * colW, height: bandH }}
          >
            {bandLayout
              .filter(
                (g) => g.startCol < colWindow.end && g.startCol + g.span > colWindow.start,
              )
              .map((g) => (
                <div
                  key={g.gkey}
                  title={g.tooltip ?? undefined}
                  className={styles.datasetBand}
                  style={{
                    left: g.startCol * colW,
                    width: g.span * colW,
                    height: bandH,
                    borderLeft:
                      g.startCol > 0 && groupStarts.has(g.startCol)
                        ? "2px solid #9ca3af"
                        : "1px solid #e5e7eb",
                  }}
                >
                  <Link
                    className={`matrix-link ${styles.datasetBandLink}`}
                    href={`/full-datasets?select=${encodeURIComponent(g.sourceTable)}`}
                    prefetch={false}
                  >
                    {g.bandLabel}
                  </Link>
                  <button
                    type="button"
                    aria-label={`Hide ${g.bandLabel}`}
                    title="Hide this dataset"
                    onClick={() => onToggleHide(g.sourceTable)}
                    className={styles.hideBandBtn}
                  >
                    <svg
                      aria-hidden="true"
                      width={13}
                      height={13}
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
                      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                      <path d="m2 2 20 20" />
                    </svg>
                  </button>
                </div>
              ))}
          </div>
        </div>
      )}

      {/* Column-label strip — fixed on-screen height, scrolls vertically on
          its own so long (folded) labels are reachable without a tall header. */}
      <div
        ref={labelStripRef}
        className={`matrix-label-strip ${styles.labelStrip}`}
      >
        <div
          ref={labelInnerRef}
          className={styles.bandInner}
          style={{ width: nCols * colW, height: stripContentH }}
        >
          {columns.slice(colWindow.start, colWindow.end).map((c, idx) => {
            const j = colWindow.start + idx;
            const modality = sectionLabel.get(c.section) ?? c.section;
            const datasetText =
              bandsVisible || summary ? null : `${modality} · ${c.sourceLabel}`;
            return (
              <div
                key={c.key}
                title={
                  summary
                    ? `${modality} — ${c.sourceMediumLabel ?? c.label} ` +
                      `(${c.nSigGroups.toLocaleString()} readouts)`
                    : (bandsVisible ? "" : `${modality} · ${c.sourceLabel} — `) +
                      (c.columnIsGene
                        ? `${c.label} (significant in ${c.nSigGroups} perturbations)`
                        : c.label)
                }
                className={styles.colLabelCell}
                style={{
                  left: j * colW,
                  width: colW,
                  height: stripContentH,
                }}
              >
                <ColumnLabel
                  column={c}
                  datasetText={datasetText}
                  linkToDataset={summary}
                  horizontal={summary}
                  onShowContains={(e) => {
                    containsTriggerRef.current = e.currentTarget;
                    const strip = labelStripRef.current?.getBoundingClientRect();
                    const x = e.currentTarget.getBoundingClientRect().left;
                    const below = strip ? strip.bottom + 4 : e.clientY + 10;
                    const place =
                      below + CONTAINS_PANEL_MAX_H <= window.innerHeight
                        ? { top: below }
                        : {
                            bottom:
                              window.innerHeight -
                              (strip ? strip.top - 4 : e.clientY - 10),
                          };
                    onToggleContains((prev) =>
                      prev?.column.key === c.key ? null : { column: c, x, ...place },
                    );
                  }}
                />
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
