import { useId, type ReactNode } from "react";
import styles from "./Pagination.module.css";

const DEFAULT_PAGE_SIZE_OPTIONS = [25, 50, 100, 200] as const;

export type PaginationProps = {
  page: number;
  totalPages: number;
  total?: number;
  pageSize?: number;
  pageSizeOptions?: readonly number[];
  onPageSizeChange?: (pageSize: number) => void;
  pageSizeId?: string;
  pageSizeLabel?: string;
  loading?: boolean;
  disabled?: boolean;
  onPageChange: (page: number) => void;
  /**
   * Custom summary label or element. Pass `null` to hide the summary.
   * When omitted, renders `Page X of Y` (plus ` (Z total)` when `total` is provided).
   */
  summary?: ReactNode;
  ariaLabel?: string;
  /** Render the bar even when `totalPages <= 1` and no summary/pageSize is given. */
  showWhenSinglePage?: boolean;
  /** Show Prev/Next buttons even when `totalPages <= 1`. */
  showControlsWhenSinglePage?: boolean;
  /** Visual style: `"inline"` (default) or `"bar"` (bordered card footer). */
  variant?: "inline" | "bar";
  className?: string;
};

type PageEntry =
  | { type: "page"; page: number; key: string }
  | { type: "ellipsis"; key: string };

export function buildPageEntries(
  currentPage: number,
  totalPages: number,
): PageEntry[] {
  if (totalPages <= 1) return [];
  const entries: PageEntry[] = [];

  entries.push({ type: "page", page: 1, key: "pg-1" });
  if (totalPages >= 2) {
    entries.push({ type: "page", page: 2, key: "pg-2" });
  }

  const surround: number[] = [];
  for (let p = currentPage - 2; p <= currentPage + 2; p++) {
    if (p >= 1 && p <= totalPages && p !== 1 && p !== 2 && p !== totalPages) {
      surround.push(p);
    }
  }

  if (surround.length > 0 && Math.min(...surround) > 3) {
    entries.push({ type: "ellipsis", key: "pg-ell-1" });
  }
  for (const pnum of surround) {
    entries.push({ type: "page", page: pnum, key: `pg-${pnum}` });
  }
  if (surround.length > 0 && Math.max(...surround) < totalPages - 1) {
    entries.push({ type: "ellipsis", key: "pg-ell-2" });
  }

  if (totalPages > 2) {
    entries.push({ type: "page", page: totalPages, key: "pg-last" });
  }
  return entries;
}

export default function Pagination({
  page,
  totalPages,
  total,
  pageSize,
  pageSizeOptions = DEFAULT_PAGE_SIZE_OPTIONS,
  onPageSizeChange,
  pageSizeId,
  pageSizeLabel = "Rows per page",
  loading = false,
  disabled = false,
  onPageChange,
  summary,
  ariaLabel = "Pagination",
  showWhenSinglePage = false,
  showControlsWhenSinglePage = false,
  variant = "inline",
  className,
}: PaginationProps) {
  const generatedId = useId();
  const selectId = pageSizeId ?? generatedId;

  const safeTotalPages = Math.max(1, totalPages);
  const safePage = Math.min(Math.max(1, page), safeTotalPages);
  const hasMultiplePages = safeTotalPages > 1;
  const showControls = hasMultiplePages || showControlsWhenSinglePage;
  const hasPageSize = onPageSizeChange !== undefined && pageSize !== undefined;
  const hasExplicitSummary = summary !== undefined && summary !== null;

  if (
    !hasMultiplePages &&
    !showWhenSinglePage &&
    !showControlsWhenSinglePage &&
    !hasExplicitSummary &&
    !hasPageSize
  ) {
    return null;
  }

  const isBusy = loading || disabled;
  const pageEntries = buildPageEntries(safePage, safeTotalPages);

  let summaryContent: ReactNode = null;
  if (summary !== null) {
    if (summary !== undefined) {
      summaryContent = summary;
    } else if (total !== undefined) {
      summaryContent = `Page ${safePage} of ${safeTotalPages} (${total.toLocaleString()} total)`;
    } else {
      summaryContent = `Page ${safePage} of ${safeTotalPages}`;
    }
  }

  const rootClassName = [
    styles.root,
    variant === "bar" ? styles.bar : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <nav aria-label={ariaLabel} className={rootClassName}>
      {summaryContent !== null ? (
        <div className={styles.summary}>{summaryContent}</div>
      ) : null}

      {showControls ? (
        <div className={styles.controls}>
          <button
            type="button"
            className={styles.navButton}
            disabled={isBusy || safePage <= 1}
            onClick={() => onPageChange(Math.max(1, safePage - 1))}
          >
            Prev
          </button>
          {/* E2E tests locate the last page button via preceding-sibling::div[1]//button[last()] from Next */}
          <div className={styles.pages}>
            {pageEntries.map((entry) => {
              if (entry.type === "ellipsis") {
                return (
                  <span
                    key={entry.key}
                    aria-hidden="true"
                    className={styles.ellipsis}
                  >
                    &hellip;
                  </span>
                );
              }
              const isActive = entry.page === safePage;
              const isBtnDisabled =
                isBusy || entry.page < 1 || entry.page > safeTotalPages;
              return (
                <button
                  key={entry.key}
                  type="button"
                  disabled={isBtnDisabled}
                  aria-current={isActive ? "page" : undefined}
                  className={[
                    styles.pageButton,
                    isActive ? styles.pageButtonActive : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onClick={() => {
                    if (!isBtnDisabled && !isActive) {
                      onPageChange(entry.page);
                    }
                  }}
                >
                  {entry.page}
                </button>
              );
            })}
          </div>
          <button
            type="button"
            className={styles.navButton}
            disabled={isBusy || safePage >= safeTotalPages}
            onClick={() => onPageChange(Math.min(safeTotalPages, safePage + 1))}
          >
            Next
          </button>
        </div>
      ) : null}

      {hasPageSize ? (
        <div className={styles.pageSize}>
          <label htmlFor={selectId} className={styles.pageSizeLabel}>
            {pageSizeLabel}
          </label>
          <select
            id={selectId}
            className={styles.pageSizeSelect}
            value={pageSize}
            disabled={isBusy}
            onChange={(e) => onPageSizeChange(parseInt(e.target.value, 10))}
          >
            {pageSizeOptions.map((opt) => (
              <option key={opt} value={opt}>
                {opt}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </nav>
  );
}
