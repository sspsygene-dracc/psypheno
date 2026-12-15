import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/router";
import PageLayout from "@/components/PageLayout";
import type { Dataset } from "@/components/DatasetItem";
import PillLegend from "@/components/PillLegend";
import PublicationCard from "@/components/publications/PublicationCard";
import {
  compareAuthorMatches,
  highlightQueryForMatch,
  matchPublicationAuthors,
  parseAuthorQuery,
  type PublicationAuthorMatch,
} from "@/lib/author-search";
import { datasetHref } from "@/lib/dataset-format";
import { useFitToViewport } from "@/lib/use-fit-to-viewport";
import type { PublicationEntry } from "@/pages/api/publications";
import { ERROR_TEXT } from "@/lib/palette";
import styles from "./publications.module.css";

const TITLE_CASE_RE = /\w\S*/g;

function titleCase(s: string): string {
  return s.replace(TITLE_CASE_RE, (t) => t.charAt(0).toUpperCase() + t.slice(1));
}

// "Homo sapiens (organoids)" → "homo sapiens" (lowercase, paren-stripped, trimmed).
function normalizeOrganism(raw: string): string {
  return raw.replace(/\s*\(.*$/u, "").trim().toLowerCase();
}

export default function PublicationsPage() {
  const router = useRouter();
  const [publications, setPublications] = useState<PublicationEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [assayTypeLabels, setAssayTypeLabels] = useState<Record<string, string>>({});

  const [authorQuery, setAuthorQuery] = useState("");
  const [yearFilter, setYearFilter] = useState<Set<number>>(new Set());
  const [organismFilter, setOrganismFilter] = useState<Set<string>>(new Set());
  const [assayFilter, setAssayFilter] = useState<Set<string>>(new Set());
  const [fundingFilter, setFundingFilter] = useState<"any" | "funded" | "not_funded">(
    "any",
  );

  useEffect(() => {
    let cancelled = false;
    fetch("/api/publications")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data) => {
        if (!cancelled) {
          setPublications(data.publications || []);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(e.message || "Failed to load");
          setLoading(false);
        }
      });
    fetch("/api/assay-types")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data) setAssayTypeLabels(data.assayTypes ?? {});
      })
      .catch(() => {
        // non-critical
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Honor #pub-<doi> URL fragment after content loads.
  useEffect(() => {
    if (loading) return;
    if (typeof window === "undefined") return;
    const hash = window.location.hash;
    if (!hash) return;
    const id = hash.slice(1);
    requestAnimationFrame(() => {
      const el = document.getElementById(id);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, [loading]);

  // Build facet options from the data.
  const yearOptions = useMemo(() => {
    const counts = new Map<number, number>();
    for (const p of publications) {
      if (p.year != null) counts.set(p.year, (counts.get(p.year) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([year, count]) => ({ year, count }))
      .sort((a, b) => b.year - a.year);
  }, [publications]);

  const organismOptions = useMemo(() => {
    const counts = new Map<string, { display: string; count: number }>();
    for (const p of publications) {
      const seen = new Set<string>();
      for (const o of p.organisms) {
        const key = normalizeOrganism(o);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const prev = counts.get(key);
        if (prev) prev.count += 1;
        else counts.set(key, { display: titleCase(key), count: 1 });
      }
    }
    return Array.from(counts.entries())
      .map(([key, { display, count }]) => ({ key, display, count }))
      .sort((a, b) => a.display.localeCompare(b.display));
  }, [publications]);

  const assayOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of publications) {
      for (const a of p.assays) counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([key, count]) => ({
        key,
        display: assayTypeLabels[key] ?? titleCase(key),
        count,
      }))
      .sort((a, b) => a.display.localeCompare(b.display));
  }, [publications, assayTypeLabels]);

  const fundedCount = useMemo(
    () => publications.filter((p) => p.sspsygeneGrants.length > 0).length,
    [publications],
  );

  const filtered = useMemo(() => {
    const trimmedAuthor = authorQuery.trim();
    const parsedQuery = trimmedAuthor ? parseAuthorQuery(trimmedAuthor) : null;
    const results: Array<{
      pub: PublicationEntry;
      match: PublicationAuthorMatch | null;
      originalIndex: number;
    }> = [];

    for (let i = 0; i < publications.length; i++) {
      const p = publications[i];
      let authorMatch: PublicationAuthorMatch | null = null;
      if (parsedQuery) {
        authorMatch = matchPublicationAuthors(p, parsedQuery);
        if (!authorMatch) continue;
      }
      if (yearFilter.size > 0 && (p.year == null || !yearFilter.has(p.year))) {
        continue;
      }
      if (organismFilter.size > 0) {
        const orgKeys = new Set(p.organisms.map(normalizeOrganism));
        let any = false;
        for (const k of organismFilter) {
          if (orgKeys.has(k)) {
            any = true;
            break;
          }
        }
        if (!any) continue;
      }
      if (assayFilter.size > 0) {
        if (!p.assays.some((a) => assayFilter.has(a))) continue;
      }
      if (fundingFilter === "funded" && p.sspsygeneGrants.length === 0)
        continue;
      if (fundingFilter === "not_funded" && p.sspsygeneGrants.length > 0)
        continue;
      results.push({ pub: p, match: authorMatch, originalIndex: i });
    }

    if (parsedQuery) {
      results.sort((a, b) => {
        const rankDiff = compareAuthorMatches(a.match!, b.match!);
        return rankDiff !== 0 ? rankDiff : a.originalIndex - b.originalIndex;
      });
    }

    return results;
  }, [
    publications,
    authorQuery,
    yearFilter,
    organismFilter,
    assayFilter,
    fundingFilter,
  ]);

  const toggleSetValue = <T,>(set: Set<T>, value: T): Set<T> => {
    const next = new Set(set);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return next;
  };

  const facetsActive =
    authorQuery.trim().length > 0 ||
    yearFilter.size > 0 ||
    organismFilter.size > 0 ||
    assayFilter.size > 0 ||
    fundingFilter !== "any";

  // Keep the filter sidebar inside the viewport at every scroll position — see
  // useFitToViewport for why the static max-height wasn't enough.
  const facetsRef = useRef<HTMLElement>(null);
  useFitToViewport(facetsRef);

  const clearAllFilters = () => {
    setAuthorQuery("");
    setYearFilter(new Set());
    setOrganismFilter(new Set());
    setAssayFilter(new Set());
    setFundingFilter("any");
  };

  const goToDataset = (dataset: Dataset) => {
    router.push(datasetHref(dataset, "open"));
  };

  return (
    <PageLayout title="Publications & Datasets — SSPsyGene">
      <h1 className={styles.title}>Publications &amp; Datasets</h1>
      <p className={styles.intro}>
        Papers contributing data to the SSPsyGene knowledge base, with their
        source datasets shown beneath each publication. Filter by author,
        SSPsyGene funding, year, organism, or experiment type. Click a dataset
        to expand its metadata, or jump straight to its full data table.
      </p>

      <div className={styles.layout}>
        <aside
          ref={facetsRef}
          className={`pubs-facets scroll-panel ${styles.pubsFacets}`}
        >
          <PillLegend
            dimensions={[
              "species",
              "modelSystem",
              "experiment",
              "region",
              "stage",
            ]}
            status
            style={{ marginBottom: 14 }}
          />
          <div className={styles.facetGroup}>
            <label htmlFor="pubs-author" className={styles.authorLabel}>
              Author
            </label>
            <input
              id="pubs-author"
              type="search"
              value={authorQuery}
              onChange={(e) => setAuthorQuery(e.target.value)}
              placeholder="Search any author"
              className={styles.authorInput}
            />
          </div>

          <div className={styles.facetGroup}>
            <div className={styles.facetHeading}>SSPsyGene-funded</div>
            {(["any", "funded", "not_funded"] as const).map((opt) => (
              <label key={opt} className={styles.facetOption}>
                <input
                  type="radio"
                  name="pubs-funding"
                  checked={fundingFilter === opt}
                  onChange={() => setFundingFilter(opt)}
                />
                <span>
                  {opt === "any"
                    ? `Any (${publications.length})`
                    : opt === "funded"
                      ? `Yes (${fundedCount})`
                      : `No (${publications.length - fundedCount})`}
                </span>
              </label>
            ))}
          </div>

          <div className={styles.facetGroup}>
            <div className={styles.facetHeading}>Year</div>
            {yearOptions.length === 0 ? (
              <div style={{ color: "#6b7280" }}>—</div>
            ) : (
              yearOptions.map((y) => (
                <label key={y.year} className={styles.facetOption}>
                  <input
                    type="checkbox"
                    checked={yearFilter.has(y.year)}
                    onChange={() =>
                      setYearFilter((s) => toggleSetValue(s, y.year))
                    }
                  />
                  <span style={{ flex: 1 }}>{y.year}</span>
                  <span className={styles.facetCount}>{y.count}</span>
                </label>
              ))
            )}
          </div>

          <div className={styles.facetGroup}>
            <div className={styles.facetHeading}>Organism</div>
            {organismOptions.length === 0 ? (
              <div style={{ color: "#6b7280" }}>—</div>
            ) : (
              organismOptions.map((opt) => (
                <label key={opt.key} className={styles.facetOption}>
                  <input
                    type="checkbox"
                    checked={organismFilter.has(opt.key)}
                    onChange={() =>
                      setOrganismFilter((s) => toggleSetValue(s, opt.key))
                    }
                  />
                  <span style={{ flex: 1 }}>{opt.display}</span>
                  <span className={styles.facetCount}>{opt.count}</span>
                </label>
              ))
            )}
          </div>

          <div>
            <div className={styles.facetHeading}>Experiment / assay</div>
            {assayOptions.length === 0 ? (
              <div style={{ color: "#6b7280" }}>—</div>
            ) : (
              assayOptions.map((a) => (
                <label key={a.key} className={styles.facetOption}>
                  <input
                    type="checkbox"
                    checked={assayFilter.has(a.key)}
                    onChange={() =>
                      setAssayFilter((s) => toggleSetValue(s, a.key))
                    }
                  />
                  <span style={{ flex: 1 }}>{a.display}</span>
                  <span className={styles.facetCount}>{a.count}</span>
                </label>
              ))
            )}
          </div>

          {facetsActive && (
            <button
              type="button"
              onClick={clearAllFilters}
              className={styles.clearBtn}
            >
              Clear filters
            </button>
          )}
        </aside>

        <section className={styles.resultsCol}>
          {loading ? (
            <div style={{ color: "#6b7280" }}>Loading publications…</div>
          ) : error ? (
            <div style={{ color: ERROR_TEXT }}>Failed to load: {error}</div>
          ) : (
            <>
              {/* Shown filtered or not — the count alone left the ordering
                  unexplained, and the list is neither alphabetical by title
                  nor grouped by dataset, so readers assumed it was arbitrary.
                  The order is whatever /api/publications returns: year
                  DESC, then first author ASC — the SQL ORDER BY, re-applied
                  after link-only papers (#242) are merged in. Keep this
                  sentence in sync with that ordering. */}
              <div className={styles.countSummary}>
                {`Showing ${filtered.length} of ${publications.length} `}
                {publications.length === 1 ? "publication" : "publications"}
                {authorQuery.trim()
                  ? " — sorted by author match, then by year (newest first)"
                  : " — sorted by year (newest first), then by first author"}
              </div>
              {filtered.length === 0 ? (
                <div style={{ color: "#6b7280", padding: "12px 0" }}>
                  No publications match the current filters.
                </div>
              ) : (
                <div className={styles.cardsList}>
                  {filtered.map(({ pub, match }) => (
                    <PublicationCard
                      key={pub.doi}
                      pub={pub}
                      assayTypeLabels={assayTypeLabels}
                      authorQuery={highlightQueryForMatch(authorQuery, match)}
                      onOpenDataset={goToDataset}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </PageLayout>
  );
}
