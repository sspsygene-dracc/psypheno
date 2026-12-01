import { useMemo } from "react";
import type { CollatedMatrixResponse } from "@/lib/collated-matrix-types";
import {
  AGREEMENT_COLORS,
  AGREEMENT_NOTHING_TO_COMPARE,
  INFERRED_DOT,
  INFERRED_FILL,
  SHARED_MARK,
  type LowerTriangleMode,
} from "@/lib/matrix-canvas";
import {
  legendEndpoints,
  legendGradientCss,
  scaleColorRGB,
  scaleFor,
} from "@/lib/matrix-color-scales";
import { hasInferredCells, hasSharedCells } from "@/lib/matrix-formatters";
import { rgbCss, type RGB } from "@/lib/palette";

// By-readout cells carry two metrics, one per triangle: this says which is which.
const LEGEND_TRIANGLES: Record<string, string> = {
  frac_sig: "0,0 14,0 0,14",
  direction_agreement: "14,0 14,14 0,14",
};

function TriangleKey({ points }: { points: string }) {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      style={{ flexShrink: 0 }}
    >
      <rect width="14" height="14" fill="#e5e7eb" />
      <polygon points={points} fill="#374151" />
    </svg>
  );
}

/** Legend for the agreement view's lower triangle: four swatches. */
function AgreementLegend() {
  const swatch = (rgb: RGB, text: string) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
      <span
        aria-hidden="true"
        style={{
          display: "inline-block",
          width: 12,
          height: 12,
          borderRadius: 2,
          border: "1px solid rgba(0,0,0,0.12)",
          background: rgbCss(rgb),
        }}
      />
      {text}
    </span>
  );
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 3,
        fontSize: 12,
        color: "#4b5563",
      }}
    >
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          fontWeight: 600,
          color: "#374151",
        }}
      >
        <TriangleKey points={LEGEND_TRIANGLES.direction_agreement} />
        do the studies agree on direction?
      </span>
      <span style={{ display: "inline-flex", gap: 12, flexWrap: "wrap" }}>
        {swatch(AGREEMENT_COLORS.agree, "agree")}
        {swatch(AGREEMENT_COLORS.disagree, "disagree")}
        <span style={{ color: "#6b7280" }}>among 2+ significant studies</span>
      </span>
      <span style={{ display: "inline-flex", gap: 12, flexWrap: "wrap" }}>
        {swatch(AGREEMENT_NOTHING_TO_COMPARE, "nothing to compare")}
        <span style={{ color: "#6b7280" }}>only one study found it significant</span>
      </span>
      <span style={{ color: "#6b7280", fontSize: 11 }}>
        a whole tile in one color = no study found it significant
      </span>
    </div>
  );
}

/**
 * By-readout view: an enlarged example tile with both halves labelled, so a
 * first-time reader can decode a cell from the legend alone.
 */
function CellKey({ lowerMode }: { lowerMode: LowerTriangleMode }) {
  const lowerText =
    lowerMode === "agreement"
      ? "lower right: do the studies agree on direction?"
      : "lower right: which way the significant studies went";
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: 12,
        color: "#4b5563",
      }}
    >
      <svg
        aria-hidden="true"
        width="34"
        height="34"
        viewBox="0 0 34 34"
        style={{ flexShrink: 0 }}
      >
        <polygon
          points="0,0 34,0 0,34"
          fill={rgbCss(scaleColorRGB("frac_sig", 0.75, null))}
        />
        <polygon
          points="34,0 34,34 0,34"
          fill={rgbCss(
            lowerMode === "agreement"
              ? AGREEMENT_COLORS.agree
              : scaleColorRGB("direction_agreement", 1, null),
          )}
        />
      </svg>
      <span style={{ display: "flex", flexDirection: "column", gap: 1 }}>
        <span style={{ fontWeight: 600, color: "#374151" }}>Reading a cell</span>
        <span>upper left: how many of the studies found a significant change</span>
        <span>{lowerText}</span>
        <span style={{ color: "#6b7280", fontSize: 11 }}>
          grey diagonal = never measured; faded = only one study measured it
        </span>
      </span>
    </div>
  );
}

export function MetricLegend({
  data,
  lowerMode = "direction",
}: {
  data: CollatedMatrixResponse;
  lowerMode?: LowerTriangleMode;
}) {
  const metrics = data.meta.metrics;
  const showInferred = useMemo(() => hasInferredCells(data), [data]);
  const showShared = useMemo(() => hasSharedCells(data), [data]);
  if (metrics.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 22,
        alignItems: "flex-start",
        marginBottom: 18,
      }}
    >
      {metrics.some((m) => m.id === "frac_sig") && <CellKey lowerMode={lowerMode} />}
      {metrics.map((m) => {
        if (m.id === "direction_agreement" && lowerMode === "agreement") {
          return <AgreementLegend key={m.id} />;
        }
        const scale = scaleFor(m.id);
        const [lo, hi] = legendEndpoints(m.id, m.domain);
        return (
          <div
            key={m.id}
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              fontSize: 12,
              color: "#4b5563",
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontWeight: 600,
                color: "#374151",
              }}
            >
              {LEGEND_TRIANGLES[m.id] && <TriangleKey points={LEGEND_TRIANGLES[m.id]} />}
              {scale.label}
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span style={{ color: "#6b7280" }}>{lo}</span>
              <span
                aria-hidden="true"
                style={{
                  display: "inline-block",
                  width: 120,
                  height: 12,
                  borderRadius: 2,
                  border: "1px solid rgba(0,0,0,0.12)",
                  background: legendGradientCss(m.id, m.domain),
                }}
              />
              <span style={{ color: "#6b7280" }}>{hi}</span>
            </span>
            {scale.note && (
              <span style={{ color: "#6b7280", fontSize: 11 }}>{scale.note}</span>
            )}
          </div>
        );
      })}
      {showInferred && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 3,
            fontSize: 12,
            color: "#4b5563",
            maxWidth: 300,
          }}
        >
          <span style={{ fontWeight: 600, color: "#374151" }}>
            Tested, not significant (inferred)
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                width: 15,
                height: 15,
                borderRadius: 2,
                background: INFERRED_FILL,
                border: "1px solid rgba(0,0,0,0.08)",
              }}
            >
              <span
                style={{
                  width: 3,
                  height: 3,
                  borderRadius: "50%",
                  background: INFERRED_DOT,
                }}
              />
            </span>
            <span style={{ color: "#6b7280", fontSize: 11 }}>
              Some sources publish only their significant results; where a readout
              was a hit for another perturbation in the same screen, we infer it was
              measured here too. Click a cell for the basis.
            </span>
          </span>
        </div>
      )}
      {showShared && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 3,
            fontSize: 12,
            color: "#4b5563",
            maxWidth: 300,
          }}
        >
          <span style={{ fontWeight: 600, color: "#374151" }}>
            Same data as another study
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                position: "relative",
                flexShrink: 0,
                width: 15,
                height: 15,
                borderRadius: 2,
                background: "#d1d5db",
                border: "1px solid rgba(0,0,0,0.08)",
              }}
            >
              <span
                style={{
                  position: "absolute",
                  top: 0,
                  right: 0,
                  borderStyle: "solid",
                  borderWidth: "0 6px 6px 0",
                  borderColor: `transparent ${SHARED_MARK} transparent transparent`,
                }}
              />
            </span>
            <span style={{ color: "#6b7280", fontSize: 11 }}>
              This value also appears for this gene in another study, so it is one
              measurement published twice. Click a cell to see which study.
            </span>
          </span>
        </div>
      )}
    </div>
  );
}
