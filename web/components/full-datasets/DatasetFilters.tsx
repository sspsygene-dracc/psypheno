import { useCallback, useMemo } from "react";
import type { Dataset } from "@/components/DatasetItem";
import {
  datasetOrganisms,
  EXPERIMENT_TYPE_LABELS,
  experimentTypeLabel,
  matchesRegionFilter,
  MODEL_SYSTEM_LABELS,
  modelSystemLabel,
  REGION_GROUPS,
  regionFilterValue,
  sortSpecies,
  SPECIES_LABELS,
} from "@/lib/dataset-tags";
import styles from "@/pages/full-datasets.module.css";

export type TagFilters = {
  species: string;
  modelSystem: string;
  experimentType: string;
  region: string;
};

export const NO_TAG_FILTERS: TagFilters = {
  species: "",
  modelSystem: "",
  experimentType: "",
  region: "",
};

export function datasetMatchesFilters(d: Dataset, f: TagFilters): boolean {
  if (f.species && !datasetOrganisms(d).includes(f.species)) return false;
  if (f.modelSystem && d.model_system !== f.modelSystem) return false;
  if (f.experimentType && d.experiment_type !== f.experimentType) return false;
  // A region matches the term itself or any subregion (ancestor closure).
  if (f.region && !matchesRegionFilter(d, f.region)) return false;
  return true;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

type FilterOption = { value: string; label: string; count: number };

export default function DatasetFilters({
  datasets,
  filters,
  onChange,
  matchCount,
}: {
  datasets: Dataset[];
  filters: TagFilters;
  onChange: (f: TagFilters) => void;
  matchCount: number;
}) {
  // Each facet's counts honor the *other* active filters, so a count is what
  // picking that option would leave.
  const countWith = useCallback(
    (patch: Partial<TagFilters>) =>
      datasets.filter((d) => datasetMatchesFilters(d, { ...filters, ...patch }))
        .length,
    [datasets, filters],
  );

  const speciesOptions: FilterOption[] = useMemo(() => {
    const keys = sortSpecies(datasets.flatMap(datasetOrganisms));
    return keys.map((k) => ({
      value: k,
      label: SPECIES_LABELS[k] ?? capitalize(k),
      count: countWith({ species: k }),
    }));
  }, [datasets, countWith]);

  const modelSystemOptions: FilterOption[] = useMemo(() => {
    const present = new Set(
      datasets.map((d) => d.model_system).filter((m): m is string => !!m),
    );
    // Vocabulary order (MODEL_SYSTEM_LABELS), not alphabetical.
    return Object.keys(MODEL_SYSTEM_LABELS)
      .filter((k) => present.has(k))
      .map((k) => ({
        value: k,
        label: modelSystemLabel(k),
        count: countWith({ modelSystem: k }),
      }));
  }, [datasets, countWith]);

  const experimentTypeOptions: FilterOption[] = useMemo(() => {
    const present = new Set(
      datasets.map((d) => d.experiment_type).filter((m): m is string => !!m),
    );
    // Vocabulary order (EXPERIMENT_TYPE_LABELS), not alphabetical.
    return Object.keys(EXPERIMENT_TYPE_LABELS)
      .filter((k) => present.has(k))
      .map((k) => ({
        value: k,
        label: experimentTypeLabel(k),
        count: countWith({ experimentType: k }),
      }));
  }, [datasets, countWith]);

  const regionOptions: FilterOption[] = useMemo(
    () =>
      // A short fixed hierarchy (REGION_GROUPS), indented, each counting its
      // subregions; groups nothing falls under are left out.
      REGION_GROUPS.map((g) => ({
        value: regionFilterValue(g),
        label: "\u00a0\u00a0".repeat(g.depth) + g.label,
        count: countWith({ region: regionFilterValue(g) }),
      })).filter((o) => o.count > 0 || o.value === filters.region),
    [countWith, filters.region],
  );

  const active =
    filters.species !== "" ||
    filters.modelSystem !== "" ||
    filters.experimentType !== "" ||
    filters.region !== "";

  const facet = (
    id: string,
    label: string,
    key: keyof TagFilters,
    options: FilterOption[],
    anyLabel: string,
    hint?: string,
  ) => (
    <label htmlFor={id} className={styles.filterLabel} title={hint}>
      {label}
      <select
        id={id}
        value={filters[key]}
        onChange={(e) => onChange({ ...filters, [key]: e.target.value })}
        className={styles.filterSelect}
        disabled={options.length === 0}
      >
        <option value="">{options.length === 0 ? "— none tagged —" : anyLabel}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label} ({o.count})
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <div className={styles.filtersRow}>
      {facet("filter-species", "Species", "species", speciesOptions, "All species")}
      {facet(
        "filter-model-system",
        "Model system",
        "modelSystem",
        modelSystemOptions,
        "All model systems",
      )}
      {facet(
        "filter-experiment-type",
        "Experiment type",
        "experimentType",
        experimentTypeOptions,
        "All experiment types",
      )}
      {facet(
        "filter-region",
        "Region",
        "region",
        regionOptions,
        "All regions",
        "Where the samples come from. For in-vitro systems (organoids, iPSC-derived neurons): the brain region the system models.",
      )}
      <div className={styles.filterCountGroup}>
        <span>
          {matchCount} of {datasets.length} datasets
        </span>
        {active && (
          <button
            type="button"
            onClick={() => onChange(NO_TAG_FILTERS)}
            className={styles.clearFiltersBtn}
          >
            Clear filters
          </button>
        )}
      </div>
    </div>
  );
}
