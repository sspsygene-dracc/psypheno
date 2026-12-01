import { useEffect, useState, type RefObject } from "react";
import Link from "next/link";
import type {
  CollatedCellResponse,
  CollatedContribution,
  MatrixCell,
  MatrixColumn,
  MatrixGeneRow,
  PhenotypeTest,
} from "@/lib/collated-matrix-types";
import type { LowerTriangleMode } from "@/lib/matrix-canvas";
import { describeCellValue, fmtStat } from "@/lib/matrix-formatters";
import { CONTAINS_PANEL_MAX_H } from "@/lib/use-matrix-viewport";
import { ERROR_TEXT } from "@/lib/palette";
import styles from "./Matrix.module.css";

/**
 * The per-study breakdown behind a collated cell, fetched on demand from
 * /api/collated-cell (the matrix payload carries only k/n).
 */
function CollatedCellDetail({
  group,
  perturbedId,
  targetId,
}: {
  group: string;
  perturbedId: number;
  targetId: number;
}) {
  const requestKey = `${group}:${perturbedId}:${targetId}`;
  const [prevRequestKey, setPrevRequestKey] = useState(requestKey);
  const [rows, setRows] = useState<CollatedContribution[] | null>(null);
  const [tests, setTests] = useState<PhenotypeTest[]>([]);
  const [failed, setFailed] = useState(false);
  if (prevRequestKey !== requestKey) {
    setPrevRequestKey(requestKey);
    setRows(null);
    setTests([]);
    setFailed(false);
  }
  useEffect(() => {
    let cancelled = false;
    fetch(
      `/api/collated-cell?group=${encodeURIComponent(group)}` +
        `&perturbed=${perturbedId}&target=${targetId}`,
    )
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
        return res.json() as Promise<CollatedCellResponse>;
      })
      .then((json) => {
        if (cancelled) return;
        setRows(json.contributions);
        setTests(json.tests ?? []);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [group, perturbedId, targetId]);

  if (failed) {
    return (
      <div style={{ color: ERROR_TEXT, marginTop: 6 }}>
        Couldn&rsquo;t load studies.
      </div>
    );
  }
  if (rows === null) {
    return (
      <div style={{ color: "#6b7280", marginTop: 6 }}>
        Loading studies&hellip;
      </div>
    );
  }
  return (
    <>
      <ul style={{ listStyle: "none", padding: 0, margin: "6px 0 0 0" }}>
        {rows.map((r) => (
          <li key={r.study} style={{ marginTop: 4 }}>
            <span
              style={{
                fontWeight: 600,
                color: r.significant ? "#1f2937" : "#6b7280",
              }}
            >
              {r.significant ? "● " : "○ "}
              <Link
                className="matrix-link"
                href={`/full-datasets?select=${encodeURIComponent(r.sourceTables.split(",")[0])}`}
                prefetch={false}
              >
                {r.studyLabel}
              </Link>
            </span>{" "}
            <span style={{ color: "#6b7280" }}>
              {r.inferredBasis
                ? r.inferredBasis === "library"
                  ? "not reported; on the perturbation list, assumed tested; no effect size, so no vote on direction"
                  : "not reported; inferred tested, not significant; no effect size, so no vote on direction"
                : `best FDR ${fmtStat(r.minFdr)}` +
                  (r.effect
                    ? ` · effect ${r.effect > 0 ? "+" : ""}${r.effect.toFixed(2)} (${r.effect > 0 ? "up" : "down"})`
                    : // A significant pooled-phenotype study without an effect has
                      // significant measures both ways; elsewhere there is no
                      // effect column to take a sign from.
                      r.significant && group === "phenotype"
                      ? " · no single direction"
                      : " · no effect size, so no vote on direction") +
                  ` · ${r.nTests} test${r.nTests === 1 ? "" : "s"}`}
            </span>
          </li>
        ))}
      </ul>
      {tests.length > 0 && <PhenotypeTests tests={tests} />}
    </>
  );
}

/** The original measures behind a pooled phenotype cell, strongest first. */
function PhenotypeTests({ tests }: { tests: PhenotypeTest[] }) {
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontWeight: 600, color: "#374151" }}>
        Measures in this cell ({tests.length})
      </div>
      <ul className={styles.measureList}>
        {tests.map((t, i) => (
          <li key={i} style={{ marginTop: 3 }}>
            <span style={{ color: t.fdr < 0.05 ? "#1f2937" : "#6b7280" }}>
              {t.fdr < 0.05 ? "● " : "○ "}
              {t.column}
            </span>{" "}
            <span style={{ color: "#6b7280" }}>
              {`${t.source} · FDR ${fmtStat(t.fdr)}`}
              {t.effect ? ` · ${t.effect > 0 ? "up" : "down"}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What a pooled phenotype column combines. */
export function PhenotypeContains({
  contains,
}: {
  contains: NonNullable<MatrixColumn["contains"]>;
}) {
  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ fontWeight: 600, color: "#374151" }}>
        This column combines ({contains.length})
      </div>
      <ul className={styles.measureList}>
        {contains.map((c) => (
          <li key={`${c.source}:${c.column}`} style={{ marginTop: 3 }}>
            {c.column} <span style={{ color: "#6b7280" }}>{c.source}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface CellPopoverProps {
  popoverRef: RefObject<HTMLDivElement | null>;
  closeBtnRef: RefObject<HTMLButtonElement | null>;
  selection: { gene: MatrixGeneRow; col: MatrixColumn } | null;
  summary: boolean;
  lowerMode: LowerTriangleMode;
  onClose: (restoreFocus?: boolean) => void;
}

export function CellPopover({
  popoverRef,
  closeBtnRef,
  selection,
  summary,
  lowerMode,
  onClose,
}: CellPopoverProps) {
  const selCell: MatrixCell | undefined = selection
    ? selection.gene.cells[selection.col.key]
    : undefined;
  const selGeneName = selection
    ? selection.gene.humanSymbol ?? `#${selection.gene.centralGeneId}`
    : "";
  const selValueText = selection
    ? describeCellValue(selection.col, selCell, summary, lowerMode)
    : "";

  return (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Cell value"
      className={styles.cellPopover}
    >
      {selection && (
        <>
          <div className={styles.dialogHeader}>
            <div style={{ fontWeight: 600 }}>
              {selection.gene.humanSymbol ? (
                <Link
                  className="matrix-link"
                  href={`/?perturbed=${encodeURIComponent(selection.gene.humanSymbol)}`}
                  prefetch={false}
                >
                  {selGeneName}
                </Link>
              ) : (
                selGeneName
              )}{" "}
              <span style={{ color: "#6b7280", fontWeight: 400 }}>(perturbed)</span>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              aria-label="Close cell details"
              onClick={() => onClose(true)}
              className={styles.dialogCloseBtn}
            >
              ×
            </button>
          </div>
          <div style={{ marginTop: 1 }}>
            ×{" "}
            {selection.col.columnIsGene ? (
              <Link
                className="matrix-link"
                href={`/?target=${encodeURIComponent(selection.col.label)}`}
                prefetch={false}
              >
                {selection.col.label}
              </Link>
            ) : (
              selection.col.label
            )}{" "}
            <span style={{ color: "#6b7280" }}>
              ({summary
                ? "dataset"
                : selection.col.columnIsGene
                  ? "measured"
                  : selection.col.metric === "sig_readouts"
                    ? "condition"
                    : "phenotype"})
            </span>
          </div>
          <div style={{ color: "#6b7280", fontSize: 11, marginTop: 1 }}>
            {/* In summary mode the line above already carries the author-year,
                so show the fuller dataset identity instead of repeating it. */}
            {(summary ? selection.col.sourceMediumLabel : null) ??
              selection.col.sourceLabel}
          </div>
          <div style={{ marginTop: 5, fontWeight: 500 }}>{selValueText}</div>
          {selection.col.columnIsGene && selection.gene.humanSymbol && !summary && (
            <div style={{ marginTop: 4 }}>
              <Link
                className="matrix-link"
                href={
                  `/?perturbed=${encodeURIComponent(selection.gene.humanSymbol)}` +
                  `&target=${encodeURIComponent(selection.col.label)}`
                }
                prefetch={false}
              >
                {selection.gene.humanSymbol} &rarr; {selection.col.label} in every dataset
              </Link>
            </div>
          )}
          {selCell?.k !== undefined && selection.col.key.startsWith("col:") && (
            <CollatedCellDetail
              group={selection.col.section}
              perturbedId={selection.gene.centralGeneId}
              targetId={Number(selection.col.key.split(":")[2])}
            />
          )}
          {selCell === undefined && selection.col.contains && (
            <PhenotypeContains contains={selection.col.contains} />
          )}
        </>
      )}
    </div>
  );
}

export interface ContainsState {
  column: MatrixColumn;
  x: number;
  top?: number;
  bottom?: number;
}

export interface ContainsDialogProps {
  containsRef: RefObject<HTMLDivElement | null>;
  closeBtnRef: RefObject<HTMLButtonElement | null>;
  containsOpen: ContainsState;
  onClose: (restoreFocus?: boolean) => void;
}

export function ContainsDialog({
  containsRef,
  closeBtnRef,
  containsOpen,
  onClose,
}: ContainsDialogProps) {
  if (!containsOpen.column.contains) return null;
  return (
    <div
      ref={containsRef}
      role="dialog"
      aria-label={`What ${containsOpen.column.label} combines`}
      className={styles.containsPanel}
      style={{
        maxHeight: CONTAINS_PANEL_MAX_H,
        left: Math.max(8, Math.min(containsOpen.x, window.innerWidth - 356)),
        ...(containsOpen.top !== undefined
          ? { top: containsOpen.top }
          : { bottom: Math.max(8, containsOpen.bottom ?? 8) }),
      }}
    >
      <div className={styles.dialogHeader}>
        <div style={{ fontWeight: 600, color: "#111827" }}>
          {containsOpen.column.label}
        </div>
        <button
          ref={closeBtnRef}
          type="button"
          aria-label="Close column measures"
          onClick={() => onClose(true)}
          className={styles.dialogCloseBtn}
        >
          ×
        </button>
      </div>
      <PhenotypeContains contains={containsOpen.column.contains} />
    </div>
  );
}
