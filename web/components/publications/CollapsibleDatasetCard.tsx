import { useState } from "react";
import DatasetItem, { type Dataset } from "@/components/DatasetItem";
import DatasetTagChips from "@/components/DatasetTagChips";
import DestinationBadge from "@/components/DestinationBadge";
import InfoTooltip from "@/components/InfoTooltip";
import { LINK } from "@/lib/palette";
import type { PublicationTableEntry } from "@/pages/api/publications";

export default function CollapsibleDatasetCard({
  entry,
  assayTypeLabels,
  onOpenDataset,
}: {
  entry: PublicationTableEntry;
  assayTypeLabels: Record<string, string>;
  onOpenDataset: (d: Dataset) => void;
}) {
  const [open, setOpen] = useState(false);
  const ds = entry.dataset;
  const colCount = (ds.display_columns || "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean).length;
  const assays = (ds.assay || "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);

  return (
    <div
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 8,
        background: "#ffffff",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "stretch",
          background: open ? "#f3f4f6" : "#fafafa",
          borderBottom: open ? "1px solid #e5e7eb" : "none",
        }}
      >
        <div
          style={{
            flex: 1,
            minWidth: 0,
            padding: "10px 12px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              minWidth: 0,
            }}
          >
            <button
              type="button"
              onClick={() => setOpen((o) => !o)}
              aria-expanded={open}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                flex: "0 1 auto",
                minWidth: 0,
                padding: 0,
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: "pointer",
                fontFamily: "inherit",
                color: "inherit",
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  display: "inline-block",
                  transform: open ? "rotate(90deg)" : "rotate(0deg)",
                  transition: "transform 0.15s ease",
                  color: "#6b7280",
                  fontSize: 12,
                  width: 12,
                  flexShrink: 0,
                }}
              >
                ▶
              </span>
              <span
                style={{
                  fontWeight: 600,
                  fontSize: 15,
                  color: "#111827",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {entry.label}
              </span>
            </button>
            {ds.source && (
              <span style={{ flexShrink: 0 }}>
                <InfoTooltip text={`Source: ${ds.source}`} size={13} />
              </span>
            )}
            {/* Also on the COLLAPSED row (#225): the full DatasetItem below
                carries a badge too, but only once expanded — a paper whose
                tables are a mix of prod and non-prod gets no paper-level
                badge, so without this the flagged table would be invisible
                until someone clicked it. */}
            <span style={{ flexShrink: 0 }}>
              <DestinationBadge destinations={ds.destinations} />
            </span>
          </div>
          <div
            style={{
              fontSize: 12,
              color: "#6b7280",
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              marginTop: 2,
              paddingLeft: 22,
            }}
          >
            {entry.organism && <span>{entry.organism}</span>}
            {assays.length > 0 && (
              <span>{assays.map((a) => assayTypeLabels[a] ?? a).join(", ")}</span>
            )}
            <span>{colCount} columns</span>
            <DatasetTagChips tags={ds} compact />
          </div>
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onOpenDataset(ds);
          }}
          aria-label={`Show data for ${ds.table_name}`}
          style={{
            flexShrink: 0,
            background: "transparent",
            borderTop: "none",
            borderRight: "none",
            borderBottom: "none",
            borderLeft: "1px solid #e5e7eb",
            color: LINK.color,
            fontSize: 13,
            fontWeight: 500,
            padding: "0 14px",
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
        >
          Show data →
        </button>
      </div>
      {open && (
        <div style={{ background: "#ffffff" }}>
          <DatasetItem
            dataset={ds}
            onSelect={() => onOpenDataset(ds)}
            assayTypeLabels={assayTypeLabels}
            compact
          />
        </div>
      )}
    </div>
  );
}
