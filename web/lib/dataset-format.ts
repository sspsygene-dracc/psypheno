export type DatasetNameFields = {
  table_name?: string;
  tableName?: string;
  short_label?: string | null;
  shortLabel?: string | null;
  medium_label?: string | null;
  mediumLabel?: string | null;
};

export type DatasetSlugFields = {
  table_name?: string;
  tableName?: string;
  short_label?: string | null;
  shortLabel?: string | null;
};

/**
 * Human-readable dataset/table display name: prefers `mediumLabel` when
 * present, otherwise title-cases `tableName` with underscores replaced by
 * spaces.
 */
export function formatTableName(
  tableName: string,
  mediumLabel?: string | null,
): string {
  if (mediumLabel != null && mediumLabel !== "") {
    return mediumLabel;
  }
  return tableName
    .replace(/_/g, " ")
    .replace(/\w\S*/g, (txt) => txt.charAt(0).toUpperCase() + txt.slice(1));
}

/**
 * Preferred dataset label for cards/pickers:
 * `medium_label` -> `short_label` -> `table_name` (supports both snake_case
 * and camelCase dataset shapes).
 */
export function datasetLabel(dataset: DatasetNameFields): string {
  const medium = dataset.medium_label ?? dataset.mediumLabel;
  if (medium != null && medium !== "") return medium;
  const short = dataset.short_label ?? dataset.shortLabel;
  if (short != null && short !== "") return short;
  return dataset.table_name ?? dataset.tableName ?? "";
}

/** Convert a dataset short label to its URL query slug (` ` -> `_`). */
export function slugFromLabel(label: string): string {
  return label.replace(/\s+/g, "_");
}

/** Canonical link to `/full-datasets` for a dataset record. */
export function datasetHref(
  dataset: DatasetSlugFields,
  param: "select" | "open" = "select",
): string {
  const shortLabel = dataset.short_label ?? dataset.shortLabel;
  const tableName = dataset.table_name ?? dataset.tableName ?? "";
  const slug =
    shortLabel != null && shortLabel !== ""
      ? slugFromLabel(shortLabel)
      : tableName;
  return `/full-datasets?${param}=${encodeURIComponent(slug)}`;
}

/**
 * Format a p-value or FDR for display (`—` for null/undefined/NaN, `< 1e-300`
 * underflow floor, scientific notation below 0.001, fixed significant digits
 * otherwise).
 */
export function formatPvalue(
  p: number | null | undefined,
  sigDigits = 4,
): string {
  if (p === null || p === undefined || Number.isNaN(p)) {
    return "\u2014";
  }
  if (p < 1e-300) {
    return "< 1e-300";
  }
  const digits = Math.max(1, Math.floor(sigDigits));
  if (p < 0.001) {
    return p.toExponential(digits - 1);
  }
  return p.toPrecision(digits);
}
