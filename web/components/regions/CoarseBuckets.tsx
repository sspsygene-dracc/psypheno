import Link from "next/link";
import type { Dataset } from "@/components/DatasetItem";
import {
  InVitroChip,
  datasetTitle,
  linkStyle,
} from "@/components/regions/RegionPanel";
import {
  IN_VITRO_STROKE,
  datasetSource,
  regionFill,
  splitInVitro,
  type BrainView,
  type RegionDef,
} from "@/lib/brain-regions";
import { datasetHref } from "@/lib/dataset-format";
import { BOX, REGION_RING } from "@/lib/palette";
import styles from "./regions.module.css";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The coarse buckets: datasets tagged above the drawn level. Each shows the
 * same colour scale as the regions; hovering outlines what it spans.
 */
export function CoarseBuckets({
  view,
  buckets,
  tallies,
  selectedKey,
  onHover,
  onSelect,
}: {
  view: BrainView;
  buckets: readonly RegionDef[];
  tallies: Map<string, { specific: Dataset[]; broader: Dataset[] }>;
  selectedKey: string | null;
  onHover: (key: string | null) => void;
  onSelect: (key: string) => void;
}) {
  return (
    <section aria-label="Broader than one region" className={styles.coarseSection}>
      <h2 className={styles.sectionHeading}>
        {view === "human" ? "No lobe given" : "No subregion given"}
      </h2>
      <p className={styles.sectionNote}>
        {view === "human"
          ? "These datasets are tagged with the whole cortex, forebrain or brain, not a lobe, so they are not counted in any lobe. Hover to outline what they span."
          : "These datasets are tagged with the whole forebrain or brain, not a structure on the drawing, so they are not counted in any region. Hover to outline what they span."}
      </p>
      <div className={styles.coarseGrid}>
        {buckets.map((b) => {
          const items = tallies.get(b.key)?.specific ?? [];
          const { tissue, inVitro } = splitInVitro(items);
          const selected = selectedKey === b.key;
          const fill = regionFill(tissue.length, inVitro.length);
          return (
            <button
              key={b.key}
              type="button"
              data-bucket={b.key}
              aria-pressed={selected}
              onMouseEnter={() => onHover(b.key)}
              onMouseLeave={() => onHover(null)}
              onFocus={() => onHover(b.key)}
              onBlur={() => onHover(null)}
              onClick={() => onSelect(b.key)}
              title={b.note}
              className={styles.coarseBtn}
              style={
                selected
                  ? {
                      // Amber, like the outline it draws on the regions it spans.
                      background: BOX.warning.background,
                      border: `2px solid ${REGION_RING.cover}`,
                      padding: "6px 9px",
                    }
                  : undefined
              }
            >
              <span
                aria-hidden="true"
                className={styles.coarseSwatch}
                style={{
                  background: fill,
                  border: inVitro.length
                    ? `2px dashed ${IN_VITRO_STROKE}`
                    : undefined,
                }}
              />
              <span>
                <span className={styles.coarseTitle}>{b.label}</span>
                <span className={styles.coarseCount}>
                  {plural(tissue.length, "tissue dataset")}
                  {inVitro.length > 0 && ` · ${inVitro.length} in vitro`}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function NotRegionSpecific({
  region,
  datasets,
  selected,
  onSelect,
}: {
  region: RegionDef;
  datasets: Dataset[];
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <section
      aria-label="Not region-specific"
      data-bucket={region.key}
      className={[
        styles.notSpecificCard,
        selected ? styles.notSpecificCardSelected : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className={styles.notSpecificHeader}>
        <h2 className={styles.notSpecificTitle}>
          {region.label} ({datasets.length})
        </h2>
        {datasets.length > 0 && (
          <button
            type="button"
            onClick={onSelect}
            aria-pressed={selected}
            className={styles.linkBtn}
          >
            details
          </button>
        )}
      </div>
      <p className={styles.notSpecificNote}>{region.note}</p>
      {datasets.length === 0 ? (
        <p className={styles.notSpecificEmpty}>None with the current selection.</p>
      ) : (
        <ul className={styles.notSpecificList}>
          {datasets.map((d) => (
            <li key={d.table_name} className={styles.notSpecificItem}>
              <Link href={datasetHref(d)} style={linkStyle}>
                {datasetTitle(d)}
              </Link>{" "}
              <span className={styles.notSpecificTerms}>
                ({(d.anatomy ?? []).map((t) => t.label).join(", ")})
              </span>
              {datasetSource(d) === "in_vitro" && (
                <>
                  {" "}
                  <InVitroChip />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
