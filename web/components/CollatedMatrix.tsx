import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  MatrixColumn,
  MatrixGeneRow,
  MatrixSection,
} from "@/lib/collated-matrix-types";
import {
  buildColorGrid,
  cellAt,
  COL_W,
  ROW_H,
  SUMMARY_COL_W,
  type LowerTriangleMode,
  type MetricDomains,
} from "@/lib/matrix-canvas";
import {
  bandRowHeight,
  datasetBands,
  wrappedLineCount,
  type ColumnGroupBand,
  type ColumnGroupKey,
} from "@/lib/matrix-grouping";
import { formatCellAnnouncement } from "@/lib/matrix-formatters";
import {
  BAND_CHAR_PX,
  BAND_CHROME_W,
  BAND_H_MAX,
  BAND_H_MIN,
  BAND_LINE_H,
  BAND_PAD_V,
  DEFAULT_PANEL_H,
  GROUP_CHAR_PX,
  GROUP_CHROME_W,
  GROUP_H_MAX,
  GROUP_H_MIN,
  LABEL_CHAR_PX,
  LABEL_STRIP_MAX,
  LABEL_STRIP_MIN,
  LABEL_STRIP_PAD,
  LABEL_STRIP_VISIBLE,
  LABEL_W,
  SUMMARY_LABEL_CHAR_PX,
  SUMMARY_LABEL_LINE_H,
  SUMMARY_LABEL_PAD,
  useMatrixViewport,
} from "@/lib/use-matrix-viewport";
import {
  CellPopover,
  ContainsDialog,
  type ContainsState,
} from "@/components/matrix/CellPopover";
import { MatrixHeader } from "@/components/matrix/MatrixHeader";
import { MatrixRowLabels } from "@/components/matrix/MatrixRowLabels";
import styles from "@/components/matrix/Matrix.module.css";

export type { MetricDomains };

/**
 * CollatedMatrix — the perturbed-gene × modality "red table" (epic #220),
 * rendered as a compact heatmap. Rows are experimentally-perturbed genes; every
 * column is a value sub-column of an expanded dataset, colored through the
 * column's `metric` color scale.
 *
 * Rendering (#213): the cell field is drawn on a single `<canvas>` — one styled
 * `<td>` per cell doesn't scroll once there are tens of thousands. The DOM keeps
 * only the parts that need text / links / hit targets: the pinned header (dataset
 * bands + rotated column labels), the frozen gene column, and (elsewhere) the
 * legends. The matrix is a fixed-height panel — both scrollbars live inside it,
 * the header stays pinned, and the surrounding page doesn't scroll it — laid out
 * as four regions —
 *
 *     corner  │ header       (pinned top,  translateX ← body scrollLeft)
 *     ────────┼──────────
 *     labels  │ body/canvas  (the only real scroller; x & y)
 *     (pinned left, translateY ← body scrollTop)
 *
 * — where the body is the single scroll source of truth and the header + gene
 * column are slaved to its offset.
 */
function nextCellForKey(
  cur: { row: number; col: number },
  key: string,
  ctrlOrMeta: boolean,
  nRows: number,
  nCols: number,
): { row: number; col: number } | null {
  if (key === "ArrowUp") return { row: Math.max(0, cur.row - 1), col: cur.col };
  if (key === "ArrowDown") return { row: Math.min(nRows - 1, cur.row + 1), col: cur.col };
  if (key === "ArrowLeft") return { row: cur.row, col: Math.max(0, cur.col - 1) };
  if (key === "ArrowRight") return { row: cur.row, col: Math.min(nCols - 1, cur.col + 1) };
  if (key === "Home") {
    return ctrlOrMeta ? { row: 0, col: 0 } : { row: cur.row, col: 0 };
  }
  if (key === "End") {
    return ctrlOrMeta
      ? { row: nRows - 1, col: nCols - 1 }
      : { row: cur.row, col: nCols - 1 };
  }
  return null;
}

export default function CollatedMatrix({
  sections,
  columns,
  genes,
  metricDomains,
  bandsVisible,
  onToggleHide,
  summary = false,
  lowerMode = "direction",
  panelHeight = DEFAULT_PANEL_H,
  groupBands = null,
  groupBy = "modality",
}: {
  sections: MatrixSection[];
  columns: MatrixColumn[];
  genes: MatrixGeneRow[];
  metricDomains: MetricDomains;
  /** When true, columns are grouped by dataset and a band row is shown. */
  bandsVisible: boolean;
  onToggleHide: (sourceTable: string) => void;
  /** Summary view (#234): each column *is* a dataset. */
  summary?: boolean;
  /** By-readout view: what the lower-right triangle of each cell shows. */
  lowerMode?: LowerTriangleMode;
  /** Fixed panel height. Both scrollbars live inside this panel. */
  panelHeight?: number | string;
  /** By study views: the "Group columns by" band row, stacked above the dataset bands. */
  groupBands?: ColumnGroupBand[] | null;
  /** Which key `groupBands` groups by (drops the modality from dataset bands). */
  groupBy?: ColumnGroupKey;
}) {
  const nRows = genes.length;
  const nCols = columns.length;
  const colW = summary ? SUMMARY_COL_W : COL_W;

  const sectionLabel = useMemo(
    () => new Map(sections.map((s) => [s.key, s.label])),
    [sections],
  );

  // Height needed to show the longest visible column label without clipping.
  const labelStripH = useMemo(() => {
    if (summary) {
      const perLine = Math.max(
        1,
        Math.floor((colW - 8) / SUMMARY_LABEL_CHAR_PX),
      );
      let maxLines = 1;
      for (const c of columns) {
        maxLines = Math.max(maxLines, wrappedLineCount(c.label, perLine));
      }
      return maxLines * SUMMARY_LABEL_LINE_H + SUMMARY_LABEL_PAD;
    }
    let maxLen = 0;
    for (const c of columns) {
      const len = bandsVisible
        ? c.label.length
        : (sectionLabel.get(c.section) ?? c.section).length +
          3 +
          c.sourceLabel.length +
          3 +
          c.label.length;
      if (len > maxLen) maxLen = len;
    }
    return Math.min(
      LABEL_STRIP_MAX,
      Math.max(
        LABEL_STRIP_MIN,
        Math.round(maxLen * LABEL_CHAR_PX + LABEL_STRIP_PAD),
      ),
    );
  }, [columns, bandsVisible, summary, colW, sectionLabel]);

  const stripVisibleH = summary ? labelStripH : LABEL_STRIP_VISIBLE;
  const stripContentH = Math.max(labelStripH, stripVisibleH);

  // Dataset band row. Under a modality group row the modality already heads
  // the band above, so the dataset band drops it (just "Cui 2026").
  const datasetBandsWithModality = !groupBands || groupBy !== "modality";
  const bandLayout = useMemo(
    () =>
      datasetBands(columns, sectionLabel, {
        withModality: datasetBandsWithModality,
      }),
    [columns, sectionLabel, datasetBandsWithModality],
  );

  const bandH = useMemo(
    () =>
      bandRowHeight(
        bandLayout.map((b) => ({ label: b.bandLabel, span: b.span })),
        colW,
        {
          chromeW: BAND_CHROME_W,
          charPx: BAND_CHAR_PX,
          lineH: BAND_LINE_H,
          padV: BAND_PAD_V,
          minH: BAND_H_MIN,
          maxH: BAND_H_MAX,
        },
      ),
    [bandLayout, colW],
  );

  const groupH = useMemo(
    () =>
      groupBands && groupBands.length
        ? bandRowHeight(groupBands, colW, {
            chromeW: GROUP_CHROME_W,
            charPx: GROUP_CHAR_PX,
            lineH: BAND_LINE_H,
            padV: BAND_PAD_V,
            minH: GROUP_H_MIN,
            maxH: GROUP_H_MAX,
          })
        : 0,
    [groupBands, colW],
  );

  const HEADER_H = groupH + (bandsVisible ? bandH : 0) + stripVisibleH;
  const groupStarts = useMemo(
    () => new Set((groupBands ?? []).map((g) => g.startCol)),
    [groupBands],
  );

  const colorGrid = useMemo(
    () => buildColorGrid(genes, columns, metricDomains, lowerMode),
    [genes, columns, metricDomains, lowerMode],
  );

  const [canvasFocused, setCanvasFocused] = useState(false);
  const [prevColumns, setPrevColumns] = useState(columns);
  const [prevGenes, setPrevGenes] = useState(genes);
  const [selected, setSelected] = useState<{ row: number; col: number } | null>(null);
  const [focusedCell, setFocusedCell] = useState<{ row: number; col: number } | null>(
    null,
  );
  const [containsOpen, setContainsOpen] = useState<ContainsState | null>(null);
  if (prevColumns !== columns || prevGenes !== genes) {
    setPrevColumns(columns);
    setPrevGenes(genes);
    setSelected(null);
    setFocusedCell(null);
    setContainsOpen(null);
  }

  const focusPopoverOnOpenRef = useRef(false);
  const popoverCloseBtnRef = useRef<HTMLButtonElement>(null);
  const containsRef = useRef<HTMLDivElement>(null);
  const containsCloseBtnRef = useRef<HTMLButtonElement>(null);
  const containsTriggerRef = useRef<HTMLElement | null>(null);

  const {
    rootRef,
    scrollRef,
    canvasRef,
    headerRef,
    rowLabelsColRef,
    bandInnerRef,
    groupInnerRef,
    labelStripRef,
    labelInnerRef,
    rowLabelsInnerRef,
    popoverRef,
    colWindow,
    rowWindow,
    firstVisibleCol,
    scrollCellIntoView,
  } = useMatrixViewport({
    genes,
    columns,
    colW,
    headerH: HEADER_H,
    stripContentH,
    bandsVisible,
    colorGrid,
    selected,
    focusedCell,
    canvasFocused,
    focusPopoverOnOpenRef,
    popoverCloseBtnRef,
  });

  const closePopover = useCallback((restoreFocus?: boolean) => {
    const shouldReturn =
      restoreFocus ?? Boolean(popoverRef.current?.contains(document.activeElement));
    setSelected(null);
    if (shouldReturn) {
      canvasRef.current?.focus();
    }
  }, [popoverRef, canvasRef]);

  const closeContains = useCallback((restoreFocus?: boolean) => {
    const shouldReturn =
      restoreFocus ?? Boolean(containsRef.current?.contains(document.activeElement));
    setContainsOpen(null);
    if (shouldReturn) {
      containsTriggerRef.current?.focus();
    }
  }, []);

  // Focus the close button when the column-contents dialog opens.
  useEffect(() => {
    if (containsOpen) {
      containsCloseBtnRef.current?.focus();
    }
  }, [containsOpen]);

  // Dismiss the popover on Escape or an outside mousedown, and let arrow keys
  // keep gliding the open popover across cells even while focus sits inside
  // the popover (e.g. after pressing Space/Enter to open it).
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closePopover();
        return;
      }
      if (e.defaultPrevented || nRows === 0 || nCols === 0) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement
      ) {
        return;
      }
      const inPopover = Boolean(popoverRef.current?.contains(active));
      const onCanvas = active === canvasRef.current;
      const onBody = active === document.body || active === null;
      if (!inPopover && !onCanvas && !onBody) return;
      const next = nextCellForKey(
        selected,
        e.key,
        e.ctrlKey || e.metaKey,
        nRows,
        nCols,
      );
      if (!next) return;
      e.preventDefault();
      setFocusedCell(next);
      setSelected(next);
      scrollCellIntoView(next.row, next.col);
    };
    const onDown = (e: MouseEvent) => {
      const canvas = canvasRef.current;
      const pop = popoverRef.current;
      const t = e.target as Node;
      if ((canvas && canvas.contains(t)) || (pop && pop.contains(t))) return;
      setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [selected, closePopover, canvasRef, popoverRef, nRows, nCols, scrollCellIntoView]);

  // Dismiss the column-contents panel on Escape or an outside mousedown.
  useEffect(() => {
    if (!containsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeContains();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      if (containsRef.current?.contains(target)) return;
      if (target.closest?.("[data-contains-trigger]")) return;
      setContainsOpen(null);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [containsOpen, closeContains]);

  const onCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const el = scrollRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const hit = cellAt(
      e.clientX - rect.left,
      e.clientY - rect.top,
      el.scrollLeft,
      el.scrollTop,
      nRows,
      nCols,
      colW,
    );
    if (hit) setFocusedCell(hit);
    setSelected((prev) =>
      hit && prev && prev.row === hit.row && prev.col === hit.col ? null : hit,
    );
  };

  const onCanvasKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (nRows === 0 || nCols === 0) return;
    const cur = focusedCell ?? selected ?? { row: 0, col: 0 };
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      focusPopoverOnOpenRef.current = true;
      setFocusedCell(cur);
      setSelected(cur);
      return;
    }
    const next = nextCellForKey(
      cur,
      e.key,
      e.ctrlKey || e.metaKey,
      nRows,
      nCols,
    );
    if (next) {
      e.preventDefault();
      setFocusedCell(next);
      if (selected) setSelected(next);
      scrollCellIntoView(next.row, next.col);
    }
  };

  const sel =
    selected && genes[selected.row] && columns[selected.col]
      ? { gene: genes[selected.row], col: columns[selected.col] }
      : null;
  const focusedTarget =
    !sel &&
    canvasFocused &&
    focusedCell &&
    genes[focusedCell.row] &&
    columns[focusedCell.col]
      ? { gene: genes[focusedCell.row], col: columns[focusedCell.col] }
      : null;
  const liveAnnouncement = sel
    ? formatCellAnnouncement(sel.gene, sel.col, summary, lowerMode)
    : focusedTarget
      ? formatCellAnnouncement(focusedTarget.gene, focusedTarget.col, summary, lowerMode)
      : "";

  return (
    <div
      ref={rootRef}
      className={styles.panelRoot}
      style={{
        height: panelHeight,
        gridTemplateColumns: `${LABEL_W}px 1fr`,
        gridTemplateRows: `${HEADER_H}px 1fr`,
        maxWidth: summary ? LABEL_W + nCols * colW + 16 : undefined,
      }}
    >
      {/* Corner (static). */}
      <div
        title="Rows are experimentally perturbed SSPsyGene target genes — one row per perturbed gene. Click any square for its value."
        className={styles.corner}
      >
        Perturbed gene ↓
      </div>

      {/* Header (pinned top; slaved horizontally to the body scroll). */}
      <MatrixHeader
        headerRef={headerRef}
        groupInnerRef={groupInnerRef}
        bandInnerRef={bandInnerRef}
        labelStripRef={labelStripRef}
        labelInnerRef={labelInnerRef}
        containsTriggerRef={containsTriggerRef}
        columns={columns}
        colWindow={colWindow}
        colW={colW}
        summary={summary}
        bandsVisible={bandsVisible}
        bandH={bandH}
        groupH={groupH}
        stripContentH={stripContentH}
        firstVisibleCol={firstVisibleCol}
        sectionLabel={sectionLabel}
        bandLayout={bandLayout}
        groupBands={groupBands}
        groupStarts={groupStarts}
        onToggleHide={onToggleHide}
        onToggleContains={setContainsOpen}
      />

      {/* Frozen gene column (pinned left; slaved vertically to the body scroll). */}
      <MatrixRowLabels
        rowLabelsColRef={rowLabelsColRef}
        rowLabelsInnerRef={rowLabelsInnerRef}
        genes={genes}
        rowWindow={rowWindow}
      />

      {/* Body — the real scroller; the canvas draws the visible cell window. */}
      <div ref={scrollRef} className={styles.bodyScroller}>
        <div style={{ width: nCols * colW, height: nRows * ROW_H }} />
        <canvas
          ref={canvasRef}
          tabIndex={0}
          role="application"
          aria-roledescription="interactive heatmap"
          onClick={onCanvasClick}
          onKeyDown={onCanvasKeyDown}
          onFocus={() => {
            setCanvasFocused(true);
            if (focusedCell === null && nRows > 0 && nCols > 0) {
              setFocusedCell(selected ?? { row: 0, col: 0 });
            }
          }}
          onBlur={() => setCanvasFocused(false)}
          aria-label={`Cross-modality heatmap: ${nRows} perturbed genes by ${nCols} measurement columns. Click a square or use arrow keys and Enter for its value.`}
          className={styles.canvas}
        />
      </div>

      {/* Click-to-inspect value popover (positioned imperatively). */}
      <CellPopover
        popoverRef={popoverRef}
        closeBtnRef={popoverCloseBtnRef}
        selection={sel}
        summary={summary}
        lowerMode={lowerMode}
        onClose={closePopover}
      />

      {/* Screen-reader announcement of the focused or selected cell. */}
      <div aria-live="polite" className={styles.visuallyHidden}>
        {liveAnnouncement}
      </div>

      {containsOpen?.column.contains && (
        <ContainsDialog
          containsRef={containsRef}
          closeBtnRef={containsCloseBtnRef}
          containsOpen={containsOpen}
          onClose={closeContains}
        />
      )}
    </div>
  );
}
