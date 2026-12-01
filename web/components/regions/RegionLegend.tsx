import {
  COUNT_BINS,
  IN_VITRO_ONLY_FILL,
  IN_VITRO_STROKE,
} from "@/lib/brain-regions";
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

export function RegionLegend() {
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
    </span>
  );
}
