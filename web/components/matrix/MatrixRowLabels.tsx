import type { RefObject } from "react";
import Link from "next/link";
import type { MatrixGeneRow } from "@/lib/collated-matrix-types";
import { ROW_H, ROW_STRIPE_EVEN, ROW_STRIPE_ODD } from "@/lib/matrix-canvas";
import { LABEL_W } from "@/lib/use-matrix-viewport";
import styles from "./Matrix.module.css";

export interface MatrixRowLabelsProps {
  rowLabelsColRef: RefObject<HTMLDivElement | null>;
  rowLabelsInnerRef: RefObject<HTMLDivElement | null>;
  genes: MatrixGeneRow[];
  rowWindow: { start: number; end: number };
}

export function MatrixRowLabels({
  rowLabelsColRef,
  rowLabelsInnerRef,
  genes,
  rowWindow,
}: MatrixRowLabelsProps) {
  const nRows = genes.length;

  return (
    <div ref={rowLabelsColRef} className={styles.rowLabelsCol}>
      <div
        ref={rowLabelsInnerRef}
        className={styles.bandInner}
        style={{ width: LABEL_W, height: nRows * ROW_H }}
      >
        {genes.slice(rowWindow.start, rowWindow.end).map((g, idx) => {
          const i = rowWindow.start + idx;
          const gene = g.humanSymbol ?? `#${g.centralGeneId}`;
          return (
            <div
              key={g.centralGeneId}
              title={gene}
              className={styles.rowLabelItem}
              style={{
                top: i * ROW_H,
                width: LABEL_W,
                height: ROW_H,
                background: i % 2 === 0 ? ROW_STRIPE_EVEN : ROW_STRIPE_ODD,
                color: g.humanSymbol ? "#1f2937" : "#6b7280",
              }}
            >
              <span className={styles.rowLabelText}>
                {g.humanSymbol ? (
                  <Link
                    className="matrix-link"
                    href={`/?perturbed=${encodeURIComponent(g.humanSymbol)}`}
                    prefetch={false}
                  >
                    {gene}
                  </Link>
                ) : (
                  gene
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
