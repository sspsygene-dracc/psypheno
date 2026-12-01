import Link from "next/link";
import type { Dataset } from "@/components/DatasetItem";
import PillLegend from "@/components/PillLegend";
import {
  DatasetGroups,
  KindChip,
  PanelSection,
  PerturbedGenes,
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

export function RegionSelectionPanel({
  region,
  view,
  specific,
  broader,
  assayLabel,
  matrixTables,
  genes,
  genesLoading,
  gene,
  onClose,
}: {
  region: RegionDef;
  view: BrainView;
  specific: Dataset[];
  broader: Dataset[];
  assayLabel: AssayLabeler;
  matrixTables: ReadonlySet<string>;
  genes: RegionGenesResponse | null;
  genesLoading: boolean;
  gene: GeneInPanel | null;
  onClose: () => void;
}) {
  const kinds = countBy(specific, (d) => studyKind(d)) as Array<[StudyKind, number]>;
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
          <PillLegend
            dimensions={["experiment"]}
            inVitro
            roles={!!gene}
            style={{ marginTop: 6 }}
          />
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

      {(fullHref || specific.length > 0) && (
        <div data-panel-links className={styles.panelLinks}>
          {fullHref && (
            <Link href={fullHref} style={linkStyle} data-link="full-datasets">
              → All datasets in this region on the Full datasets page
              <span className={styles.mutedInline}>
                {" "}
                (incl. subregions; every source)
              </span>
            </Link>
          )}
          {specific.length > 0 &&
            (inMatrix.length > 0 ? (
              <Link
                href={matrixTablesHref(inMatrix)}
                style={linkStyle}
                data-link="matrix"
              >
                → {inMatrix.length === 1 ? "This dataset" : `These ${inMatrix.length} datasets`} in
                the cross-modality matrix
              </Link>
            ) : (
              <span className={styles.mutedInline}>
                {genes && !genesLoading
                  ? "None of these datasets is in the cross-modality matrix."
                  : "Checking the matrix…"}
              </span>
            ))}
        </div>
      )}

      <PanelSection
        title={
          <>
            {plural(specific.length, "dataset")}
            {kinds.length > 0 && (
              <span className={styles.kindsRow}>
                {kinds.map(([k, n]) => (
                  <span key={k} className={styles.kindItem}>
                    <KindChip kind={k} /> {n}
                  </span>
                ))}
              </span>
            )}
          </>
        }
      >
        {specific.length === 0 ? (
          <p className={styles.emptyPanelText}>
            No datasets placed here with the current selection.
          </p>
        ) : (
          <DatasetGroups
            datasets={specific}
            assayLabel={assayLabel}
            matrixTables={matrixTables}
            gene={gene}
          />
        )}
      </PanelSection>

      {specific.length > 0 && !gene && (
        <PanelSection title="Perturbed genes and what changed">
          <PerturbedGenes
            datasets={specific}
            genes={genes}
            loading={genesLoading}
          />
        </PanelSection>
      )}

      {broader.length > 0 && (
        <PanelSection title={`+ ${plural(broader.length, "broader dataset")}`}>
          <p className={styles.broaderNote}>
            Tagged with a larger region that contains this one (e.g. the whole
            cortex or brain), so not counted in its colour.
          </p>
          <details>
            <summary className={styles.broaderSummary}>Show</summary>
            <DatasetGroups
              datasets={broader}
              assayLabel={assayLabel}
              matrixTables={matrixTables}
              gene={gene}
            />
            {!gene && (
              <PerturbedGenes
                datasets={broader}
                genes={genes}
                loading={genesLoading}
              />
            )}
          </details>
        </PanelSection>
      )}
    </div>
  );
}

export function RegionIntro({
  datasets,
  view,
  geneMode,
}: {
  datasets: Dataset[];
  view: BrainView;
  geneMode: boolean;
}) {
  const bySource = SOURCES.map(
    (s) => [s.label, datasets.filter((d) => datasetSource(d) === s.key).length] as const,
  );
  return (
    <div className={styles.introBox}>
      <h2 className={styles.introHeading}>Pick a region</h2>
      <p className={styles.introPara}>
        {geneMode
          ? "Regions are coloured by the gene's datasets only; the label shows the count. Click a region for its datasets."
          : "Each label shows the region's dataset count. Click a region for its datasets, links to the Full datasets page and the matrix, and the perturbed genes with what changed."}
      </p>
      <p className={styles.introPara}>
        Human tissue data is postmortem, mostly case vs control; perturbations
        come from mouse and zebrafish in vivo and from in-vitro systems, which
        mostly name no lobe.
        {view === "human" && " Use the Mouse brain view to see them on mouse anatomy."}
      </p>
      <p className={styles.introShown}>
        Shown: {bySource.map(([l, n]) => `${l} ${n}`).join(" · ")}
      </p>
      <p className={styles.introFootnote}>
        Datasets without an anatomy tag (curated databases and gene lists) are
        not on this page.
      </p>
    </div>
  );
}
