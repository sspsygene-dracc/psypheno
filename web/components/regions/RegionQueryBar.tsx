import { useMemo, type ReactNode } from "react";
import Link from "next/link";
import type { Dataset } from "@/components/DatasetItem";
import InfoTooltip from "@/components/InfoTooltip";
import SearchBar from "@/components/SearchBar";
import { datasetTitle, geneSearchHref } from "@/components/regions/RegionPanel";
import { BOX } from "@/lib/palette";
import {
  SIGNAL_EXAMPLE_QUERIES,
  type SignalExampleQuery,
} from "@/lib/regions/signal-defs";
import type { GeneRef, GeneRegionsResponse } from "@/pages/api/gene-regions";
import type { SearchSuggestion } from "@/state/SearchSuggestion";
import styles from "./regions.module.css";

/** A SearchBar value for a symbol from the URL (the bar only shows its text). */
function urlSuggestion(symbol: string | null): SearchSuggestion | null {
  if (!symbol) return null;
  return {
    centralGeneId: 0,
    searchQuery: symbol,
    displayLabel: symbol,
    humanSymbol: symbol,
    mouseSymbols: null,
    humanSynonyms: null,
    mouseSynonyms: null,
    datasetCount: 0,
    kind: "gene",
  };
}

/**
 * The gene view's two inputs, as on the home page: a perturbed gene, a
 * measured (target) gene, or both for a perturbation → readout pair.
 */
export function RegionQueryBar({
  perturbed,
  target,
  examples = SIGNAL_EXAMPLE_QUERIES,
  onChange,
  onPickExample,
}: {
  perturbed: string | null;
  target: string | null;
  examples?: readonly SignalExampleQuery[];
  onChange: (p: { perturbed?: string | null; target?: string | null }) => void;
  onPickExample?: (ex: SignalExampleQuery) => void;
}) {
  const sym = (s: SearchSuggestion | null) =>
    s ? (s.humanSymbol ?? s.mouseSymbols?.[0] ?? s.searchQuery) : null;
  // Stable objects: SearchBar resets its text whenever `value` changes identity.
  const values = {
    perturbed: useMemo(() => urlSuggestion(perturbed), [perturbed]),
    target: useMemo(() => urlSuggestion(target), [target]),
  };
  const field = (
    which: "perturbed" | "target",
    title: string,
    help: string,
    value: string | null,
  ) => (
    <div className={styles.queryField}>
      <div className={styles.queryLabel}>
        <span>{title}</span>
        <InfoTooltip size={13} text={help} />
      </div>
      <div className={styles.queryInputRow}>
        <div className={styles.queryInputFlex}>
          <SearchBar
            ariaLabel={title}
            placeholder={which === "perturbed" ? "e.g. SIN3A" : "e.g. APLP1"}
            value={values[which]}
            extraBody={{ direction: which }}
            onSelect={(s) => onChange({ [which]: sym(s) })}
          />
        </div>
        {/* Always rendered (hidden when empty) so the input doesn't resize. */}
        <button
          type="button"
          onClick={() => onChange({ [which]: null })}
          aria-label={`Clear ${title.toLowerCase()}`}
          aria-hidden={!value}
          tabIndex={value ? 0 : -1}
          className={styles.linkBtn}
          style={{ visibility: value ? "visible" : "hidden" }}
        >
          Clear
        </button>
      </div>
    </div>
  );
  return (
    <section aria-label="Gene view" className={styles.querySection}>
      {field(
        "perturbed",
        "Perturbed gene",
        "Regions of the datasets in which this gene is a perturbed gene: listed in the dataset's perturbed-gene column, i.e. knocked out, knocked down, activated, overexpressed or carried as a variant. Postmortem tissue studies perturb nothing, so they never match here.",
        perturbed,
      )}
      {field(
        "target",
        "Measured (target) gene",
        "Regions of the datasets in which this gene appears as a measured gene: a readout, differentially expressed gene or associated gene. Appearing does not mean significant.",
        target,
      )}
      <p className={styles.queryHelp}>
        Fill in one field to see where a gene was <strong>perturbed</strong> or{" "}
        <strong>measured</strong>; fill in both for the datasets that perturbed
        the first and measured the second (the home page&rsquo;s pair search).
        {onPickExample && (
          <span className={styles.exampleRow}>
            <span>Try:</span>
            {examples.map((ex) => {
              const norm = (s: string | null) => (s ?? "").trim().toUpperCase();
              const isActive =
                norm(perturbed) === norm(ex.perturbed) &&
                norm(target) === norm(ex.target);
              return (
                <button
                  key={ex.label}
                  type="button"
                  aria-pressed={isActive}
                  data-example-chip={ex.label}
                  className={
                    isActive
                      ? `${styles.exampleChip} ${styles.exampleChipActive}`
                      : styles.exampleChip
                  }
                  title={ex.hint}
                  onClick={() => onPickExample(ex)}
                >
                  {ex.label}
                </button>
              );
            })}
          </span>
        )}
      </p>
    </section>
  );
}

export function GeneBanner({
  loading,
  data,
  query,
  datasets,
  shown,
  candidates,
}: {
  loading: boolean;
  data: GeneRegionsResponse | null;
  query: { perturbed: string | null; target: string | null; gene: string | null };
  datasets: Dataset[];
  /** The gene's tables that pass the source toggle. */
  shown: Dataset[];
  /** The gene's tables on the page (any source). */
  candidates: Dataset[];
}) {
  if (loading || !data) {
    return <div className={styles.bannerBox}>Looking up the gene…</div>;
  }
  if (data.notFound.length > 0) {
    return (
      <div
        role="note"
        className={styles.bannerBox}
        style={BOX.warning}
      >
        No gene matches {data.notFound.map((s) => `“${s}”`).join(" or ")}.
      </div>
    );
  }
  const p: GeneRef | null = data.perturbed;
  const t: GeneRef | null = data.target;
  const e: GeneRef | null = data.either;
  const onPage = new Set(candidates.map((d) => d.table_name));
  const offPage = data.tables.filter(
    (x) => !onPage.has(x.table) && datasets.some((d) => d.table_name === x.table),
  ).length;
  const hiddenBySource = candidates.length - shown.length;
  const title = (table: string) => {
    const d = datasets.find((x) => x.table_name === table);
    return d ? datasetTitle(d) : table;
  };
  let what: ReactNode;
  if (p && t) {
    what = (
      <>
        Datasets with a row where <strong>{p.symbol}</strong> was{" "}
        <strong>perturbed</strong> and <strong>{t.symbol}</strong> was{" "}
        <strong>measured</strong> as a readout
      </>
    );
  } else if (p) {
    what = (
      <>
        Datasets in which <strong>{p.symbol}</strong> was{" "}
        <strong>perturbed</strong>: it is in the dataset&rsquo;s
        perturbed-gene column (knocked out, knocked down, activated,
        overexpressed or carried as a variant)
      </>
    );
  } else if (t) {
    what = (
      <>
        Datasets in which <strong>{t.symbol}</strong> was{" "}
        <strong>measured</strong>: it appears as a readout, differentially
        expressed or associated gene (not necessarily significant)
      </>
    );
  } else {
    what = (
      <>
        Datasets in which <strong>{e?.symbol ?? query.gene}</strong> was
        perturbed <em>or</em> measured (an older link; use the fields above to
        choose)
      </>
    );
  }
  const searchHref =
    p || t ? geneSearchHref(p, t) : e ? geneSearchHref(e, null) : "/";
  return (
    <div role="status" data-gene-banner className={styles.bannerBox}>
      {what}: <strong>{shown.length}</strong> on this page
      {hiddenBySource > 0 && (
        <> ({hiddenBySource} more hidden by the source chips)</>
      )}
      .
      {offPage > 0 &&
        ` ${offPage} more have no anatomy tag (e.g. curated resources) and are not shown here.`}{" "}
      <Link href={searchHref} className={styles.bannerLink}>
        Show raw data tables for this search
      </Link>
      {data.excluded.length > 0 && (
        <div className={styles.bannerExcluded}>
          Not counted as perturbed:{" "}
          {data.excluded.map((x, i) => (
            <span key={x.table}>
              {i > 0 && "; "}
              {title(x.table)}, where the gene is {x.reason}
            </span>
          ))}
          .
        </div>
      )}
    </div>
  );
}
