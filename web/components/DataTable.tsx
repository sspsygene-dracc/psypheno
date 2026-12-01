import { useState, useMemo, useEffect, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/router";
import InfoTooltip from "@/components/InfoTooltip";
import SignificanceLegend from "@/components/SignificanceLegend";
import { formatCellValue } from "@/lib/format-number";
import { LINK, SIGNIFICANT_ROW, TEXT } from "@/lib/palette";

function normalizeColName(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, "_");
}

function formatColumnHeader(col: string): string {
  return col
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export type SortMode = "none" | "asc" | "desc" | "asc_abs" | "desc_abs";

export const SIGNIFICANCE_THRESHOLD = 0.05;

function parseSignificanceColumns(spec?: string | null): string[] {
  if (!spec) return [];
  return spec.split(",").map((s) => s.trim()).filter(Boolean);
}

function isRowSignificant(
  row: Record<string, unknown>,
  cols: string[],
): boolean {
  for (const col of cols) {
    const v = row[col];
    if (v == null) continue;
    const n = typeof v === "number" ? v : Number(v);
    if (Number.isFinite(n) && n < SIGNIFICANCE_THRESHOLD) return true;
  }
  return false;
}

function sortIndicator(mode: SortMode): string {
  switch (mode) {
    case "asc": return " \u25B2";
    case "desc": return " \u25BC";
    case "asc_abs": return " |\u25B2|";
    case "desc_abs": return " |\u25BC|";
    default: return " \u21C5";
  }
}

export function computeNextSortMode(
  clickedCol: string,
  currentCol: string | null,
  currentMode: SortMode,
  scalarSet: Set<string>,
): SortMode {
  if (clickedCol !== currentCol) return "asc";
  const isScalar = scalarSet.has(clickedCol);
  const cycle: SortMode[] = isScalar
    ? ["asc", "desc", "asc_abs", "desc_abs", "none"]
    : ["asc", "desc", "none"];
  const idx = cycle.indexOf(currentMode);
  return cycle[(idx + 1) % cycle.length];
}

export default function DataTable({
  columns,
  rows,
  maxRows,
  totalRows,
  showSummary = true,
  scalarColumns,
  fieldLabels,
  columnLabels,
  geneColumns,
  perturbedGeneColumns,
  pvalueColumn,
  fdrColumn,
  highlightSignificantRows = true,
  sortColumn: controlledSortColumn,
  sortMode: controlledSortMode,
  onSort,
  columnFilters,
  onColumnFilterChange,
  currentPerturbedSymbol = null,
  currentTargetSymbol = null,
}: {
  columns: string[];
  rows: Record<string, unknown>[];
  maxRows?: number;
  totalRows?: number;
  showSummary?: boolean;
  scalarColumns?: string[];
  fieldLabels?: Record<string, string> | null;
  // Per-column display header overrides (#210). Falls back to
  // formatColumnHeader(col) when a column isn't present. Distinct from
  // fieldLabels, which drives the "?" tooltip.
  columnLabels?: Record<string, string> | null;
  geneColumns?: string[];
  // Subset of geneColumns whose role is "perturbed" (gRNA target) rather
  // than the measured "target" gene. Cells in these columns link with
  // /?perturbed=…; everything else in geneColumns falls back to /?target=…
  perturbedGeneColumns?: string[];
  pvalueColumn?: string | null;
  fdrColumn?: string | null;
  // Skip the per-row green tint when every row is significant by construction
  // (significant-rows view) — the highlight only conveys signal in mixed sets.
  highlightSignificantRows?: boolean;
  sortColumn?: string | null;
  sortMode?: SortMode;
  onSort?: (column: string, mode: SortMode) => void;
  columnFilters?: Record<string, string>;
  onColumnFilterChange?: (column: string, value: string) => void;
  // When set, a click on a gene cell in the OTHER direction will check
  // /api/gene-pair-exists and, if the pair has any data, navigate to the
  // combined `/?perturbed=…&target=…` URL instead of the single-gene URL.
  // Only the home page passes these.
  currentPerturbedSymbol?: string | null;
  currentTargetSymbol?: string | null;
}) {
  const router = useRouter();
  const pairNavAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      pairNavAbortRef.current?.abort();
      pairNavAbortRef.current = null;
    };
  }, []);
  // (download buttons are rendered by callers — see full-datasets.tsx and
  // GeneResults.tsx — this component only owns the table itself.)
  const isControlled = onSort !== undefined;

  // Display header for a column: a config-driven override (#210) if present,
  // else the naive snake_case -> Title Case fallback.
  const headerText = (col: string) =>
    columnLabels?.[col] ?? formatColumnHeader(col);

  const [internalSortColumn, setInternalSortColumn] = useState<string | null>(null);
  const [internalSortMode, setInternalSortMode] = useState<SortMode>("none");

  const effectiveSortColumn = isControlled ? (controlledSortColumn ?? null) : internalSortColumn;
  const effectiveSortMode = isControlled ? (controlledSortMode ?? "none") : internalSortMode;

  const scalarSet = useMemo(() => {
    return new Set(scalarColumns ?? []);
  }, [scalarColumns]);

  // Reset sort when data changes (uncontrolled mode only)
  useEffect(() => {
    if (!isControlled) {
      setInternalSortColumn(null);
      setInternalSortMode("none");
    }
  }, [columns, rows, isControlled]);

  const handleHeaderClick = (col: string) => {
    const nextMode = computeNextSortMode(col, effectiveSortColumn, effectiveSortMode, scalarSet);
    if (isControlled) {
      onSort!(col, nextMode);
    } else {
      setInternalSortColumn(nextMode === "none" ? null : col);
      setInternalSortMode(nextMode);
    }
  };

  const sortedRows = useMemo(() => {
    if (isControlled || !effectiveSortColumn || effectiveSortMode === "none") return rows;

    const isAbsSort = effectiveSortMode === "asc_abs" || effectiveSortMode === "desc_abs";
    const isAsc = effectiveSortMode === "asc" || effectiveSortMode === "asc_abs";
    const isScalar = scalarSet.has(effectiveSortColumn);
    const col = effectiveSortColumn;

    return [...rows].sort((a, b) => {
      const va = a[col];
      const vb = b[col];

      // Nulls always sort to end
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;

      let cmp: number;
      if (isScalar) {
        let na = Number(va);
        let nb = Number(vb);
        if (isNaN(na) && isNaN(nb)) return 0;
        if (isNaN(na)) return 1;
        if (isNaN(nb)) return -1;
        if (isAbsSort) {
          na = Math.abs(na);
          nb = Math.abs(nb);
        }
        cmp = na - nb;
      } else {
        cmp = String(va).localeCompare(String(vb));
      }

      return isAsc ? cmp : -cmp;
    });
  }, [rows, effectiveSortColumn, effectiveSortMode, scalarSet, isControlled]);

  const rowsToDisplay = maxRows ? sortedRows.slice(0, maxRows) : sortedRows;

  // Prefer FDR (already multiple-testing corrected) over raw p-value.
  const sigSourceColumn = fdrColumn ?? pvalueColumn ?? null;
  const sigCols = useMemo(
    () => parseSignificanceColumns(sigSourceColumn),
    [sigSourceColumn],
  );
  const sigTitle = sigSourceColumn
    ? `Significant: ${sigSourceColumn} < ${SIGNIFICANCE_THRESHOLD}`
    : undefined;

  // Explain the green tint right above the table it applies to — a legend
  // parked at the top of a long results page is too far from the color to
  // read as an explanation. Only shown when a visible row is actually
  // highlighted, so tables with no hits stay uncluttered.
  const showSignificanceLegend =
    highlightSignificantRows &&
    sigCols.length > 0 &&
    rowsToDisplay.some((row) => isRowSignificant(row, sigCols));

  // Columns render in the order given. The loader decides that order once
  // (gene columns first, then file order, or the table's `columnOrder` —
  // order_display_columns in table_to_process_config.py, #240), so every view
  // and every download agrees on it.
  const effectiveColumns = columns;

  const isActive = (col: string) =>
    col === effectiveSortColumn && effectiveSortMode !== "none";

  const showFilterRow = onColumnFilterChange !== undefined;
  const filterPlaceholder = (col: string) =>
    scalarSet.has(col) ? "e.g. >0.5" : "Filter...";

  return (
    <div>
      {showSignificanceLegend && <SignificanceLegend />}
      <div style={{ overflowX: "auto" }}>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: 14,
          }}
        >
          <thead>
            <tr style={{ background: "#f9fafb" }}>
              {effectiveColumns.map((col) => {
                const active = isActive(col);
                const ariaSort: "ascending" | "descending" | "none" = !active
                  ? "none"
                  : effectiveSortMode === "asc" || effectiveSortMode === "asc_abs"
                    ? "ascending"
                    : effectiveSortMode === "desc" || effectiveSortMode === "desc_abs"
                      ? "descending"
                      : "none";
                return (
                  <th
                    key={col}
                    scope="col"
                    aria-sort={ariaSort}
                    style={{
                      padding: "12px 16px",
                      textAlign: "left",
                      color: active ? TEXT.body : TEXT.muted,
                      fontWeight: 600,
                      borderTop: "1px solid #e5e7eb",
                      whiteSpace: "nowrap",
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => handleHeaderClick(col)}
                        style={{
                          background: "none",
                          border: "none",
                          padding: 0,
                          margin: 0,
                          font: "inherit",
                          color: "inherit",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          textAlign: "left",
                          userSelect: "none",
                        }}
                      >
                        {headerText(col)}
                        <span
                          aria-hidden="true"
                          style={{
                            fontSize: active ? 12 : 18,
                            marginLeft: 4,
                            color: active ? TEXT.body : TEXT.muted,
                          }}
                        >
                          {sortIndicator(active ? effectiveSortMode : "none")}
                        </span>
                      </button>
                      {fieldLabels?.[col] && (
                        <InfoTooltip
                          text={fieldLabels[col]}
                          size={13}
                          label={`Column info: ${headerText(col)}`}
                        />
                      )}
                    </span>
                  </th>
                );
              })}
            </tr>
            {showFilterRow && (
              <tr style={{ background: "#ffffff" }}>
                {effectiveColumns.map((col) => (
                  <th
                    key={col}
                    style={{
                      padding: "6px 16px 8px",
                      borderTop: "1px solid #f3f4f6",
                      fontWeight: 400,
                    }}
                  >
                    <input
                      type="text"
                      value={columnFilters?.[col] ?? ""}
                      onChange={(e) =>
                        onColumnFilterChange!(col, e.target.value)
                      }
                      placeholder={filterPlaceholder(col)}
                      aria-label={`Filter ${headerText(col)}`}
                      style={{
                        width: "100%",
                        minWidth: 80,
                        padding: "4px 8px",
                        border: "1px solid #d1d5db",
                        borderRadius: 6,
                        fontSize: 13,
                        color: "#1f2937",
                        background: "#ffffff",
                        boxSizing: "border-box",
                      }}
                    />
                  </th>
                ))}
              </tr>
            )}
          </thead>
          <tbody>
            {rowsToDisplay.map((row, idx) => {
              const significant =
                highlightSignificantRows &&
                sigCols.length > 0 &&
                isRowSignificant(row, sigCols);
              return (
              <tr
                key={idx}
                style={{
                  borderTop: "1px solid #e5e7eb",
                  background: significant ? SIGNIFICANT_ROW.background : undefined,
                }}
                title={significant ? sigTitle : undefined}
              >
                {effectiveColumns.map((col, colIdx) => {
                  const val = row[col];
                  const colNorm = normalizeColName(col);
                  const isGeneCol = geneColumns?.some(
                    (g) => normalizeColName(g) === colNorm,
                  );
                  const isPerturbedGeneCol = perturbedGeneColumns?.some(
                    (g) => normalizeColName(g) === colNorm,
                  );
                  const text = formatCellValue(val);
                  const linkParam = isPerturbedGeneCol ? "perturbed" : "target";
                  const singleHref = `/?${linkParam}=${encodeURIComponent(text)}`;
                  // Other-direction symbol if the home page has one selected.
                  const otherSymbol = isPerturbedGeneCol
                    ? currentTargetSymbol
                    : currentPerturbedSymbol;
                  const sameSideSymbol = isPerturbedGeneCol
                    ? currentPerturbedSymbol
                    : currentTargetSymbol;
                  // Skip the existence check when there's no other-direction
                  // gene to preserve, when the click would just re-navigate
                  // to the same single-gene URL, or when the click matches
                  // the gene already selected in the other direction.
                  const shouldCheckPair =
                    !!otherSymbol &&
                    text !== sameSideSymbol &&
                    text !== otherSymbol;
                  const handleClick = shouldCheckPair
                    ? async (e: React.MouseEvent<HTMLAnchorElement>) => {
                        // Let the user open in a new tab via cmd/ctrl-click —
                        // those modifiers should bypass our async handling.
                        if (
                          e.metaKey ||
                          e.ctrlKey ||
                          e.shiftKey ||
                          e.altKey ||
                          e.button !== 0
                        ) {
                          return;
                        }
                        e.preventDefault();
                        const perturbedSymbol = isPerturbedGeneCol
                          ? text
                          : otherSymbol;
                        const targetSymbol = isPerturbedGeneCol
                          ? otherSymbol
                          : text;
                        const combinedHref =
                          `/?perturbed=${encodeURIComponent(perturbedSymbol!)}` +
                          `&target=${encodeURIComponent(targetSymbol!)}`;
                        let exists = false;
                        pairNavAbortRef.current?.abort();
                        const ctrl = new AbortController();
                        pairNavAbortRef.current = ctrl;
                        let timer: ReturnType<typeof setTimeout> | undefined;
                        try {
                          timer = setTimeout(() => ctrl.abort(), 1500);
                          const params = new URLSearchParams();
                          if (perturbedSymbol) {
                            params.set("perturbedSymbol", perturbedSymbol);
                          }
                          if (targetSymbol) {
                            params.set("targetSymbol", targetSymbol);
                          }
                          const res = await fetch(
                            `/api/gene-pair-exists?${params}`,
                            { signal: ctrl.signal },
                          );
                          if (res.ok) {
                            const data = (await res.json()) as {
                              exists?: boolean;
                            };
                            exists = !!data.exists;
                          }
                        } catch {
                          exists = false;
                        } finally {
                          if (timer !== undefined) clearTimeout(timer);
                        }
                        if (pairNavAbortRef.current !== ctrl) return;
                        router.push(exists ? combinedHref : singleHref);
                      }
                    : undefined;
                  return (
                    <td
                      key={col}
                      style={{
                        padding: "12px 16px",
                        color: "#1f2937",
                        // Accent bar on significant rows, so the tint isn't the
                        // only marker. An inset shadow takes no layout space.
                        boxShadow:
                          significant && colIdx === 0
                            ? `inset 3px 0 0 ${SIGNIFICANT_ROW.accent}`
                            : undefined,
                      }}
                    >
                      {isGeneCol && text ? (
                        <Link
                          href={singleHref}
                          prefetch={false}
                          onClick={handleClick}
                          style={{
                            color: LINK.color,
                            textDecoration: "none",
                            fontWeight: 500,
                          }}
                        >
                          {text}
                        </Link>
                      ) : (
                        text
                      )}
                    </td>
                  );
                })}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {showSummary && (
        <div
          style={{
            padding: 16,
            textAlign: "center",
            color: "#6b7280",
            fontSize: 14,
            borderTop: "1px solid #e5e7eb",
          }}
        >
          {(() => {
            const shown = maxRows
              ? Math.min(rows.length, maxRows)
              : rows.length;
            const total = totalRows ?? rows.length;
            return `Showing ${shown} of ${total} rows`;
          })()}
        </div>
      )}
    </div>
  );
}
