import {
  COUNT_BINS,
  IN_VITRO_ONLY_FILL,
  IN_VITRO_STROKE,
} from "@/lib/brain-regions";
import {
  LOGFC_CLAMP,
  UNASSAYED_FILL,
  degCountPaint,
  directionAgreementPaint,
  divergingLogFcPaint,
  fracSigPaint,
} from "@/lib/regions/signal-defs";
import { SIGNIFICANT_ROW } from "@/lib/palette";
import styles from "./regions.module.css";

export function DashedSample() {
  return (
    <span
      aria-hidden="true"
      className={styles.dashedSample}
      style={{
        background: IN_VITRO_ONLY_FILL,
        border: `2px dashed ${IN_VITRO_STROKE}`,
      }}
    />
  );
}

export function RegionLegend({
  hasDrawnInVitro = false,
}: {
  /** Only advertise dashed purple outlines on the brain when at least one drawn region has in-vitro data. */
  hasDrawnInVitro?: boolean;
}) {
  return (
    <span className={styles.legendList}>
      Tissue datasets:
      {COUNT_BINS.map((b) => (
        <span key={b.label} className={styles.legendItem}>
          <span
            aria-hidden="true"
            className={styles.legendSwatch}
            style={{ background: b.fill }}
          />
          {b.label}
        </span>
      ))}
      {hasDrawnInVitro && (
        <>
          <span className={styles.legendItemSpaced}>
            <span
              aria-hidden="true"
              className={styles.legendSwatch}
              style={{
                background: "#ffffff",
                border: `2px dashed ${IN_VITRO_STROKE}`,
              }}
            />
            has in-vitro data
          </span>
          <span className={styles.legendItem}>
            <span
              aria-hidden="true"
              className={styles.legendSwatch}
              style={{
                background: IN_VITRO_ONLY_FILL,
                border: `2px dashed ${IN_VITRO_STROKE}`,
              }}
            />
            in vitro only
          </span>
          <span>· labels: tissue (+ in vitro)</span>
        </>
      )}
    </span>
  );
}

const FRAC_STOPS = [0, 0.25, 0.5, 0.75, 1];
const DIR_STOPS = [-1, -0.5, 0, 0.5, 1];

export function StudyEffectsLegend({
  metric,
}: {
  metric: "frac_sig" | "direction";
}) {
  if (metric === "direction") {
    return (
      <span className={styles.legendList}>
        <span>Direction agreement (significant studies):</span>
        <span className={styles.rampBarWrap}>
          <span>all down</span>
          <span className={styles.rampBar} aria-hidden="true">
            {DIR_STOPS.map((v) => (
              <span
                key={v}
                className={styles.rampStop}
                style={{ background: directionAgreementPaint(v).fill }}
              />
            ))}
          </span>
          <span>all up</span>
        </span>
        <span className={styles.legendItemSpaced}>
          <span
            aria-hidden="true"
            className={styles.legendSwatch}
            style={{ background: UNASSAYED_FILL }}
          />
          not tested / 0 sig
        </span>
      </span>
    );
  }

  return (
    <span className={styles.legendList}>
      <span>Studies significant (k / n):</span>
      <span className={styles.rampBarWrap}>
        <span>0%</span>
        <span className={styles.rampBar} aria-hidden="true">
          {FRAC_STOPS.map((v) => (
            <span
              key={v}
              className={styles.rampStop}
              style={{ background: fracSigPaint(v, 1).fill }}
            />
          ))}
        </span>
        <span>100%</span>
      </span>
      <span className={styles.legendItemSpaced}>
        <span
          aria-hidden="true"
          className={styles.legendSwatch}
          style={{ background: UNASSAYED_FILL }}
        />
        not tested / 0 sig
      </span>
    </span>
  );
}

const LOGFC_STOPS = [-LOGFC_CLAMP, -0.375, 0, 0.375, LOGFC_CLAMP];

export function HumanSignalLegend() {
  return (
    <span className={styles.legendList}>
      <span>log2FC:</span>
      <span className={styles.rampBarWrap}>
        <span>−{LOGFC_CLAMP}</span>
        <span className={styles.rampBar} aria-hidden="true">
          {LOGFC_STOPS.map((v) => (
            <span
              key={v}
              className={styles.rampStop}
              style={{ background: divergingLogFcPaint(v).fill }}
            />
          ))}
        </span>
        <span>+{LOGFC_CLAMP}</span>
      </span>
      <span className={styles.legendItemSpaced}>
        <span
          aria-hidden="true"
          className={styles.legendSwatch}
          style={{
            background: "#ffffff",
            border: `2px solid ${SIGNIFICANT_ROW.accent}`,
          }}
        />
        FDR &lt; 0.05
      </span>
      <span className={styles.legendItem}>
        <span
          aria-hidden="true"
          className={styles.legendSwatch}
          style={{ background: UNASSAYED_FILL }}
        />
        not assayed
      </span>
    </span>
  );
}

const DEG_STOPS = [0, 1, 10, 50, 200];

export function MouseSignalLegend() {
  return (
    <span className={styles.legendList}>
      <span>DEGs (FDR &lt; 0.05):</span>
      {DEG_STOPS.map((n) => (
        <span key={n} className={styles.legendItem}>
          <span
            aria-hidden="true"
            className={styles.legendSwatch}
            style={{ background: degCountPaint(n).fill }}
          />
          {n === 200 ? "200+" : String(n)}
        </span>
      ))}
    </span>
  );
}
