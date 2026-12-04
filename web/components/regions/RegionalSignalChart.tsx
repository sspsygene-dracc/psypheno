import {
  GANDAL_AREAS,
  LOGFC_CLAMP,
  degCountPaint,
  divergingLogFcPaint,
  type GandalContrast,
} from "@/lib/regions/signal-defs";
import { findRegion } from "@/lib/brain-regions";
import { NAV_ACTIVE, REGION_RING, SIGNIFICANT_ROW, TOGGLE_ON } from "@/lib/palette";
import type {
  GandalAreaStat,
  ShiClassSignal,
  StatPair,
} from "@/pages/api/region-signal";
import styles from "./regions.module.css";

function fmtLogFc(v: number | null): string {
  if (v === null) return "—";
  const sign = v > 0 ? "+" : "";
  return `${sign}${v.toFixed(2)}`;
}

function fmtFdr(v: number | null): string {
  if (v === null) return "—";
  if (v < 0.0001) return v.toExponential(1);
  if (v < 0.01) return v.toFixed(4);
  return v.toFixed(3);
}

/**
 * Exact 11-Brodmann-area + Whole Cortex diverging bar chart for Gandal 2022
 * postmortem bulk RNA-seq. Synchronized with the lateral + medial DKT brain
 * drawings on hover and click.
 */
export function GandalBrodmannChart({
  geneSymbol,
  contrast,
  onContrastChange,
  wholeCortex,
  areas,
  selectedAreaKey,
  hoveredAreaKey,
  onHoverArea,
  onSelectArea,
}: {
  geneSymbol: string;
  contrast: GandalContrast;
  onContrastChange: (c: GandalContrast) => void;
  wholeCortex: { asd: StatPair; dup15q: StatPair } | null;
  areas: readonly GandalAreaStat[];
  selectedAreaKey: string | null;
  hoveredAreaKey: string | null;
  onHoverArea: (areaKey: string | null) => void;
  onSelectArea: (areaKey: string, lobeKey: string) => void;
}) {
  const byKey = new Map(areas.map((a) => [a.key, a]));
  const wcStat = wholeCortex ? wholeCortex[contrast] : null;

  const renderBar = (
    key: string,
    shortLabel: string,
    subLabel: string,
    stat: StatPair | null,
    opts: {
      lobeKey?: string;
      notOnDkt?: boolean;
      isWhole?: boolean;
    } = {},
  ) => {
    const lfc = stat?.log2fc ?? null;
    const fdr = stat?.fdr ?? null;
    const sig = fdr !== null && fdr < 0.05;
    const pct =
      lfc !== null ? Math.min(1, Math.abs(lfc) / LOGFC_CLAMP) * 50 : 0;
    const isUp = lfc !== null && lfc >= 0;
    const barColor =
      lfc === null ? "#cbd5e1" : divergingLogFcPaint(lfc).fill;
    const isSelected = !opts.isWhole && selectedAreaKey === key;
    const isHovered = !opts.isWhole && hoveredAreaKey === key;

    return (
      <button
        key={key}
        type="button"
        data-area-bar={key}
        className={styles.barRow}
        style={{
          background: isSelected
            ? NAV_ACTIVE.background
            : isHovered
              ? "#f8fafc"
              : opts.isWhole
                ? "#f9fafb"
                : "#ffffff",
          borderColor: isSelected ? REGION_RING.selected : undefined,
        }}
        onMouseEnter={() => !opts.isWhole && onHoverArea(key)}
        onMouseLeave={() => !opts.isWhole && onHoverArea(null)}
        onClick={() => {
          if (opts.lobeKey) onSelectArea(key, opts.lobeKey);
        }}
      >
        <span className={styles.barLabelCol}>
          <span className={styles.barShortLabel}>
            {shortLabel}
            {opts.notOnDkt && (
              <span
                className={styles.barTagMuted}
                title="No dedicated temporalpole parcel in ggsegDKT; shown here and in Temporal lobe details"
              >
                chart only
              </span>
            )}
          </span>
          <span className={styles.barSubLabel}>{subLabel}</span>
        </span>
        <span className={styles.barTrack} aria-hidden="true">
          <span className={styles.barZeroLine} />
          {lfc !== null && (
            <span
              className={styles.barFill}
              style={{
                left: isUp ? "50%" : `${50 - pct}%`,
                width: `${Math.max(pct, 1.2)}%`,
                background: barColor,
              }}
            />
          )}
        </span>
        <span className={styles.barNums}>
          <span className={styles.barLfc}>{fmtLogFc(lfc)}</span>
          <span
            className={styles.barFdr}
            style={
              sig
                ? {
                    color: SIGNIFICANT_ROW.accent,
                    fontWeight: 700,
                  }
                : undefined
            }
          >
            {fdr !== null ? `FDR ${fmtFdr(fdr)}${sig ? " *" : ""}` : "—"}
          </span>
        </span>
      </button>
    );
  };

  return (
    <section
      aria-label="Gandal 2022 per-Brodmann-area differential expression"
      className={styles.signalChartSection}
    >
      <div className={styles.signalChartHeader}>
        <div>
          <h3 className={styles.sectionHeading}>
            {geneSymbol} · Postmortem cortical DE across 11 Brodmann areas (Gandal 2022)
          </h3>
          <p className={styles.sectionNote}>
            Exact limma log2FC and FDR from bulk RNA-seq. Hover a row to highlight its
            approximate DKT parcels on the brain; green * marks FDR &lt; 0.05.
          </p>
        </div>
        <div role="group" aria-label="Gandal 2022 contrast" className={styles.contrastToggle}>
          {(["asd", "dup15q"] as const).map((c) => {
            const active = contrast === c;
            return (
              <button
                key={c}
                type="button"
                aria-pressed={active}
                className={styles.toggleBtn}
                style={
                  active
                    ? {
                        background: TOGGLE_ON.background,
                        color: TOGGLE_ON.color,
                        borderColor: TOGGLE_ON.background,
                      }
                    : undefined
                }
                onClick={() => onContrastChange(c)}
              >
                {c === "asd" ? "ASD vs control" : "dup15q vs control"}
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.barList}>
        {renderBar(
          "whole_cortex",
          "Whole cortex",
          "Meta-analysis across all 11 areas",
          wcStat,
          { lobeKey: "cortex", isWhole: true },
        )}
        {GANDAL_AREAS.map((area) => {
          const stat = byKey.get(area.key)?.[contrast] ?? null;
          return renderBar(
            area.key,
            area.shortLabel,
            area.label.replace(/^[^·]+·\s*/, ""),
            stat,
            {
              lobeKey: area.lobeKey,
              notOnDkt: area.dktParcels.length === 0,
            },
          );
        })}
      </div>
    </section>
  );
}

/**
 * Mouse Signal mode companion panel for Shi 2026 multi-region & pan-brain cell
 * classes. Keeps span-crossing classes out of single-structure totals while
 * letting researchers hover to outline spanned structures on the Allen mouse
 * brain and inspect top DEGs.
 */
export function ShiMultiRegionPanel({
  geneSymbol,
  classes,
  selectedClass,
  onHoverSpans,
  onSelectClass,
}: {
  geneSymbol: string;
  classes: readonly ShiClassSignal[];
  selectedClass: string | null;
  onHoverSpans: (spans: readonly string[] | null) => void;
  onSelectClass: (cellType: string) => void;
}) {
  if (classes.length === 0) return null;

  return (
    <section
      aria-label="Multi-region and pan-brain cell classes"
      className={styles.signalChartSection}
    >
      <h3 className={styles.sectionHeading}>
        Multi-region &amp; pan-brain cell classes ({classes.length} with DEGs for {geneSymbol})
      </h3>
      <p className={styles.sectionNote}>
        These Shi 2026 cell classes span more than one Allen structure (or are
        distributed pan-brain), so their DEGs are not added to any single
        structure&rsquo;s fill. Hover a card to outline the structures it spans;
        click to inspect DEGs.
      </p>
      <div className={styles.multiClassGrid}>
        {classes.map((cls) => {
          const paint = degCountPaint(cls.nDegs);
          const spanLabels = cls.spans
            .map((k) =>
              k === "cortex"
                ? "Cerebral cortex"
                : k === "olfactory_bulb"
                  ? "Olfactory bulb"
                  : (findRegion("human", k)?.label ?? k),
            )
            .join(" + ");
          const selected = selectedClass === cls.cellType;
          return (
            <button
              key={cls.cellType}
              type="button"
              data-multi-class={cls.cellType}
              aria-pressed={selected}
              className={styles.multiClassCard}
              style={
                selected
                  ? {
                      borderColor: REGION_RING.cover,
                      borderWidth: 2,
                    }
                  : undefined
              }
              title={cls.note}
              onMouseEnter={() => onHoverSpans(cls.spans.length > 0 ? cls.spans : null)}
              onMouseLeave={() => onHoverSpans(null)}
              onFocus={() => onHoverSpans(cls.spans.length > 0 ? cls.spans : null)}
              onBlur={() => onHoverSpans(null)}
              onClick={() => onSelectClass(cls.cellType)}
            >
              <span
                className={styles.multiClassBadge}
                style={{ background: paint.fill, color: paint.ink }}
              >
                {cls.nDegs.toLocaleString()}
              </span>
              <span className={styles.multiClassBody}>
                <span className={styles.multiClassName}>{cls.cellType}</span>
                <span className={styles.multiClassMeta}>
                  {spanLabels ? `Spans: ${spanLabels}` : "Pan-brain interneuron class"}
                  {cls.minFdr !== null ? ` · min FDR ${fmtFdr(cls.minFdr)}` : ""}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
