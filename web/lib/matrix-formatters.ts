import type {
  CollatedMatrixResponse,
  MatrixCell,
  MatrixColumn,
  MatrixGeneRow,
} from "@/lib/collated-matrix-types";
import { cellAgreement, type LowerTriangleMode } from "@/lib/matrix-canvas";
import { scaleFor } from "@/lib/matrix-color-scales";

export const COLS_PER_DATASET_OPTIONS = [5, 25, 50, 100, 200] as const;
export const READOUT_OPTIONS = [50, 100, 200, 500] as const;

export function fmtValue(metric: string, value: number): string {
  const label = scaleFor(metric).label;
  if (metric === "neglog_p" || metric === "neglog_q") {
    const p =
      value >= 20
        ? "≤ 1e-20"
        : value <= 1
          ? "≥ 0.1"
          : `≈ ${Math.pow(10, -value).toExponential(1)}`;
    const stat = metric === "neglog_q" ? "FDR" : "p";
    return `${label} = ${value} (${stat} ${p})`;
  }
  return `${label} = ${value}`;
}

/**
 * How a summary column's `nSig` was counted — the wide phenotype axis only has
 * a nominal p where the other axes have an FDR, so the popover says which.
 */
export function sigRuleText(rule: string | undefined): string {
  return rule === "nominal_p<0.05" ? "nominal p < 0.05" : "FDR < 0.05";
}

/**
 * Popover text for a collapsed dataset column (#234). The cell's `value` is
 * log10(1 + n) — a color coordinate, not something to show a reader — so the
 * text is built from the raw counts the API ships alongside it.
 */
export function summaryValueText(column: MatrixColumn, cell: MatrixCell): string {
  let head =
    `${(cell.nSig ?? 0).toLocaleString()} of ` +
    `${(cell.nMeasured ?? 0).toLocaleString()} readouts significant ` +
    `(${sigRuleText(column.sigRule)})`;
  if (cell.nInferred) {
    head +=
      ` · ${cell.nInferred.toLocaleString()} of those measured are inferred ` +
      `(the source lists only significant results; ` +
      (cell.inferredBasis === "library"
        ? "this gene is only on its perturbation list)"
        : "a readout counts as measured where it was a hit for another perturbation in the same cell type)");
  }
  // best_value 0 = no reported readout at all (every measurement inferred).
  if (cell.best === undefined || cell.best <= 0 || column.baseMetric === undefined) {
    return head;
  }
  return `${head} · strongest: ${fmtValue(column.baseMetric, cell.best)}`;
}

/**
 * Popover text for an inferred "tested, not significant" cell. The source
 * published only significant results, so there is no value to show — only
 * why the pair is believed to have been measured.
 */
export function inferredValueText(cell: MatrixCell): string {
  return cell.inferred === "library"
    ? "Not reported — assumed tested, not significant. The source lists only " +
        "significant results; this gene is on its perturbation list but has no " +
        "reported result, so it is assumed tested in every cell type the table " +
        "covers (per-cell-type cell counts weren't published)."
    : "Not reported — inferred tested, not significant. The source lists only " +
        "significant results; this readout was a hit for another perturbation in " +
        "a cell type where this gene was also tested, so it was measured here too.";
}

/** The agreement view's reading of a cell, for the popover. */
export function agreementText(cell: MatrixCell): string {
  const a = cellAgreement(cell);
  if (!a) return "nothing to compare: fewer than two studies found it significant";
  return `significant studies ${a === "agree" ? "agree" : "disagree"} on direction`;
}

/** Popover headline for a collated (by-readout) cell. */
export function collatedValueText(
  cell: MatrixCell,
  lowerMode: LowerTriangleMode,
): string {
  const k = cell.k ?? 0;
  const n = cell.n ?? 0;
  let text = `${k} of ${n} ${n === 1 ? "study" : "studies"} significant (FDR < 0.05)`;
  if (k > 0) {
    const parts: string[] = [];
    if (cell.nUp) parts.push(`${cell.nUp} up`);
    if (cell.nDown) parts.push(`${cell.nDown} down`);
    const noDirection = k - (cell.nUp ?? 0) - (cell.nDown ?? 0);
    if (noDirection > 0) parts.push(`${noDirection} with no single direction`);
    if (parts.length) text += ` · ${parts.join(", ")}`;
  }
  if (cell.nInferred) {
    text += ` · ${cell.nInferred} measurement${cell.nInferred === 1 ? "" : "s"} inferred`;
  }
  if (lowerMode === "agreement") text += ` · ${agreementText(cell)}`;
  return text;
}

export function fmtStat(v: number | null): string {
  if (v === null) return "—";
  return v < 0.001 ? v.toExponential(1) : v.toPrecision(2);
}

export function describeCellValue(
  col: MatrixColumn,
  cell: MatrixCell | undefined,
  summary: boolean,
  lowerMode: LowerTriangleMode,
): string {
  if (!cell) return "No data";
  if (summary || col.metric === "sig_readouts") return summaryValueText(col, cell);
  if (cell.k !== undefined) return collatedValueText(cell, lowerMode);
  if (cell.inferred !== undefined) return inferredValueText(cell);
  return (
    fmtValue(col.metric, cell.value) +
    (cell.sharedWith
      ? ` · same data as ${cell.sharedWith}, not independent evidence`
      : "")
  );
}

export function formatCellAnnouncement(
  gene: MatrixGeneRow,
  col: MatrixColumn,
  summary: boolean,
  lowerMode: LowerTriangleMode,
): string {
  const geneName = gene.humanSymbol ?? `#${gene.centralGeneId}`;
  const colKind = summary
    ? " dataset"
    : col.columnIsGene
      ? " (measured)"
      : col.metric === "sig_readouts"
        ? " (condition)"
        : " (phenotype)";
  const valueText = describeCellValue(col, gene.cells[col.key], summary, lowerMode);
  return `${geneName} (perturbed) × ${col.label}${colKind}, ${col.sourceLabel}: ${valueText}`;
}

/** True when any cell is an inferred "tested, not significant" pair. */
export function hasInferredCells(data: CollatedMatrixResponse): boolean {
  return data.genes.some((g) => {
    for (const key in g.cells) if (g.cells[key].inferred !== undefined) return true;
    return false;
  });
}

/** True when any cell repeats a value from another study. */
export function hasSharedCells(data: CollatedMatrixResponse): boolean {
  return data.genes.some((g) => {
    for (const key in g.cells) if (g.cells[key].sharedWith !== undefined) return true;
    return false;
  });
}
