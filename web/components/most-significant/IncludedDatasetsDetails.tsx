import Link from "next/link";
import { datasetHref, formatTableName } from "@/lib/dataset-format";
import type {
  CpGroup,
  DatasetTableMeta,
  Direction,
  Regulation,
} from "@/lib/meta-analysis-constants";
import { BOX } from "@/lib/palette";
import styles from "@/pages/most-significant.module.css";

type IncludedDatasetsDetailsProps = {
  cpGroups: CpGroup[];
  datasetTables: DatasetTableMeta[];
  assayFilter: string | null;
  conditionFilter: string | null;
  organismFilter: string | null;
  direction: Direction;
  regulation: Regulation;
  expanded: boolean;
  onExpandedChange: (open: boolean) => void;
};

export default function IncludedDatasetsDetails({
  cpGroups,
  datasetTables,
  assayFilter,
  conditionFilter,
  organismFilter,
  direction,
  regulation,
  expanded,
  onExpandedChange,
}: IncludedDatasetsDetailsProps) {
  // The group matching the current filter selection. Its sourceTableNames is
  // exactly what the meta-analysis combined.
  const group = cpGroups.find(
    (g) =>
      g.assayFilter === assayFilter &&
      g.conditionFilter === conditionFilter &&
      g.organismFilter === organismFilter &&
      g.direction === direction &&
      g.regulation === regulation,
  );
  const sourceNames: string[] = group?.sourceTableNames ?? [];
  if (sourceNames.length === 0) return null;

  const byName = new Map<string, DatasetTableMeta>(
    datasetTables.map((t) => [t.tableName, t]),
  );

  return (
    <details
      open={expanded}
      onToggle={(e) => {
        const open = (e.currentTarget as HTMLDetailsElement).open;
        onExpandedChange(open);
        try {
          localStorage.setItem("ms.datasetsExpanded", open ? "1" : "0");
        } catch {
          // localStorage unavailable — toggle still works for this session.
        }
      }}
      className={styles.datasetsDetails}
    >
      <summary className={styles.datasetsSummary}>
        {sourceNames.length} dataset{sourceNames.length !== 1 ? "s" : ""}{" "}
        included
      </summary>
      <div className={styles.datasetsList}>
        {sourceNames.map((name) => {
          const meta = byName.get(name);
          return (
            <Link
              key={name}
              href={datasetHref({
                tableName: name,
                shortLabel: meta?.shortLabel,
              })}
              className={styles.datasetChip}
              style={{
                background: BOX.info.background,
                color: BOX.info.color,
              }}
            >
              {formatTableName(name, meta?.mediumLabel)}
            </Link>
          );
        })}
      </div>
    </details>
  );
}
