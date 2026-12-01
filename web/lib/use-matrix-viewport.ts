import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  drawCells,
  ROW_H,
  type ColorGrid,
} from "@/lib/matrix-canvas";
import type { MatrixColumn, MatrixGeneRow } from "@/lib/collated-matrix-types";

export const LABEL_W = 120; // frozen gene-label column width, px
// Header band row. The height has to follow the *narrowest* band: a band spans
// `span * colW`, so at 5 columns per dataset it is only ~85px wide and a heading
// like "RNA expression · Gordon 2026" needs three lines where a wide band needs
// one. Fixed at 34px it simply clipped. BAND_H_MIN keeps wide bands looking as
// they always did; BAND_H_MAX stops a pathological label from eating the panel
// (past it the heading clips again, but the hover tooltip still has it all).
export const BAND_H_MIN = 34;
export const BAND_H_MAX = 78;
export const BAND_LINE_H = 13; // 11px text at line-height 1.15, rounded up
export const BAND_CHAR_PX = 5.6; // ~advance of one 11px semibold char
export const BAND_PAD_V = 9; // 3px top padding + breathing room under the last line
// Horizontal chrome inside a band: 4px padding each side, the 2px flex gap, and
// the ~15px hide button — none of it available to the heading text.
export const BAND_CHROME_W = 25;
// The "Group columns by" row above the dataset bands. Groups usually span
// several datasets, so one line is the common case; it wraps (up to the max)
// only for a narrow group such as a single compact study.
export const GROUP_H_MIN = 22;
export const GROUP_H_MAX = 50;
export const GROUP_CHROME_W = 10; // 4px padding each side + the 2px group divider
export const GROUP_CHAR_PX = 6.2; // ~advance of one 11.5px bold char
export const GROUP_LABEL_MIN_W = 90; // how much of a scrolled-past group's label stays visible
// The column-label strip shows this fixed height; when the longest label needs
// more (folded "modality · author · gene" labels in clustered mode run long),
// the strip scrolls vertically on its own instead of making the header taller.
export const LABEL_STRIP_VISIBLE = 150;
export const LABEL_STRIP_MIN = 120;
export const LABEL_STRIP_MAX = 340;
export const LABEL_CHAR_PX = 7; // ~advance of one 12px bold char along the rotated label
export const LABEL_STRIP_PAD = 20; // padding above/below the rotated text
// Summary labels are dataset names over wide columns, so they read horizontally
// and wrap instead of rotating — a 50-char rotated label would need a 340px
// header strip, where four wrapped lines need ~62px.
export const SUMMARY_LABEL_CHAR_PX = 6; // ~advance of one 11px char
export const SUMMARY_LABEL_LINE_H = 13;
export const SUMMARY_LABEL_PAD = 12;
export const COL_OVERSCAN = 12; // extra columns rendered each side of the header window
export const ROW_OVERSCAN = 24; // extra gene labels rendered each side of the row window
export const DEFAULT_PANEL_H = "76vh"; // fixed panel height: both scrollbars live inside it
export const CONTAINS_PANEL_MAX_H = 280;

const WHEEL_LINE_PX = 16; // px per `deltaMode: DOM_DELTA_LINE` unit (Firefox)

/** Can `el` still move along `axis` in the direction of `delta`? */
export function canScroll(el: HTMLElement, axis: "x" | "y", delta: number): boolean {
  const pos = axis === "x" ? el.scrollLeft : el.scrollTop;
  const max =
    axis === "x" ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
  return delta < 0 ? pos > 0.5 : pos < max - 0.5;
}

export interface UseMatrixViewportParams {
  genes: MatrixGeneRow[];
  columns: MatrixColumn[];
  colW: number;
  headerH: number;
  stripContentH: number;
  bandsVisible: boolean;
  colorGrid: ColorGrid;
  selected: { row: number; col: number } | null;
  focusedCell: { row: number; col: number } | null;
  canvasFocused: boolean;
  focusPopoverOnOpenRef: RefObject<boolean>;
  popoverCloseBtnRef: RefObject<HTMLButtonElement | null>;
}

export function useMatrixViewport({
  genes,
  columns,
  colW,
  headerH,
  stripContentH,
  bandsVisible,
  colorGrid,
  selected,
  focusedCell,
  canvasFocused,
  focusPopoverOnOpenRef,
  popoverCloseBtnRef,
}: UseMatrixViewportParams) {
  const nRows = genes.length;
  const nCols = columns.length;

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const rowLabelsColRef = useRef<HTMLDivElement>(null);
  const bandInnerRef = useRef<HTMLDivElement>(null);
  const groupInnerRef = useRef<HTMLDivElement>(null);
  const labelStripRef = useRef<HTMLDivElement>(null);
  const labelInnerRef = useRef<HTMLDivElement>(null);
  const rowLabelsInnerRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const dprRef = useRef(1);

  // Viewport client size of the body scroller (drives canvas backing store).
  const [size, setSize] = useState({ w: 0, h: 0 });
  // Visible spans of columns / rows for windowing the DOM header + gene column.
  const [colWindow, setColWindow] = useState({ start: 0, end: 0 });
  const [rowWindow, setRowWindow] = useState({ start: 0, end: 0 });
  // Leftmost visible column: a wide group band scrolled partly out of view
  // shifts its label right so the group stays named.
  const [firstVisibleCol, setFirstVisibleCol] = useState(0);

  // --- draw + popover positioning kept in refs so listeners never go stale. ---
  const drawRef = useRef<() => void>(() => {});
  const positionRef = useRef<(sl: number, st: number, vw: number, vh: number) => void>(
    () => {},
  );

  useEffect(() => {
    drawRef.current = () => {
      const el = scrollRef.current;
      const canvas = canvasRef.current;
      if (!el || !canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      drawCells(ctx, {
        grid: colorGrid,
        scrollLeft: el.scrollLeft,
        scrollTop: el.scrollTop,
        viewW: el.clientWidth,
        viewH: el.clientHeight,
        dpr: dprRef.current,
        selected,
        focused: canvasFocused ? focusedCell : null,
        colW,
      });
    };

    positionRef.current = (sl, st, vw, vh) => {
      const pop = popoverRef.current;
      if (!pop) return;
      if (!selected || !genes[selected.row] || !columns[selected.col]) {
        pop.style.display = "none";
        return;
      }
      const cellX = selected.col * colW - sl;
      const cellY = selected.row * ROW_H - st;
      if (cellX < -colW || cellX > vw || cellY < -ROW_H || cellY > vh) {
        pop.style.display = "none";
        return;
      }
      pop.style.display = "block";
      const rootW = rootRef.current?.clientWidth ?? vw + LABEL_W;
      const rootH = rootRef.current?.clientHeight ?? headerH + vh;
      const popW = pop.offsetWidth || 220;
      const popH = pop.offsetHeight || 160;
      let left = LABEL_W + cellX + colW + 6;
      if (left + popW > rootW - 4) left = LABEL_W + cellX - popW - 6;
      if (left < 4) left = 4;
      let top = headerH + cellY + ROW_H;
      if (top + popH > rootH - 4) {
        top = Math.max(4, headerH + cellY - popH);
      }
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    };
  });

  // Body scroll: imperatively slave the header/gene-column/canvas to the offset
  // (rAF-coalesced), redraw, reposition the popover, and update the DOM windows
  // only when the visible span actually shifts.
  const prevColWRef = useRef<number | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf = 0;
    const frame = () => {
      raf = 0;
      const sl = el.scrollLeft;
      const st = el.scrollTop;
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (bandInnerRef.current)
        bandInnerRef.current.style.transform = `translateX(${-sl}px)`;
      if (groupInnerRef.current)
        groupInnerRef.current.style.transform = `translateX(${-sl}px)`;
      if (labelInnerRef.current)
        labelInnerRef.current.style.transform = `translateX(${-sl}px)`;
      if (rowLabelsInnerRef.current)
        rowLabelsInnerRef.current.style.transform = `translateY(${-st}px)`;
      if (canvasRef.current)
        canvasRef.current.style.transform = `translate(${sl}px, ${st}px)`;
      drawRef.current();
      positionRef.current(sl, st, vw, vh);
      const cStart = Math.max(0, Math.floor(sl / colW) - COL_OVERSCAN);
      const cEnd = Math.min(nCols, Math.ceil((sl + vw) / colW) + COL_OVERSCAN);
      const rStart = Math.max(0, Math.floor(st / ROW_H) - ROW_OVERSCAN);
      const rEnd = Math.min(nRows, Math.ceil((st + vh) / ROW_H) + ROW_OVERSCAN);
      setColWindow((p) => (p.start === cStart && p.end === cEnd ? p : { start: cStart, end: cEnd }));
      setRowWindow((p) => (p.start === rStart && p.end === rEnd ? p : { start: rStart, end: rEnd }));
      // First *fully* visible column, so a shifted group label never starts
      // under the panel's left edge.
      setFirstVisibleCol(Math.ceil(sl / colW));
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    // The column set changed (mode, columns per dataset, hidden datasets…):
    // bring the offsets back inside the new content before syncing.
    const modeChanged = prevColWRef.current !== null && prevColWRef.current !== colW;
    prevColWRef.current = colW;
    const maxLeft = Math.max(0, nCols * colW - el.clientWidth);
    const maxTop = Math.max(0, nRows * ROW_H - el.clientHeight);
    const left = modeChanged ? 0 : Math.min(el.scrollLeft, maxLeft);
    const top = Math.min(el.scrollTop, maxTop);
    if (left !== el.scrollLeft || top !== el.scrollTop) {
      if (canvasRef.current)
        canvasRef.current.style.transform = `translate(${left}px, ${top}px)`;
      el.scrollLeft = left;
      el.scrollTop = top;
    }
    frame(); // initial sync
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener("scroll", onScroll);
    };
  }, [nRows, nCols, colW]);

  // Wheel over the panel's non-scrolling regions: forward it to the body (the
  // only real scroller) instead of letting it chain to the page.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      const body = scrollRef.current;
      if (!body) return;
      const t = e.target as Node;
      if (body.contains(t)) return; // the body scrolls natively; don't double it

      let dx = e.deltaX;
      let dy = e.deltaY;
      if (e.deltaMode === 1) {
        dx *= WHEEL_LINE_PX;
        dy *= WHEEL_LINE_PX;
      } else if (e.deltaMode === 2) {
        dx *= body.clientWidth;
        dy *= body.clientHeight;
      }
      if (e.shiftKey && dx === 0) {
        dx = dy;
        dy = 0;
      }

      let consumed = false;
      const strip = labelStripRef.current;
      if (headerRef.current?.contains(t)) {
        if (dx && canScroll(body, "x", dx)) {
          body.scrollLeft += dx;
          consumed = true;
        }
        if (dy && strip && canScroll(strip, "y", dy)) {
          strip.scrollTop += dy;
          consumed = true;
        }
      } else if (rowLabelsColRef.current?.contains(t)) {
        if (dy && canScroll(body, "y", dy)) {
          body.scrollTop += dy;
          consumed = true;
        }
      } else {
        if (dx && canScroll(body, "x", dx)) {
          body.scrollLeft += dx;
          consumed = true;
        }
        if (dy && canScroll(body, "y", dy)) {
          body.scrollTop += dy;
          consumed = true;
        }
      }
      if (consumed) e.preventDefault();
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => root.removeEventListener("wheel", onWheel);
  }, []);

  // Track the body's client size (canvas backing store) via ResizeObserver.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () =>
      setSize((p) =>
        p.w === el.clientWidth && p.h === el.clientHeight
          ? p
          : { w: el.clientWidth, h: el.clientHeight },
      );
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, []);

  // Size the canvas backing store (DPR-scaled) and redraw when size/grid change.
  useEffect(() => {
    const el = scrollRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas) return;
    const dpr = window.devicePixelRatio || 1;
    dprRef.current = dpr;
    const vw = el.clientWidth;
    const vh = el.clientHeight;
    canvas.style.width = `${vw}px`;
    canvas.style.height = `${vh}px`;
    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);
    drawRef.current();
  }, [size, colorGrid, headerH]);

  // Redraw + reposition the popover when the selection changes.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    drawRef.current();
    positionRef.current(el.scrollLeft, el.scrollTop, el.clientWidth, el.clientHeight);
    if (selected && focusPopoverOnOpenRef.current) {
      focusPopoverOnOpenRef.current = false;
      popoverCloseBtnRef.current?.focus();
    }
  }, [selected, focusPopoverOnOpenRef, popoverCloseBtnRef]);

  // Reposition the popover if async content inside it changes its height.
  useEffect(() => {
    if (!selected) return;
    const pop = popoverRef.current;
    const el = scrollRef.current;
    if (!pop || !el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      positionRef.current(el.scrollLeft, el.scrollTop, el.clientWidth, el.clientHeight);
    });
    ro.observe(pop);
    return () => ro.disconnect();
  }, [selected]);

  // Redraw focus outline when keyboard focus moves.
  useEffect(() => {
    drawRef.current();
  }, [canvasFocused, focusedCell]);

  // Default the label strip scrolled to its bottom, so each label's tail (the
  // gene/phenotype name) sits next to the cells and the longer dataset prefix is
  // what scrolls into view above.
  useEffect(() => {
    const strip = labelStripRef.current;
    if (strip) strip.scrollTop = strip.scrollHeight;
  }, [stripContentH, bandsVisible, nCols]);

  const scrollCellIntoView = useCallback(
    (row: number, col: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const x0 = col * colW;
      const x1 = x0 + colW;
      const y0 = row * ROW_H;
      const y1 = y0 + ROW_H;
      if (x0 < el.scrollLeft) el.scrollLeft = x0;
      else if (x1 > el.scrollLeft + el.clientWidth) el.scrollLeft = x1 - el.clientWidth;
      if (y0 < el.scrollTop) el.scrollTop = y0;
      else if (y1 > el.scrollTop + el.clientHeight) el.scrollTop = y1 - el.clientHeight;
    },
    [colW],
  );

  return {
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
  };
}
