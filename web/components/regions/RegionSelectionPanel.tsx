import Link from "next/link";
import type { Dataset } from "@/components/DatasetItem";
import {
  DatasetGroups,
  KindChip,
  PanelSection,
  UberonLink,
  linkStyle,
  type AssayLabeler,
  type GeneInPanel,
} from "@/components/regions/RegionPanel";
import {
  BRAIN_VIEW_LABELS,
  SOURCES,
  datasetSource,
  matrixTablesHref,
  studyKind,
  type BrainView,
  type RegionDef,
  type StudyKind,
} from "@/lib/brain-regions";
import { fullDatasetsRegionHref } from "@/lib/dataset-tags";
import type { RegionGenesResponse } from "@/pages/api/region-genes";
import styles from "./regions.module.css";

function countBy<T>(items: T[], key: (t: T) => string): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const it of items) m.set(key(it), (m.get(key(it)) ?? 0) + 1);
  return Array.from(m.entries()).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Concise right-hand summary panel for a selected region in Dataset coverage
 * mode (keeps the right rail clean while the full dataset list lives in the
 * dedicated wider box below the brain diagrams).
 */
export function RegionSelectionPanel({
  region,
  view,
  specific,
  broader,
  matrixTables,
  genes,
  genesLoading,
  onClose,
}: {
  region: RegionDef;
  view: BrainView;
  specific: Dataset[];
  broader: Dataset[];
  matrixTables: ReadonlySet<string>;
  genes: RegionGenesResponse | null;
  genesLoading: boolean;
  onClose: () => void;
}) {
  const kinds = countBy(specific, (d) => studyKind(d)) as Array<[StudyKind, number]>;
  const bySource = SOURCES.map(
    (s) => [s.label, specific.filter((d) => datasetSource(d) === s.key).length] as const,
  ).filter(([, n]) => n > 0);
  const fullHref = region.filterGroup ? fullDatasetsRegionHref(region.filterGroup) : null;
  const inMatrix = specific
    .filter((d) => matrixTables.has(d.table_name))
    .map((d) => d.table_name);
  const subtitle =
    region.kind === "drawn"
      ? BRAIN_VIEW_LABELS[view]
      : region.kind === "coarse"
        ? "Not counted in any single region"
        : "No brain region";

  return (
    <div data-panel={region.key}>
      <div className={styles.panelHeader}>
        <div>
          <h2 className={styles.panelTitle}>{region.label}</h2>
          <div className={styles.panelSubtitle}>
            {subtitle} · <UberonLink id={region.uberon} />
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className={styles.closePanelBtn}
        >
          ×
        </button>
      </div>

      {region.note && <p className={styles.panelNote}>{region.note}</p>}

      <div className={styles.explainerCard}>
        <div className={styles.explainerHeading}>
          {plural(specific.length, "dataset")} in this region
        </div>
        {kinds.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
            {kinds.map(([k, n]) => (
              <span key={k} className={styles.kindItem} style={{ fontSize: 12 }}>
                <KindChip kind={k} /> {n}
              </span>
            ))}
          </div>
        )}
        {bySource.length > 0 ? (
          <p className={styles.explainerText}>
            {bySource.map(([l, n]) => `${l} ${n}`).join(" · ")}
          </p>
        ) : (
          <p className={styles.explainerText}>
            No datasets placed directly here with the current selection.
          </p>
        )}
        {broader.length > 0 && (
          <p className={styles.explainerText}>
            + {plural(broader.length, "broader dataset")} spanning this region
            (tagged at whole cortex, forebrain, or whole brain).
          </p>
        )}
      </div>

      {(fullHref || specific.length > 0) && (
        <div data-panel-links className={styles.panelLinks}>
          {fullHref && (
            <Link href={fullHref} style={linkStyle} data-link="full-datasets">
              → All datasets in this region on Full datasets
              <span className={styles.mutedInline}> (incl. subregions; every source)</span>
            </Link>
          )}
          {specific.length > 0 &&
            (inMatrix.length > 0 ? (
              <Link
                href={matrixTablesHref(inMatrix)}
                style={linkStyle}
                data-link="matrix"
              >
                → View{" "}
                {inMatrix.length === specific.length
                  ? inMatrix.length === 1
                    ? "this dataset"
                    : `all ${inMatrix.length} datasets`
                  : `${inMatrix.length} of ${specific.length} datasets`}{" "}
                in the cross-modality matrix
                {inMatrix.length < specific.length && (
                  <span className={styles.mutedInline}>
                    {" "}
                    (perturbation studies included in the matrix)
                  </span>
                )}
              </Link>
            ) : (
              <span className={styles.mutedInline}>
                {genes && !genesLoading
                  ? "None of these datasets is in the cross-modality matrix (only perturbation studies with per-gene readouts are included)."
                  : "Checking the matrix…"}
              </span>
            ))}
        </div>
      )}

      <p className={styles.introFootnote}>
        Full list of matching datasets is shown in the box below the brain diagrams.
      </p>
    </div>
  );
}

/**
 * Dedicated wide box rendered below the brain diagrams card in Dataset coverage
 * mode when a region (or broader bucket) is selected.
 */
export function SelectedRegionDatasetsCard({
  region,
  view = "human",
  specific,
  broader,
  assayLabel,
  matrixTables,
  genes,
  genesLoading = false,
  gene,
  onClose,
}: {
  region: RegionDef;
  view?: BrainView;
  specific: Dataset[];
  broader: Dataset[];
  assayLabel: AssayLabeler;
  matrixTables: ReadonlySet<string>;
  genes?: RegionGenesResponse | null;
  genesLoading?: boolean;
  gene: GeneInPanel | null;
  onClose: () => void;
}) {
  const fullHref = region.filterGroup ? fullDatasetsRegionHref(region.filterGroup) : null;
  const inMatrix = specific
    .filter((d) => matrixTables.has(d.table_name))
    .map((d) => d.table_name);
  const subtitle =
    region.kind === "drawn"
      ? BRAIN_VIEW_LABELS[view]
      : region.kind === "coarse"
        ? "Not counted in any single region"
        : "No brain region";

  return (
    <section
      aria-label={`Datasets in ${region.label}`}
      data-selected-datasets={region.key}
      className={styles.card}
    >
      <div className={styles.panelHeader}>
        <div>
          <h2 className={styles.panelTitle}>
            Datasets in {region.label} ({specific.length})
          </h2>
          <div className={styles.panelSubtitle}>
            {subtitle} · <UberonLink id={region.uberon} />
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Clear region selection"
          className={styles.closePanelBtn}
        >
          ×
        </button>
      </div>

      {region.note && <p className={styles.panelNote}>{region.note}</p>}

      {(fullHref || specific.length > 0) && (
        <div data-panel-links className={styles.panelLinks}>
          {fullHref && (
            <Link href={fullHref} style={linkStyle} data-link="full-datasets">
              → All datasets in this region on Full datasets
              <span className={styles.mutedInline}> (incl. subregions; every source)</span>
            </Link>
          )}
          {specific.length > 0 &&
            (inMatrix.length > 0 ? (
              <Link
                href={matrixTablesHref(inMatrix)}
                style={linkStyle}
                data-link="matrix"
              >
                → View{" "}
                {inMatrix.length === specific.length
                  ? inMatrix.length === 1
                    ? "this dataset"
                    : `all ${inMatrix.length} datasets`
                  : `${inMatrix.length} of ${specific.length} datasets`}{" "}
                in the cross-modality matrix
                {inMatrix.length < specific.length && (
                  <span className={styles.mutedInline}>
                    {" "}
                    (perturbation studies included in the matrix)
                  </span>
                )}
              </Link>
            ) : (
              <span className={styles.mutedInline}>
                {genes && !genesLoading
                  ? "None of these datasets is in the cross-modality matrix (only perturbation studies with per-gene readouts are included)."
                  : "Checking the matrix…"}
              </span>
            ))}
        </div>
      )}

      <div style={{ marginTop: 10 }}>
        {specific.length === 0 ? (
          <p className={styles.emptyPanelText}>
            No datasets placed directly in {region.label} with the current selection.
          </p>
        ) : (
          <DatasetGroups
            datasets={specific}
            assayLabel={assayLabel}
            matrixTables={matrixTables}
            gene={gene}
          />
        )}
      </div>

      {broader.length > 0 && (
        <PanelSection title={`+ ${plural(broader.length, "broader dataset")}`}>
          <p className={styles.broaderNote}>
            Tagged with a larger region that contains {region.label} (e.g. whole
            cortex, forebrain, or whole brain), so not counted in its colour.
          </p>
          <details>
            <summary className={styles.broaderSummary}>Show broader datasets</summary>
            <div style={{ marginTop: 6 }}>
              <DatasetGroups
                datasets={broader}
                assayLabel={assayLabel}
                matrixTables={matrixTables}
                gene={gene}
              />
            </div>
          </details>
        </PanelSection>
      )}
    </section>
  );
}

export function RegionIntro({
  datasets,
  queryRole,
  excludedCount,
}: {
  datasets: Dataset[];
  /** Active gene-query state so the colour explanation matches what is painted. */
  queryRole: "none" | "perturbed" | "target" | "pair" | "either";
  /** Datasets excluded from the brain map (whole-organism, cell lines, curated). */
  excludedCount: number;
}) {
  const bySource = SOURCES.map(
    (s) => [s.label, datasets.filter((d) => datasetSource(d) === s.key).length] as const,
  ).filter(([, n]) => n > 0);
  const colourExplanation =
    queryRole === "perturbed"
      ? "Each region is shaded (light to dark blue) by the number of tissue datasets in which the queried gene was perturbed. Regions with 0 matching datasets are neutral grey."
      : queryRole === "target"
        ? "Each region is shaded (light to dark blue) by the number of tissue datasets in which the queried gene was measured as a readout (appearing in a table does not imply significance)."
        : queryRole === "pair"
          ? "Each region is shaded (light to dark blue) by the number of tissue datasets containing at least one row where the first gene was perturbed and the second was measured."
          : queryRole === "either"
            ? "Each region is shaded (light to dark blue) by the number of tissue datasets where the queried gene was perturbed or measured."
            : "Each region is shaded (light to dark blue) by its number of tissue datasets (postmortem human and in vivo animal models). In-vitro models (human organoids, iPSC-derived neurons, primary cultures) carry broader anatomical tags and appear in the broader-region cards below.";

  return (
    <div className={styles.introBox}>
      <h2 className={styles.introHeading}>Pick a region</h2>
      <p className={styles.introPara}>
        Click any structure on the brain or in the left-hand hierarchy to inspect
        its datasets and links to Full datasets and the cross-modality matrix.
        Datasets from all model organisms map onto homologous human anatomy via
        UBERON.
      </p>

      <div className={styles.explainerCard}>
        <div className={styles.explainerHeading}>How colours are computed</div>
        <p className={styles.explainerText}>{colourExplanation}</p>
        <p className={styles.explainerText}>
          Datasets tagged only at a broader level (e.g. whole cortex, forebrain,
          or whole brain) sit in the coarse buckets below the drawing rather than
          inflating individual subregions.
        </p>
      </div>

      <p className={styles.introShown}>
        Active datasets on map: {bySource.map(([l, n]) => `${l} ${n}`).join(" · ")}
      </p>

      <p className={styles.introFootnote}>
        <strong>Not shown on this map:</strong> datasets without a brain-region
        assignment — such as whole-organism behavioural screens, non-brain cell
        lines, and curated gene lists ({excludedCount} currently in the portal).{" "}
        <Link href="/full-datasets" style={linkStyle}>
          Browse all datasets on Full datasets →
        </Link>
      </p>
    </div>
  );
}
