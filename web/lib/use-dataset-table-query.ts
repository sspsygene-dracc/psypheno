import { useEffect, useRef, useState } from "react";
import type { SortMode } from "@/components/DataTable";
import type { DatasetLink } from "@/lib/links";

export type DatasetData = {
  tableName: string;
  shortLabel: string | null;
  mediumLabel: string | null;
  longLabel: string | null;
  description: string | null;
  organism: string | null;
  source: string | null;
  links: DatasetLink[];
  categories: string[];
  assay: string[];
  fieldLabels: Record<string, string> | null;
  columnLabels: Record<string, string> | null;
  publication: {
    firstAuthor: string | null;
    lastAuthor: string | null;
    year: number | null;
    journal: string | null;
    doi: string | null;
    pmid: string | null;
  } | null;
  displayColumns: string[];
  scalarColumns?: string[];
  geneColumns?: string[];
  perturbedGeneColumns?: string[];
  pvalueColumn?: string | null;
  fdrColumn?: string | null;
  rows: Record<string, unknown>[];
  totalRows?: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
  // The sort the API actually applied — the requested one, or the default
  // FDR/p-value ascending when none was requested.
  sortBy?: string | null;
  sortMode?: SortMode;
};

export type UseDatasetTableQueryResult = {
  datasetData: DatasetData | null;
  loadingData: boolean;
  loadingPage: boolean;
  tableError: string | null;
  sortBy: string | null;
  sortMode: SortMode;
  columnFilters: Record<string, string>;
  fetchPage: (
    page: number,
    overrideSortBy?: string | null,
    overrideSortMode?: SortMode,
    overrideFilters?: Record<string, string>,
  ) => Promise<void>;
  handleSort: (col: string, mode: SortMode) => void;
  handleColumnFilterChange: (col: string, value: string) => void;
};

export function useDatasetTableQuery(
  selectedDataset: string | null,
): UseDatasetTableQueryResult {
  const [datasetData, setDatasetData] = useState<DatasetData | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [loadingPage, setLoadingPage] = useState(false);
  const [tableError, setTableError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>("none");
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({});

  const pageAbort = useRef<AbortController | null>(null);
  const filterDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Mirror the sort the API reports it applied, so the column header shows
  // the default FDR/p-value sort (and "none" after cycling snaps back to it).
  const adoptEffectiveSort = (data: DatasetData) => {
    if (data.sortMode === undefined) return;
    setSortBy(data.sortBy ?? null);
    setSortMode(data.sortMode);
  };

  // Reset sort + filters when dataset changes
  useEffect(() => {
    setSortBy(null);
    setSortMode("none");
    setColumnFilters({});
  }, [selectedDataset]);

  useEffect(() => {
    // Switching datasets supersedes any in-flight page/sort/filter fetch and
    // pending filter debounce for the previous dataset.
    pageAbort.current?.abort();
    pageAbort.current = null;
    setLoadingPage(false);
    if (filterDebounce.current) {
      clearTimeout(filterDebounce.current);
      filterDebounce.current = null;
    }
    if (!selectedDataset) {
      setDatasetData(null);
      setLoadingData(false);
      setTableError(null);
      return;
    }

    // Ignore this response if the user has picked another dataset meanwhile,
    // so a slow earlier dataset can't overwrite the newer one's rows or sort.
    const controller = new AbortController();
    let cancelled = false;
    const fetchDatasetData = async () => {
      setLoadingData(true);
      setTableError(null);
      try {
        const res = await fetch(
          `/api/dataset-data?tableName=${encodeURIComponent(selectedDataset)}`,
          { signal: controller.signal },
        );
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        const data = (await res.json()) as DatasetData;
        if (cancelled) return;
        setDatasetData(data);
        adoptEffectiveSort(data);
      } catch (e: unknown) {
        if (cancelled) return;
        setTableError(
          e instanceof Error ? e.message : "Failed to load dataset data",
        );
      } finally {
        if (!cancelled) setLoadingData(false);
      }
    };
    fetchDatasetData().then(() => {
      if (cancelled) return;
      requestAnimationFrame(() => {
        document
          .getElementById("dataset-table-top")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
    return () => {
      cancelled = true;
      controller.abort();
      if (filterDebounce.current) {
        clearTimeout(filterDebounce.current);
        filterDebounce.current = null;
      }
    };
  }, [selectedDataset]);

  const buildFetchUrl = (
    page: number,
    overrideSortBy?: string | null,
    overrideSortMode?: SortMode,
    overrideFilters?: Record<string, string>,
  ) => {
    if (!selectedDataset) return "";
    const params = new URLSearchParams();
    params.set("tableName", selectedDataset);
    params.set("page", String(page));
    const sb = overrideSortBy !== undefined ? overrideSortBy : sortBy;
    const sm = overrideSortMode !== undefined ? overrideSortMode : sortMode;
    if (sb && sm && sm !== "none") {
      params.set("sortBy", sb);
      params.set("sortMode", sm);
    }
    const f = overrideFilters !== undefined ? overrideFilters : columnFilters;
    const active: Record<string, string> = {};
    for (const [k, v] of Object.entries(f)) {
      if (v && v.trim()) active[k] = v;
    }
    if (Object.keys(active).length > 0) {
      params.set("filters", JSON.stringify(active));
    }
    return `/api/dataset-data?${params.toString()}`;
  };

  const fetchPage = async (
    page: number,
    overrideSortBy?: string | null,
    overrideSortMode?: SortMode,
    overrideFilters?: Record<string, string>,
  ) => {
    if (!selectedDataset) return;
    pageAbort.current?.abort();
    const controller = new AbortController();
    pageAbort.current = controller;
    setLoadingPage(true);
    setTableError(null);
    try {
      const url = buildFetchUrl(
        page,
        overrideSortBy,
        overrideSortMode,
        overrideFilters,
      );
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`Failed: ${res.status}`);
      const data = (await res.json()) as DatasetData;
      if (controller.signal.aborted) return;
      setDatasetData(data);
      adoptEffectiveSort(data);
    } catch (e: unknown) {
      if (controller.signal.aborted) return;
      setTableError(e instanceof Error ? e.message : "Failed to load page");
    } finally {
      // An aborted fetch's replacement is still in flight; leave the flag on.
      if (pageAbort.current === controller) setLoadingPage(false);
    }
  };

  const handleSort = (col: string, mode: SortMode) => {
    const newSortBy = mode === "none" ? null : col;
    setSortBy(newSortBy);
    setSortMode(mode);
    void fetchPage(1, newSortBy, mode);
  };

  const handleColumnFilterChange = (col: string, value: string) => {
    setColumnFilters((prev) => {
      const next = { ...prev };
      if (value) next[col] = value;
      else delete next[col];
      if (filterDebounce.current) clearTimeout(filterDebounce.current);
      filterDebounce.current = setTimeout(() => {
        void fetchPage(1, undefined, undefined, next);
      }, 300);
      return next;
    });
  };

  return {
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
  };
}
