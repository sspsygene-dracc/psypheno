import { useEffect, useState, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/router";
import SearchBar from "@/components/SearchBar";
import GeneResults from "@/components/GeneResults";
import PageLayout from "@/components/PageLayout";
import InfoTooltip from "@/components/InfoTooltip";
import DatasetRestrictor, {
  type DatasetRestriction,
  EMPTY_RESTRICTION,
} from "@/components/DatasetRestrictor";
import { TableResult } from "@/lib/table_result";
import {
  SearchSuggestion,
  buildAllControlsSuggestion,
  urlSymbol,
} from "@/state/SearchSuggestion";
import { BOX, ERROR_TEXT } from "@/lib/palette";
import styles from "./index.module.css";

// Homepage "What's new" box. Shared across dev/int/prod; items with
// `requireTable` are shown only when that table is present in the current
// instance's DB so dev-only previews never leak onto int/prod.
type NewsItem = {
  title: string;
  href?: string;
  blurb: string;
  requireTable?: string;
};
const NEWS_DATE = "December 2026";
const NEWS_ITEMS: NewsItem[] = [
  {
    title: "Brain Region View",
    href: "/regions",
    blurb:
      "explore where consortium datasets and gene perturbation effects map across human and mouse brain anatomy.",
  },
  {
    title: "Cui et al. 2026 proteomics & DEGs",
    href: "/full-datasets?select=cui_2026_proteomics",
    blurb:
      "day-42 cytoplasmic and synaptic TMT-MS proteomics alongside bulk RNA-seq in XPO7+/- and XPO7-/- forebrain neurons.",
    requireTable: "cui_2026_proteomics",
  },
  {
    title: "Pruitt et al. 2026 zebrafish behavior & estradiol rescue",
    href: "/full-datasets?select=pruitt_2026_zf_estradiol_rescue",
    blurb:
      "behavioral fingerprints across 31 zebrafish NDD mutants plus acute and chronic estradiol rescue assays.",
    requireTable: "pruitt_2026_zf_estradiol_rescue",
  },
  {
    title: "Jin Lab Perturb-CLEAR neuronal morphology (dev preview)",
    href: "/full-datasets?select=jin_2026_ndd_morph_screen",
    blurb:
      "in vivo mouse P14 cortical morphometrics across 10 NDD genes (first Morphology modality on the overview matrix) and Adnp basal-dendrite validation.",
    requireTable: "jin_2026_ndd_morph_screen",
  },
  {
    title: "Yale zebrafish L0/L1 bulk RNA-seq (dev preview)",
    href: "/full-datasets?select=yale_zfish_rnaseq_deg",
    blurb:
      "DESeq2 differential expression across 9 zebrafish mutant lines (HET and HOM vs. WT), mapped to human orthologs.",
    requireTable: "yale_zfish_rnaseq_deg",
  },
];
const NEWS_CHANGELOG_CUTOFF = "2026-06-01";
const NEWS_CHANGELOG_HREF = "/dataset-changelog";

type ChangelogSummaryEntry = {
  date?: string | null;
  table_name?: string;
  is_initial?: number;
};

export default function Home() {
  const router = useRouter();
  const [perturbed, setPerturbed] = useState<SearchSuggestion | null>(null);
  const [target, setTarget] = useState<SearchSuggestion | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [pairData, setPairData] = useState<TableResult[]>([]);
  const [assayTypeLabels, setAssayTypeLabels] = useState<
    Record<string, string>
  >({});
  const [addedSinceMayCount, setAddedSinceMayCount] = useState<number | null>(
    null,
  );
  const [loadedTables, setLoadedTables] = useState<Set<string> | null>(null);
  const hydratedFromQuery = useRef<boolean>(false);

  // Dataset restrictor (#191): assay / condition / organism filter shared with
  // /most-significant. `available*` come from the datasets that have data for
  // the queried gene (computed server-side, pre-filter), so the chips reflect
  // what the gene actually has — not the global set.
  const [restriction, setRestriction] =
    useState<DatasetRestriction>(EMPTY_RESTRICTION);
  const restrictionHydrated = useRef<boolean>(false);
  const [availableAssays, setAvailableAssays] = useState<string[]>([]);
  const [availableConditions, setAvailableConditions] = useState<string[]>([]);
  const [availableOrganisms, setAvailableOrganisms] = useState<string[]>([]);
  const [conditionTypeLabels, setConditionTypeLabels] = useState<
    Record<string, string>
  >({});
  const [organismTypeLabels, setOrganismTypeLabels] = useState<
    Record<string, string>
  >({});
  const hasActiveRestriction =
    restriction.assay != null ||
    restriction.condition != null ||
    restriction.organism != null;
  const hasRestrictorOptions =
    availableAssays.length > 0 ||
    availableConditions.length > 0 ||
    availableOrganisms.length > 0;

  useEffect(() => {
    let cancelled = false;
    fetch("/api/assay-types")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data?.assayTypes) setAssayTypeLabels(data.assayTypes);
      })
      .catch(() => {});
    fetch("/api/dataset-changelog")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !Array.isArray(data?.entries)) return;
        const addedTables = new Set<string>();
        const allTables = new Set<string>();
        for (const entry of data.entries as ChangelogSummaryEntry[]) {
          if (entry.table_name) {
            allTables.add(entry.table_name);
          }
          if (
            entry.is_initial === 1 &&
            entry.date != null &&
            entry.date >= NEWS_CHANGELOG_CUTOFF &&
            entry.table_name
          ) {
            addedTables.add(entry.table_name);
          }
        }
        setLoadedTables(allTables);
        setAddedSinceMayCount(addedTables.size);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  // Resolve a gene symbol to a SearchSuggestion via the search API
  const resolveSymbol = async (
    symbol: string,
  ): Promise<SearchSuggestion | null> => {
    // CONTROL is a pseudo-symbol; resolve it directly to the sentinel
    // suggestion without round-tripping the API. The dropdown count is a
    // cosmetic placeholder here — autocomplete reports the precise count.
    if (symbol.toUpperCase() === "CONTROL") {
      return buildAllControlsSuggestion(0);
    }
    try {
      const res = await fetch(
        `/api/search-text?text=${encodeURIComponent(symbol)}`,
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        suggestions: SearchSuggestion[];
        searchText: string;
      };
      const suggestions: SearchSuggestion[] = Array.isArray(data.suggestions)
        ? data.suggestions
        : [];
      // A mouse-only gene (no human symbol) is in the URL by its mouse symbol;
      // match it exactly so /?target=Adh1 doesn't land on human ADH1A.
      const exact =
        suggestions.find((s) => s.humanSymbol === symbol) ??
        suggestions.find(
          (s) => !s.humanSymbol && (s.mouseSymbols ?? []).includes(symbol),
        );
      return exact || suggestions[0] || null;
    } catch {
      return null;
    }
  };

  const qPerturbed =
    typeof router.query.perturbed === "string" ? router.query.perturbed : null;
  const qTarget =
    typeof router.query.target === "string" ? router.query.target : null;

  const perturbedRef = useRef(perturbed);
  const targetRef = useRef(target);
  const routerRef = useRef(router);
  useEffect(() => {
    perturbedRef.current = perturbed;
    targetRef.current = target;
    routerRef.current = router;
  }, [perturbed, target, router]);

  // Hydrate the restrictor from the URL once on first load (synchronous, so it
  // doesn't need to share the async gene-resolution effect below).
  useEffect(() => {
    if (!router.isReady || restrictionHydrated.current) return;
    restrictionHydrated.current = true;
    const q = router.query;
    setRestriction({
      assay: typeof q.assay === "string" ? q.assay : null,
      condition: typeof q.condition === "string" ? q.condition : null,
      organism: typeof q.organism === "string" ? q.organism : null,
    });
  }, [router.isReady, router.query]);

  useEffect(() => {
    if (!router.isReady) return;

    let cancelled = false;
    const hydrate = async () => {
      // Compute both next-state values *before* applying either. If we
      // setPerturbed(null) synchronously and then `await resolveSymbol`
      // for the target, the URL-sync effect fires in between with
      // `perturbed=null, target=null`, replaces the URL with `/`, and
      // the resulting query change re-triggers this hydration with
      // cancelled=true — orphaning the in-flight target resolve. Resolve
      // both first, then apply both atomically so React can batch.
      const currentPerturbed = perturbedRef.current;
      const currentTarget = targetRef.current;
      let nextPerturbed: SearchSuggestion | null | undefined = undefined;
      let nextTarget: SearchSuggestion | null | undefined = undefined;

      if (qPerturbed) {
        if (urlSymbol(currentPerturbed) !== qPerturbed) {
          const sp = await resolveSymbol(qPerturbed);
          if (cancelled) return;
          if (sp) nextPerturbed = sp;
        }
      } else if (currentPerturbed) {
        nextPerturbed = null;
      }

      if (qTarget) {
        if (urlSymbol(currentTarget) !== qTarget) {
          const st = await resolveSymbol(qTarget);
          if (cancelled) return;
          if (st) nextTarget = st;
        }
      } else if (currentTarget) {
        nextTarget = null;
      }

      if (nextPerturbed !== undefined) setPerturbed(nextPerturbed);
      if (nextTarget !== undefined) setTarget(nextTarget);
      hydratedFromQuery.current = true;
    };
    hydrate();
    return () => {
      cancelled = true;
    };
  }, [router.isReady, qPerturbed, qTarget]);

  // Keep URL in sync with UI state
  useEffect(() => {
    if (!router.isReady) return;
    if (!hydratedFromQuery.current) return;

    const nextQuery: Record<string, string> = {};
    if (urlSymbol(perturbed)) nextQuery.perturbed = urlSymbol(perturbed)!;
    if (urlSymbol(target)) nextQuery.target = urlSymbol(target)!;
    if (restriction.assay) nextQuery.assay = restriction.assay;
    if (restriction.condition) nextQuery.condition = restriction.condition;
    if (restriction.organism) nextQuery.organism = restriction.organism;

    const currentRouter = routerRef.current;
    const curr: Record<string, string | string[] | undefined> =
      currentRouter.query;
    const keys = new Set([...Object.keys(curr), ...Object.keys(nextQuery)]);
    let changed = false;
    for (const k of keys) {
      const a = curr[k];
      const b = nextQuery[k];
      if ((a ?? undefined) !== (b ?? undefined)) {
        changed = true;
        break;
      }
    }
    if (!changed) return;

    currentRouter.replace(
      { pathname: currentRouter.pathname, query: nextQuery },
      undefined,
      {
        shallow: true,
      },
    );
  }, [perturbed, target, restriction, router.isReady]);

  useEffect(() => {
    // A newer pair (or restriction) supersedes this request: abort it and
    // ignore whatever it returns, so a slow earlier response can neither
    // overwrite pairData nor clear the newer request's loading flag.
    const controller = new AbortController();
    let cancelled = false;
    const fetchPair = async () => {
      if (!perturbed && !target) {
        setLoading(false);
        setError(null);
        setPairData([]);
        setAvailableAssays([]);
        setAvailableConditions([]);
        setAvailableOrganisms([]);
        return;
      }
      setLoading(true);
      setError(null);
      setPairData([]);
      try {
        const params = new URLSearchParams();
        if (perturbed?.centralGeneId != null) {
          params.set(
            "perturbedCentralGeneId",
            String(perturbed.centralGeneId),
          );
        }
        if (target?.centralGeneId != null) {
          params.set("targetCentralGeneId", String(target.centralGeneId));
        }
        if (restriction.assay) params.set("assay", restriction.assay);
        if (restriction.condition) {
          params.set("condition", restriction.condition);
        }
        if (restriction.organism) params.set("organism", restriction.organism);
        const qs = params.toString();
        const res = await fetch(
          qs ? `/api/gene-pair-data?${qs}` : "/api/gene-pair-data",
          { signal: controller.signal },
        );
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        const payload = await res.json();
        if (cancelled) return;
        const results = Array.isArray(payload.results) ? payload.results : [];
        setPairData(results);
        setAvailableAssays(
          Array.isArray(payload.availableAssays) ? payload.availableAssays : [],
        );
        setAvailableConditions(
          Array.isArray(payload.availableConditions)
            ? payload.availableConditions
            : [],
        );
        setAvailableOrganisms(
          Array.isArray(payload.availableOrganisms)
            ? payload.availableOrganisms
            : [],
        );
        if (payload.conditionTypeLabels)
          setConditionTypeLabels(payload.conditionTypeLabels);
        if (payload.organismTypeLabels)
          setOrganismTypeLabels(payload.organismTypeLabels);
      } catch (e: unknown) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : "Failed to load data");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    fetchPair();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [perturbed, target, restriction]);

  const showResults = perturbed != null || target != null;

  const simpleGeneString = (gene: SearchSuggestion | null) => {
    if (!gene) return "Any";
    // The "all controls" sentinel is a synthetic set, not a species-tagged
    // gene; render plainly without the "(human)" suffix.
    if (gene.kind === "control" && gene.humanSymbol === "CONTROL") {
      return "CONTROL (all controls)";
    }
    const mouseStr = gene.mouseSymbols?.join(", ");
    if (mouseStr && !gene.humanSymbol) return `${mouseStr} (mouse)`;
    if (mouseStr) {
      return `${gene.humanSymbol} (human) / ${mouseStr} (mouse)`;
    }
    return `${gene.humanSymbol} (human)`;
  };

  const displayGeneString = () => {
    if (!showResults) return null;
    return `${simpleGeneString(perturbed)} → ${simpleGeneString(target)}`;
  };

  const maybeLoading = (
    <>
      {loading && (
        <div
          style={{
            color: "#6b7280",
            textAlign: "center",
            marginTop: 16,
          }}
        >
          Loading data...
        </div>
      )}
      {error && (
        <div
          style={{
            color: ERROR_TEXT,
            textAlign: "center",
            marginTop: 16,
          }}
        >
          {error}
        </div>
      )}
    </>
  );

  const newsMoreLabel =
    addedSinceMayCount != null && addedSinceMayCount > 0
      ? `${addedSinceMayCount} ${addedSinceMayCount === 1 ? "dataset" : "datasets"} added since May: see the dataset changelog →`
      : "See the dataset changelog →";

  return (
    <PageLayout
      title="SSPsyGene Datasets"
      maxWidth="none"
      mainStyle={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        padding: "32px 16px",
      }}
    >
      <div className={styles.hero}>
        <div className={styles.logoWrap}>
          {/* eslint-disable-next-line @next/next/no-img-element -- static local logo sized via CSS */}
          <img
            src="/1763-ssPsyGeneLogo_v2_A.png"
            alt="SSPsyGene Logo"
            className={styles.logoImg}
          />
        </div>
        <p className={styles.tagline}>
          Explore cross-species datasets from the SSPsyGene project
        </p>
      </div>
      {/* News */}
      <div
        className={`home-news ${styles.homeNews}`}
        style={{
          ...BOX.info,
        }}
      >
        <div>
          <span style={{ fontWeight: 600 }}>New</span>{" "}
          <span style={{ color: "#6b7280", fontSize: 12 }}>
            ({NEWS_DATE})
          </span>
        </div>
        <ul className={styles.newsList}>
          {NEWS_ITEMS.filter(
            (item) =>
              !item.requireTable ||
              (loadedTables != null && loadedTables.has(item.requireTable)),
          ).map((item) => (
            <li key={item.title}>
              {item.href ? (
                <Link href={item.href} className={styles.newsLink}>
                  {item.title}
                </Link>
              ) : (
                <strong>{item.title}</strong>
              )}{" "}
              — {item.blurb}
            </li>
          ))}
        </ul>
        <div className={styles.newsMore}>
          <Link href={NEWS_CHANGELOG_HREF} className={styles.newsLink}>
            {newsMoreLabel}
          </Link>
        </div>
      </div>

      <div className={styles.pairGrid}>
        <div>
          <div className={styles.fieldHeader}>
            <span>Perturbed gene</span>
            <InfoTooltip
              size={13}
              text="The gene that was experimentally manipulated in this dataset's experiment — knocked down (CRISPRi, RNAi/shRNA), upregulated (CRISPRa, overexpression), knocked out (CRISPR-KO), or carried as a mutant allele. Leave blank to skip the perturbation filter. Type CONTROL to match all control genes (e.g. NonTarget1, SafeTarget) across all datasets."
            />
          </div>
          <SearchBar
            placeholder="Perturbed gene"
            ariaLabel="Perturbed gene"
            onSelect={(s) => setPerturbed(s)}
            value={perturbed}
            extraBody={{ direction: "perturbed" }}
          />
          <ClearButton
            visible={perturbed != null}
            onClick={() => setPerturbed(null)}
            label="Clear perturbed gene"
          />
        </div>
        <div>
          <div className={styles.fieldHeader}>
            <span>Target gene</span>
            <InfoTooltip
              size={13}
              text="The gene whose expression or activity was measured as a readout — i.e. how the genome responded. Leave blank to skip the readout filter. Type CONTROL to match all control genes (e.g. NonTarget1, SafeTarget) across all datasets."
            />
          </div>
          <SearchBar
            placeholder="Target gene"
            ariaLabel="Target gene"
            onSelect={(s) => setTarget(s)}
            value={target}
            extraBody={{ direction: "target" }}
          />
          <ClearButton
            visible={target != null}
            onClick={() => setTarget(null)}
            label="Clear target gene"
          />
        </div>
      </div>

      {!showResults && (
        <div className={styles.intro}>
          <p style={{ margin: 0 }}>
            <strong>The SSPsyGene knowledge base</strong> brings together
            neuropsychiatric-genetics data generated by the{" "}
            <a
              href="https://sspsygene.ucsc.edu/"
              target="_blank"
              rel="noopener noreferrer"
              className={styles.introLink}
            >
              SSPsyGene consortium
            </a>{" "}
            — differential-expression studies, perturbation screens (CRISPR
            knockouts, knockdowns, overexpression), and phenotype annotations
            from human, mouse, and zebrafish models of psychiatric conditions.
          </p>
          <p style={{ marginTop: 12, marginBottom: 0 }}>
            Search for a gene as <strong>perturbed</strong> (the gene that was
            experimentally manipulated — CRISPRi/CRISPRa, RNAi, knockout, mutant
            line) or as <strong>target</strong>&nbsp;(the readout whose
            expression or activity was measured), or fill in both fields to find
            consortium data on a specific perturbation→readout pair — e.g.
            &ldquo;what happens to <em>CNR1</em> when <em>FOXG1</em> is knocked
            down?&rdquo;. You can also{" "}
            <Link href="/full-datasets" className={styles.introLink}>
              view full datasets
            </Link>{" "}
            or{" "}
            <Link href="/publications" className={styles.introLink}>
              look through the contributing publications
            </Link>
            .
          </p>
          <p style={{ marginTop: 12, marginBottom: 0 }}>
            Each dataset&apos;s table shows both nominal p-values from the
            source paper&apos;s analysis and a multiple-testing-corrected
            significance column (typically Benjamini–Hochberg FDR-adjusted) —
            hover any column header to see the exact statistical method and
            correction used.
          </p>
        </div>
      )}
      <div className={styles.resultsWrap}>
        {showResults && (
          <div className={styles.resultsWrap}>
            {maybeLoading}
            {!loading && !error && (
              <>
                {hasRestrictorOptions && (
                  <div className={styles.restrictorCard}>
                    <div className={styles.restrictorHeader}>
                      <span style={{ fontWeight: 600, color: "#374151" }}>
                        Restrict to datasets
                      </span>
                      <InfoTooltip
                        size={13}
                        text="Limit the results below to datasets matching the selected assay, condition, and/or organism. Options reflect what this gene actually has data for."
                      />
                      {hasActiveRestriction && (
                        <button
                          type="button"
                          onClick={() => setRestriction(EMPTY_RESTRICTION)}
                          className={styles.clearRestrictionBtn}
                        >
                          Clear restrictions
                        </button>
                      )}
                    </div>
                    <DatasetRestrictor
                      availableAssays={availableAssays}
                      availableConditions={availableConditions}
                      availableOrganisms={availableOrganisms}
                      assayTypeLabels={assayTypeLabels}
                      conditionTypeLabels={conditionTypeLabels}
                      organismTypeLabels={organismTypeLabels}
                      value={restriction}
                      onChange={setRestriction}
                      idPrefix="home-restrictor"
                    />
                  </div>
                )}
                {hasActiveRestriction && pairData.length === 0 ? (
                  <div
                    className={styles.emptyFilterBox}
                    style={{
                      background: BOX.warning.background,
                      border: BOX.warning.border,
                      color: BOX.warning.color,
                    }}
                  >
                    No datasets match these filters — try expanding.
                  </div>
                ) : (
                  <GeneResults
                    geneDisplayName={displayGeneString()}
                    data={pairData}
                    assayTypeLabels={assayTypeLabels}
                    perturbedGene={perturbed}
                    targetGene={target}
                    restriction={restriction}
                  />
                )}
              </>
            )}
          </div>
        )}
      </div>
    </PageLayout>
  );
}

function ClearButton({
  visible,
  onClick,
  label,
}: {
  visible: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <div className={styles.clearBtnWrap}>
      {visible && (
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          className={styles.clearBtn}
        >
          Clear
        </button>
      )}
    </div>
  );
}
