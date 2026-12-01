import Link from "next/link";
import DatasetRestrictor, {
  type DatasetRestriction,
} from "@/components/DatasetRestrictor";
import InfoTooltip from "@/components/InfoTooltip";
import {
  DIRECTION_TOOLTIP,
  METHOD_DESCRIPTIONS,
  REGULATION_TOOLTIP,
  type CpGroup,
  type Direction,
  type Method,
  type Regulation,
} from "@/lib/meta-analysis-constants";
import styles from "@/pages/most-significant.module.css";

type RankingControlsProps = {
  cpGroups: CpGroup[];
  method: Method;
  direction: Direction;
  regulation: Regulation;
  assayFilter: string | null;
  conditionFilter: string | null;
  organismFilter: string | null;
  assayTypeLabels: Record<string, string>;
  conditionTypeLabels: Record<string, string>;
  organismTypeLabels: Record<string, string>;
  onMethodChange: (method: Method) => void;
  onDirectionChange: (direction: Direction) => void;
  onRegulationChange: (regulation: Regulation) => void;
  onRestrictionChange: (next: DatasetRestriction) => void;
};

export default function RankingControls({
  cpGroups,
  method,
  direction,
  regulation,
  assayFilter,
  conditionFilter,
  organismFilter,
  assayTypeLabels,
  conditionTypeLabels,
  organismTypeLabels,
  onMethodChange,
  onDirectionChange,
  onRegulationChange,
  onRestrictionChange,
}: RankingControlsProps) {
  if (cpGroups.length === 0) return null;

  const availableAssays = [
    ...new Set(
      cpGroups
        .filter((g) => g.assayFilter != null)
        .map((g) => g.assayFilter as string),
    ),
  ].sort();
  const availableConditions = [
    ...new Set(
      cpGroups
        .filter((g) => g.conditionFilter != null)
        .map((g) => g.conditionFilter as string),
    ),
  ].sort();
  const availableOrganisms = [
    ...new Set(
      cpGroups
        .filter((g) => g.organismFilter != null)
        .map((g) => g.organismFilter as string),
    ),
  ].sort();

  const hasRestrictors =
    availableAssays.length > 0 ||
    availableConditions.length > 0 ||
    availableOrganisms.length > 0;

  return (
    <div className={styles.controlsCard}>
      <div className={`${styles.filterRow} ${styles.filterRowSpaced}`}>
        <span className={styles.filterLabel}>Ranking method:</span>
        {METHOD_DESCRIPTIONS.map((m) => (
          <label key={m.key} className={styles.radioLabel}>
            <input
              type="radio"
              name="method"
              checked={method === m.key}
              onChange={() => onMethodChange(m.key)}
            />
            {m.shortLabel}
          </label>
        ))}
        <Link href="/methods" className={styles.methodsLink}>
          Methods documentation &rarr;
        </Link>
      </div>
      <div
        className={
          hasRestrictors
            ? `${styles.filterRow} ${styles.filterRowSpaced}`
            : styles.filterRow
        }
      >
        <span className={styles.filterLabel}>
          Direction
          <InfoTooltip text={DIRECTION_TOOLTIP} size={13} />:
        </span>
        <label className={styles.radioLabel}>
          <input
            type="radio"
            name="direction"
            checked={direction === "target"}
            onChange={() => onDirectionChange("target")}
          />
          Target
        </label>
        <label className={styles.radioLabel}>
          <input
            type="radio"
            name="direction"
            checked={direction === "perturbed"}
            onChange={() => onDirectionChange("perturbed")}
          />
          Perturbed
        </label>
      </div>
      <div className={`${styles.filterRow} ${styles.filterRowSpaced}`}>
        <span className={styles.filterLabel}>
          Regulation
          <InfoTooltip text={REGULATION_TOOLTIP} size={13} />:
        </span>
        <label className={styles.radioLabel}>
          <input
            type="radio"
            name="regulation"
            checked={regulation === "any"}
            onChange={() => onRegulationChange("any")}
          />
          All
        </label>
        <label className={styles.radioLabel}>
          <input
            type="radio"
            name="regulation"
            checked={regulation === "up"}
            onChange={() => onRegulationChange("up")}
          />
          Up-regulated
        </label>
        <label className={styles.radioLabel}>
          <input
            type="radio"
            name="regulation"
            checked={regulation === "down"}
            onChange={() => onRegulationChange("down")}
          />
          Down-regulated
        </label>
      </div>
      <DatasetRestrictor
        availableAssays={availableAssays}
        availableConditions={availableConditions}
        availableOrganisms={availableOrganisms}
        assayTypeLabels={assayTypeLabels}
        conditionTypeLabels={conditionTypeLabels}
        organismTypeLabels={organismTypeLabels}
        value={{
          assay: assayFilter,
          condition: conditionFilter,
          organism: organismFilter,
        }}
        onChange={onRestrictionChange}
        idPrefix="mostsig-restrictor"
      />
    </div>
  );
}
