import Link from "next/link";
import type { CollatedMatrixResponse } from "@/lib/collated-matrix-types";
import { BOX, LINK } from "@/lib/palette";

/** The "only these datasets" note for /matrix?tables=..., with a way out. */
export function TablesFilterNote({
  tables,
  allColumns,
  collated,
}: {
  tables: ReadonlySet<string>;
  allColumns: CollatedMatrixResponse["columns"];
  collated: boolean;
}) {
  const labels = new Map<string, string>();
  for (const c of allColumns) {
    if (!labels.has(c.sourceTable)) {
      labels.set(c.sourceTable, c.sourceMediumLabel ?? c.sourceLabel);
    }
  }
  const shown = [...tables].filter((t) => labels.has(t));
  const missing = [...tables].filter((t) => !labels.has(t));
  return (
    <div
      role="note"
      data-tables-filter
      style={{
        background: BOX.info.background,
        border: BOX.info.border,
        borderRadius: 8,
        padding: "8px 12px",
        fontSize: 13,
        color: "#1f2937",
        marginBottom: 10,
        maxWidth: 1000,
      }}
    >
      {collated ? (
        <>
          A dataset selection is active (
          {shown.length} dataset{shown.length === 1 ? "" : "s"}), but it applies
          to the <strong>By study</strong> view only; this view pools readouts
          across all studies.
        </>
      ) : (
        <>
          <strong>
            Showing {shown.length} of {labels.size} datasets
          </strong>{" "}
          (selected on the Brain regions page; the others are hidden, and so
          are genes with no data in these):{" "}
          {shown.map((t) => labels.get(t)).join("; ") ||
            "none of them are in the matrix"}
          .
        </>
      )}
      {missing.length > 0 && (
        <span style={{ color: "#6b7280" }}>
          {" "}
          Not in the matrix: {missing.join(", ")}.
        </span>
      )}{" "}
      <Link href="/matrix" style={{ color: LINK.color, fontWeight: 600 }}>
        Show all datasets
      </Link>
    </div>
  );
}
