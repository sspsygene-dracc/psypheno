import InfoTooltip from "@/components/InfoTooltip";
import {
  BIOTYPE_OPTIONS,
  BIOTYPE_TOOLTIP,
  HIDE_FLAG_OPTIONS,
  SHOW_FLAG_OPTIONS,
  type Biotype,
} from "@/lib/meta-analysis-constants";
import styles from "@/pages/most-significant.module.css";

type GeneFilterBoxProps = {
  biotype: Biotype;
  showFlags: string[];
  showOther: boolean;
  hideFlags: string[];
  onBiotypeChange: (biotype: Biotype) => void;
  onToggleShowFlag: (flag: string) => void;
  onToggleShowOther: () => void;
  onIncludeAll: () => void;
  onIncludeNone: () => void;
  onToggleHideFlag: (flag: string) => void;
  onExcludeNone: () => void;
  onExcludeAll: () => void;
};

export default function GeneFilterBox({
  biotype,
  showFlags,
  showOther,
  hideFlags,
  onBiotypeChange,
  onToggleShowFlag,
  onToggleShowOther,
  onIncludeAll,
  onIncludeNone,
  onToggleHideFlag,
  onExcludeNone,
  onExcludeAll,
}: GeneFilterBoxProps) {
  return (
    <div id="gene-filters" className={styles.geneFilters}>
      <div className={styles.geneFiltersHeader}>Gene selection</div>

      {/* Biotype radio */}
      <div className={`${styles.geneFilterRow} ${styles.biotypeRow}`}>
        <span className={styles.filterLabel}>
          Biotype
          <InfoTooltip text={BIOTYPE_TOOLTIP} size={13} />:
        </span>
        {BIOTYPE_OPTIONS.map((opt) => (
          <label key={opt.key} className={styles.checkLabel}>
            <input
              type="radio"
              name="biotype"
              checked={biotype === opt.key}
              onChange={() => onBiotypeChange(opt.key)}
            />
            {opt.label}
          </label>
        ))}
      </div>

      {/* Show union of row */}
      <div className={styles.geneFilterRow}>
        <span className={styles.filterLabel}>Show union of:</span>
        {SHOW_FLAG_OPTIONS.map((opt) => (
          <label key={opt.key} className={styles.checkLabel}>
            <input
              type="checkbox"
              checked={showFlags.includes(opt.key)}
              onChange={() => onToggleShowFlag(opt.key)}
            />
            {opt.href ? (
              <a
                href={opt.href}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.flagLink}
              >
                {opt.label}
              </a>
            ) : (
              opt.label
            )}
          </label>
        ))}
        <label className={styles.checkLabel}>
          <input
            type="checkbox"
            checked={showOther}
            onChange={onToggleShowOther}
          />
          All other genes
        </label>
        {!(showFlags.length === SHOW_FLAG_OPTIONS.length && showOther) && (
          <button
            type="button"
            onClick={onIncludeAll}
            className={styles.smallBtn}
          >
            Include all
          </button>
        )}
        {(showFlags.length > 0 || showOther) && (
          <button
            type="button"
            onClick={onIncludeNone}
            className={styles.smallBtn}
          >
            Include none
          </button>
        )}
      </div>

      {/* Excluding row */}
      <div className={styles.geneFilterRow}>
        <span className={styles.filterLabel}>Excluding:</span>
        {HIDE_FLAG_OPTIONS.map((opt) => (
          <label key={opt.key} className={styles.checkLabel}>
            <input
              type="checkbox"
              checked={hideFlags.includes(opt.key)}
              onChange={() => onToggleHideFlag(opt.key)}
            />
            {opt.label}
          </label>
        ))}
        {hideFlags.length > 0 && (
          <button
            type="button"
            onClick={onExcludeNone}
            className={styles.smallBtn}
          >
            Exclude none
          </button>
        )}
        {hideFlags.length < HIDE_FLAG_OPTIONS.length && (
          <button
            type="button"
            onClick={onExcludeAll}
            className={styles.smallBtn}
          >
            Exclude all
          </button>
        )}
      </div>
    </div>
  );
}
