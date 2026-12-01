import { useEffect, useMemo, useRef, useState } from "react";
import type { Dataset } from "@/components/DatasetItem";
import DestinationBadge from "@/components/DestinationBadge";
import DatasetTagChips from "@/components/DatasetTagChips";
import PillLegend from "@/components/PillLegend";
import { datasetLabel } from "@/lib/dataset-format";
import styles from "@/pages/full-datasets.module.css";

export default function DatasetPicker({
  datasets,
  selectedTableName,
  selectedDataset,
  onSelect,
}: {
  datasets: Dataset[];
  selectedTableName: string | null;
  /** Looked up in the unfiltered list, so a filter never hides the current pick. */
  selectedDataset: Dataset | null;
  onSelect: (tableName: string | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const selected = selectedDataset;

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...datasets].sort((a, b) =>
      datasetLabel(a).localeCompare(datasetLabel(b)),
    );
    if (!q) return sorted;
    return sorted.filter((d) => {
      const haystack = [
        d.medium_label ?? "",
        d.short_label ?? "",
        d.long_label ?? "",
        d.table_name,
        d.organism ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [datasets, query]);

  const [prevDatasets, setPrevDatasets] = useState(datasets);
  const [prevQuery, setPrevQuery] = useState(query);
  if (prevDatasets !== datasets || prevQuery !== query) {
    setPrevDatasets(datasets);
    setPrevQuery(query);
    setHighlight(0);
  } else if (highlight >= matches.length && highlight !== 0) {
    setHighlight(0);
  }

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (!containerRef.current) return;
      if (!containerRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const pick = (d: Dataset) => {
    onSelect(d.table_name);
    setOpen(false);
    setQuery("");
    inputRef.current?.blur();
  };

  const onKeyDown: React.KeyboardEventHandler<HTMLInputElement> = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setHighlight((h) => Math.min(h + 1, Math.max(matches.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const m = matches[highlight];
      if (m) pick(m);
    } else if (e.key === "Escape") {
      setOpen(false);
    }
  };

  const isListOpen = open && matches.length > 0;

  return (
    <div ref={containerRef} className={styles.pickerContainer}>
      <div className={styles.pickerHeader}>
        <label htmlFor="dataset-search" className={styles.pickerLabel}>
          Find a dataset
        </label>
        <PillLegend dimensions={["modelSystem", "experiment", "region", "stage"]} />
      </div>
      <div className={styles.pickerInputWrap}>
        <input
          ref={inputRef}
          id="dataset-search"
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={isListOpen}
          aria-controls={isListOpen ? "dataset-picker-listbox" : undefined}
          aria-activedescendant={
            isListOpen && matches[highlight]
              ? `dataset-opt-${matches[highlight].table_name}`
              : undefined
          }
          autoComplete="off"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
            setHighlight(0);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder={
            selected
              ? `Currently showing: ${datasetLabel(selected)}`
              : `Search ${datasets.length} datasets by name, organism, or description…`
          }
          className={styles.searchInput}
        />
        {selected && (
          <button
            type="button"
            onClick={() => onSelect(null)}
            aria-label="Clear selected dataset"
            className={styles.clearPickerBtn}
          >
            ×
          </button>
        )}
      </div>

      {isListOpen && (
        <div
          id="dataset-picker-listbox"
          role="listbox"
          aria-label="Datasets"
          className={styles.listbox}
        >
          {matches.map((d, i) => {
            const isHighlighted = i === highlight;
            const isSelected = d.table_name === selectedTableName;
            return (
              <div
                key={d.table_name}
                id={`dataset-opt-${d.table_name}`}
                role="option"
                aria-selected={isSelected}
                onMouseEnter={() => setHighlight(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(d);
                }}
                className={[
                  styles.pickerOption,
                  isHighlighted ? styles.pickerOptionHighlighted : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <div className={styles.pickerOptionTitle}>
                  <span>{datasetLabel(d)}</span>
                  <DestinationBadge destinations={d.destinations} size="compact" />
                  {isSelected && (
                    <span className={styles.pickerOptionSelected}>
                      • selected
                    </span>
                  )}
                </div>
                <div className={styles.pickerOptionMeta}>
                  {d.organism ?? d.gene_species}
                  {d.assay && ` · ${d.assay}`}
                </div>
                <DatasetTagChips
                  tags={d}
                  compact
                  expandable={false}
                  style={{ display: "flex", marginTop: 4 }}
                />
              </div>
            );
          })}
        </div>
      )}
      {open && matches.length === 0 && (
        <div className={styles.pickerEmpty}>
          No matching datasets.
        </div>
      )}
    </div>
  );
}
