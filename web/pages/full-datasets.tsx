import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/router";
import type { Dataset } from "@/components/DatasetItem";
import PageLayout from "@/components/PageLayout";
import DatasetFilters, {
  datasetMatchesFilters,
  NO_TAG_FILTERS,
  type TagFilters,
} from "@/components/full-datasets/DatasetFilters";
import DatasetPicker from "@/components/full-datasets/DatasetPicker";
import DatasetTableCard from "@/components/full-datasets/DatasetTableCard";
import { slugFromLabel } from "@/lib/dataset-format";
import { parseRegionFilterParam } from "@/lib/dataset-tags";
import { ERROR_TEXT } from "@/lib/palette";
import { useDatasetTableQuery } from "@/lib/use-dataset-table-query";
import styles from "./full-datasets.module.css";

function normalizeSlug(s: string): string {
  return s.replace(/[\s_]+/g, "_").toLowerCase();
}

export default function FullDatasets() {
  const router = useRouter();
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedDataset, setSelectedDataset] = useState<string | null>(null);
  const [tagFilters, setTagFilters] = useState<TagFilters>(NO_TAG_FILTERS);

  const filteredDatasets = useMemo(
    () => datasets.filter((d) => datasetMatchesFilters(d, tagFilters)),
    [datasets, tagFilters],
  );

  const {
    datasetData,
    loadingData,
    loadingPage,
    tableError,
    sortBy,
    sortMode,
    columnFilters,
    fetchPage,
    handleSort,
    handleColumnFilterChange,
  } = useDatasetTableQuery(selectedDataset);

  const error = listError ?? tableError;

  const hydratedFromQuery = useRef(false);
  // State twin of hydratedFromQuery for the URL-sync effect. The sync effect
  // runs in the same commit as the hydration effect, before the hydrated
  // selection has landed, and would rewrite the URL from the stale (empty)
  // state, dropping ?select= / ?region=. As state, this only turns true on
  // the next render, together with the hydrated selection.
  const [urlSyncReady, setUrlSyncReady] = useState(false);

  useEffect(() => {
    const fetchDatasets = async () => {
      try {
        const res = await fetch("/api/full-datasets");
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        const data = await res.json();
        setDatasets(data.datasets);
      } catch (e: unknown) {
        setListError(
          e instanceof Error ? e.message : "Failed to load datasets",
        );
      } finally {
        setLoading(false);
      }
    };
    void fetchDatasets();
  }, []);

  // ?region=<Region filter value> (e.g. from /regions) presets the Region
  // filter; hydrated as soon as the router is ready so the filter doesn't
  // flash "All regions" while the dataset list loads.
  const regionHydrated = useRef(false);
  useEffect(() => {
    if (!router.isReady || regionHydrated.current) return;
    regionHydrated.current = true;
    const region = parseRegionFilterParam(router.query.region);
    if (region) setTagFilters((f) => ({ ...f, region }));
  }, [router.isReady, router.query.region]);

  // Hydrate selected dataset from ?select= or ?open= URL param once datasets
  // are loaded. Both params have the same effect: select the dataset and
  // show its full data table.
  useEffect(() => {
    if (!router.isReady || hydratedFromQuery.current || loading) return;
    hydratedFromQuery.current = true;
    setUrlSyncReady(true);
    const openParam = router.query.open;
    const selectParam = router.query.select;
    const param =
      typeof openParam === "string"
        ? openParam
        : typeof selectParam === "string"
          ? selectParam
          : null;
    if (param === null) return;
    const normalized = normalizeSlug(param);
    const match = datasets.find(
      (d) =>
        (d.short_label && normalizeSlug(d.short_label) === normalized) ||
        normalizeSlug(d.table_name) === normalized,
    );
    if (match) setSelectedDataset(match.table_name);
  }, [router.isReady, router.query.open, router.query.select, loading, datasets]);

  // Keep the URL in sync with the selected dataset (?select=) and the Region
  // filter (?region=, so a /regions link survives selecting a dataset).
  useEffect(() => {
    if (!router.isReady || !urlSyncReady) return;
    const ds = datasets.find((d) => d.table_name === selectedDataset);
    const slug = ds
      ? ds.short_label
        ? slugFromLabel(ds.short_label)
        : ds.table_name
      : null;
    const next: Record<string, string> = {};
    if (slug) next.select = slug;
    if (tagFilters.region) next.region = tagFilters.region;
    const q = router.query;
    const inSync =
      q.select === next.select &&
      q.region === next.region &&
      q.open === undefined;
    if (!inSync) {
      void router.replace(
        { pathname: router.pathname, query: next },
        undefined,
        { shallow: true },
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDataset, datasets, router.isReady, urlSyncReady, tagFilters.region]);

  const selectedDatasetMeta = useMemo(
    () => datasets.find((d) => d.table_name === selectedDataset) ?? null,
    [datasets, selectedDataset],
  );

  return (
    <PageLayout
      title="Full datasets — SSPsyGene"
      mainStyle={{ padding: "32px 16px" }}
    >
      <h1 className={styles.title}>Full datasets</h1>
      <p className={styles.intro}>
        Pick a dataset to view its full row-level data with sorting, filtering,
        and pagination. To browse and filter datasets by author, year, organism,
        assay, or SSPsyGene funding, see the{" "}
        <Link href="/publications" className={styles.inlineLink}>
          Publications page
        </Link>
        .
      </p>

      {loading && <div className={styles.loadingNotice}>Loading datasets...</div>}

      {error && (
        <div className={styles.errorNotice} style={{ color: ERROR_TEXT }}>
          {error}
        </div>
      )}

      {/* Gate on the dataset list, not on `error`: a failed table fetch
          must leave the picker up so another dataset can be chosen. */}
      {!loading && datasets.length > 0 && (
        <DatasetFilters
          datasets={datasets}
          filters={tagFilters}
          onChange={setTagFilters}
          matchCount={filteredDatasets.length}
        />
      )}

      {!loading && datasets.length > 0 && (
        <DatasetPicker
          datasets={filteredDatasets}
          selectedTableName={selectedDataset}
          selectedDataset={selectedDatasetMeta}
          onSelect={setSelectedDataset}
        />
      )}

      {!loading && !error && selectedDataset && (
        <DatasetTableCard
          selectedDataset={selectedDataset}
          datasetMeta={selectedDatasetMeta}
          datasetData={datasetData}
          loadingData={loadingData}
          loadingPage={loadingPage}
          sortBy={sortBy}
          sortMode={sortMode}
          columnFilters={columnFilters}
          onSort={handleSort}
          onColumnFilterChange={handleColumnFilterChange}
          onPageChange={(p) => {
            void fetchPage(p);
          }}
        />
      )}
    </PageLayout>
  );
}
