import { useEffect, useState } from "react";
import Link from "next/link";
import PageLayout from "@/components/PageLayout";
import Pagination from "@/components/Pagination";
import { SearchSuggestion } from "@/state/SearchSuggestion";
import { ERROR_TEXT, TEXT } from "@/lib/palette";
import styles from "./all-genes.module.css";

type ApiResponse = {
  genes: SearchSuggestion[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  query: string;
};

type SortableColumn = "human_symbol" | "num_datasets";

export default function AllGenes() {
  const [genes, setGenes] = useState<SearchSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [debounced, setDebounced] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [sortBy, setSortBy] = useState<SortableColumn>("num_datasets");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  const handleSort = (col: SortableColumn) => {
    if (col === sortBy) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir(col === "num_datasets" ? "desc" : "asc");
    }
    setPage(1);
  };

  // Debounce the search term
  useEffect(() => {
    const id = setTimeout(() => setDebounced(searchTerm), 500);
    return () => clearTimeout(id);
  }, [searchTerm]);

  // Reset to first page when search changes
  useEffect(() => {
    setPage(1);
  }, [debounced]);

  // Fetch when page or search changes
  useEffect(() => {
    const controller = new AbortController();
    const fetchGenes = async () => {
      setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams();
        params.set("page", String(page));
        params.set("pageSize", String(pageSize));
        params.set("sortBy", sortBy);
        params.set("sortDir", sortDir);
        if (debounced.trim().length >= 2) params.set("q", debounced.trim());
        const res = await fetch(`/api/all-genes?${params.toString()}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`Failed: ${res.status}`);
        const data: ApiResponse = await res.json();
        setGenes(data.genes);
        setTotal(data.total);
        setTotalPages(data.totalPages);
      } catch (e: unknown) {
        if (
          !(e && typeof e === "object" && "name" in e && e.name === "AbortError")
        ) {
          setError(e instanceof Error ? e.message : "Failed to load genes");
        }
      } finally {
        setLoading(false);
      }
    };
    fetchGenes();
    return () => controller.abort();
  }, [page, pageSize, debounced, sortBy, sortDir]);

  return (
    <PageLayout
      title="All Genes — SSPsyGene"
      mainStyle={{ padding: "32px 16px" }}
    >
      <h1 className={styles.title}>All Genes</h1>
      <p className={styles.subtitle}>
        Browse gene suggestions and related symbols/synonyms with dataset counts
      </p>

      <div className={styles.searchWrap}>
        <input
          type="text"
          aria-label="Search genes, symbols, or synonyms"
          placeholder="Search genes, symbols, or synonyms..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className={styles.searchInput}
        />
        {loading && <div className={styles.loadingMsg}>Loading…</div>}
        {error && (
          <div style={{ color: ERROR_TEXT, marginTop: 8 }}>{error}</div>
        )}
      </div>

      {!loading && !error && (
        <>
          <div className={styles.tableCard}>
            <div role="table" aria-label="All genes" className={styles.tableInner}>
              <div role="rowgroup">
                <div role="row" className={styles.headerRow}>
                  <div
                    role="columnheader"
                    aria-sort={
                      sortBy === "human_symbol"
                        ? sortDir === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                  >
                    <button
                      type="button"
                      onClick={() => handleSort("human_symbol")}
                      className={`${styles.sortBtn} ${sortBy === "human_symbol" ? styles.sortBtnActive : ""}`}
                    >
                      Human symbol
                      <span
                        aria-hidden="true"
                        style={{
                          fontSize: sortBy === "human_symbol" ? 12 : 18,
                          marginLeft: 4,
                          color:
                            sortBy === "human_symbol"
                              ? "#1f2937"
                              : TEXT.muted,
                        }}
                      >
                        {sortBy === "human_symbol"
                          ? sortDir === "asc"
                            ? " \u25B2"
                            : " \u25BC"
                          : " \u21C5"}
                      </span>
                    </button>
                  </div>
                  <div role="columnheader">Mouse symbols</div>
                  <div role="columnheader">Human synonyms</div>
                  <div role="columnheader">Mouse synonyms</div>
                  <div
                    role="columnheader"
                    aria-sort={
                      sortBy === "num_datasets"
                        ? sortDir === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                    }
                    style={{ textAlign: "right" }}
                  >
                    <button
                      type="button"
                      onClick={() => handleSort("num_datasets")}
                      className={`${styles.sortBtn} ${sortBy === "num_datasets" ? styles.sortBtnActive : ""}`}
                    >
                      Datasets
                      <span
                        aria-hidden="true"
                        style={{
                          fontSize: sortBy === "num_datasets" ? 12 : 18,
                          marginLeft: 4,
                          color:
                            sortBy === "num_datasets"
                              ? "#1f2937"
                              : TEXT.muted,
                        }}
                      >
                        {sortBy === "num_datasets"
                          ? sortDir === "asc"
                            ? " \u25B2"
                            : " \u25BC"
                          : " \u21C5"}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              <div role="rowgroup" className={styles.rowsBody}>
                {genes.length === 0 ? (
                  <div role="row">
                    <div role="cell" className={styles.emptyCell}>
                      No genes found
                    </div>
                  </div>
                ) : (
                  genes.map((sug, idx) => {
                    const selectedParam =
                      sug.humanSymbol ||
                      (sug.mouseSymbols && sug.mouseSymbols[0]) ||
                      "";
                    return (
                      <div
                        key={`${sug.centralGeneId}-${idx}`}
                        role="row"
                        className={styles.row}
                      >
                        <div role="cell" className={styles.symbolCell}>
                          {selectedParam ? (
                            <Link
                              href={`/?target=${encodeURIComponent(selectedParam)}`}
                              className={styles.symbolLink}
                            >
                              <div>{sug.humanSymbol ?? "—"}</div>
                            </Link>
                          ) : (
                            <div>{sug.humanSymbol ?? "—"}</div>
                          )}
                        </div>
                        <div role="cell" className={styles.mutedCell}>
                          {sug.mouseSymbols && sug.mouseSymbols.length
                            ? sug.mouseSymbols.join(", ")
                            : "—"}
                        </div>
                        <div role="cell" className={styles.mutedCell}>
                          {sug.humanSynonyms && sug.humanSynonyms.length
                            ? sug.humanSynonyms.join(", ")
                            : "—"}
                        </div>
                        <div role="cell" className={styles.mutedCell}>
                          {sug.mouseSynonyms && sug.mouseSynonyms.length
                            ? sug.mouseSynonyms.join(", ")
                            : "—"}
                        </div>
                        <div role="cell" className={styles.countCell}>
                          {sug.datasetCount}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          <div className={styles.pagerWrap}>
            <Pagination
              page={page}
              totalPages={totalPages}
              pageSize={pageSize}
              pageSizeId="all-genes-page-size"
              loading={loading}
              showWhenSinglePage
              showControlsWhenSinglePage
              summary={`Showing page ${page} of ${totalPages} · ${total} total genes`}
              onPageChange={(nextPage) => setPage(nextPage)}
              onPageSizeChange={(nextSize) => {
                setPageSize(nextSize);
                setPage(1);
              }}
            />
          </div>
        </>
      )}
    </PageLayout>
  );
}
