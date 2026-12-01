import { useState } from "react";
import DatasetDescription from "@/components/DatasetDescription";
import InfoTooltip from "@/components/InfoTooltip";
import DatasetLinkAnchor from "@/components/DatasetLinkAnchor";
import DestinationBadge from "@/components/DestinationBadge";
import { type DatasetLink } from "@/lib/links";
import { formatAuthors } from "@/lib/format-authors";
import { datasetLabel } from "@/lib/dataset-format";
import type { DatasetTags } from "@/lib/dataset-tags";
import { COLUMN_TYPE, LINK, TAG, TAG_NAME } from "@/lib/palette";
import styles from "./DatasetItem.module.css";

export type Dataset = {
  table_name: string;
  short_label: string | null;
  medium_label: string | null;
  long_label: string | null;
  description: string | null;
  gene_columns: string;
  gene_species: string;
  display_columns: string;
  scalar_columns: string;
  link_tables: string | null;
  links: DatasetLink[];
  categories: string | null;
  source: string | null;
  assay: string | null;
  organism: string | null;
  publication_first_author: string | null;
  publication_last_author: string | null;
  publication_author_count: number | null;
  publication_year: number | null;
  publication_journal: string | null;
  publication_doi: string | null;
  publication_authors?: string[];
  publication_sspsygene_grants?: string[];
  has_preprocessing?: boolean;
  // Instances this dataset's config.yaml allows it on (#225). null for a DB
  // built before #225, which renders no badge.
  destinations?: string[] | null;
  /** organismTypes keys of the samples (may differ from gene_species). */
  organism_key?: string[];
  experiment_type?: string | null;
} & Partial<DatasetTags>;

type DatasetItemProps = {
  dataset: Dataset;
  onSelect: (tableName: string) => void;
  assayTypeLabels?: Record<string, string>;
  id?: string;
  showPublicationLink?: boolean;
  compact?: boolean;
};

export default function DatasetItem({ dataset, onSelect, assayTypeLabels = {}, id, showPublicationLink = false, compact = false }: DatasetItemProps) {
  const heading = datasetLabel(dataset);

  const displayColumns = dataset.display_columns
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);

  const scalarSet = new Set(
    (dataset.scalar_columns ?? "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean),
  );
  const geneColumnSet = new Set(
    (dataset.gene_columns ?? "")
      .split(",")
      .map((c) => c.trim())
      .filter(Boolean),
  );
  const scalarCount = scalarSet.size;
  const geneCount = geneColumnSet.size;

  const parsedLinks = dataset.links;

  const authorText = formatAuthors(
    dataset.publication_first_author,
    dataset.publication_last_author,
    dataset.publication_author_count,
  );

  return (
    <div id={id} className={styles.root}>
      <div
        style={{
          flex: 1,
          minWidth: 0,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        {/* Title + subtitle (suppressed in compact mode — already in collapsible bar) */}
        {!compact && (
          <div style={{ marginBottom: 2 }}>
            <div
              style={{
                fontWeight: 600,
                fontSize: 17,
                marginBottom: 2,
                color: "#111827",
              }}
            >
              {heading}
              {dataset.source && (
                <InfoTooltip text={`Source: ${dataset.source}`} size={14} />
              )}
              <DestinationBadge destinations={dataset.destinations} />
            </div>
            {dataset.long_label && (
              <div
                style={{
                  fontSize: 15,
                  color: "#4b5563",
                  lineHeight: 1.3,
                }}
              >
                {dataset.long_label}
              </div>
            )}
          </div>
        )}
        {compact && dataset.long_label && (
          <div
            style={{
              fontSize: 16,
              fontWeight: 500,
              color: "#111827",
              lineHeight: 1.35,
            }}
          >
            {dataset.long_label}
          </div>
        )}

        {/* High‑level tags: organism/species + categories */}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            marginTop: 2,
          }}
        >
          {!compact && (dataset.organism || dataset.gene_species) && (
            <span
              title={`${TAG_NAME.species}: the organism the data come from`}
              style={{
                fontSize: 13,
                color: TAG.species.color,
                backgroundColor: TAG.species.background,
                borderRadius: 9999,
                padding: "2px 8px",
              }}
            >
              <b style={{ fontWeight: 500 }}>
                {dataset.organism ? "Organism" : "Species"}:
              </b>{" "}
              {dataset.organism ?? dataset.gene_species}
            </span>
          )}
          {!compact &&
            dataset.assay &&
            dataset.assay
              .split(",")
              .map((c) => c.trim())
              .filter(Boolean)
              .map((a) => (
                <span
                  key={`assay-${a}`}
                  title={`${TAG_NAME.assay}: ${assayTypeLabels[a] ?? a}`}
                  style={{
                    fontSize: 13,
                    color: TAG.assay.color,
                    backgroundColor: TAG.assay.background,
                    borderRadius: 9999,
                    padding: "2px 8px",
                    fontWeight: 500,
                  }}
                >
                  {assayTypeLabels[a] ?? a}
                </span>
              ))}
          {dataset.categories &&
            dataset.categories
              .split(",")
              .map((c) => c.trim())
              .filter(Boolean)
              .map((cat) => (
                <span
                  key={cat}
                  style={{
                    fontSize: 13,
                    color: "#374151",
                    backgroundColor: "#f3f4f6",
                    borderRadius: 9999,
                    padding: "2px 8px",
                  }}
                >
                  {cat}
                </span>
              ))}
        </div>

        {/* Description */}
        {dataset.description && (
          <div style={{ marginTop: compact ? 6 : 4 }}>
            {compact && (
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 600,
                  letterSpacing: "0.05em",
                  textTransform: "uppercase",
                  color: "#6b7280",
                  marginBottom: 4,
                }}
              >
                Description
              </div>
            )}
            <div
              style={{
                fontSize: 14,
                fontWeight: 400,
                color: "#4b5563",
                lineHeight: 1.55,
              }}
            >
              <DatasetDescription text={dataset.description} />
            </div>
          </div>
        )}

        {/* Columns / scalars display */}
        <ColumnsList
          columns={displayColumns}
          scalarSet={scalarSet}
          geneColumnSet={geneColumnSet}
          totalScalars={scalarCount}
          totalGeneCols={geneCount}
        />

        {/* Publication line (suppressed in compact mode — parent pub card already shows it) */}
        {!compact &&
          (authorText ||
          dataset.publication_year ||
          dataset.publication_journal ||
          dataset.publication_doi) && (
          <div
            style={{
              fontSize: 14,
              color: "#6b7280",
              marginTop: 4,
            }}
          >
            <span style={{ fontWeight: 500 }}>Publication:</span> {authorText}
            {dataset.publication_year ? ` (${dataset.publication_year})` : ""}
            {dataset.publication_journal
              ? `, ${dataset.publication_journal}`
              : ""}
            {dataset.publication_doi && (
              <>
                {", "}
                <a
                  href={`https://doi.org/${dataset.publication_doi}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ color: LINK.color, textDecoration: "underline" }}
                >
                  DOI: {dataset.publication_doi}
                </a>
              </>
            )}
            {showPublicationLink && dataset.publication_doi && (
              <>
                {" · "}
                <a
                  href={`/publications#pub-${encodeURIComponent(
                    dataset.publication_doi,
                  )}`}
                  style={{ color: LINK.color, textDecoration: "underline" }}
                >
                  See on Publications page
                </a>
              </>
            )}
          </div>
        )}

        {/* Dataset links (suppressed in compact mode — parent pub card aggregates them) */}
        {!compact && parsedLinks.length > 0 && (
          <div
            style={{
              fontSize: 14,
              color: "#6b7280",
              marginTop: 4,
              display: "flex",
              flexWrap: "wrap",
              gap: 8,
              alignItems: "center",
            }}
          >
            <span style={{ fontWeight: 500 }}>Links:</span>
            {parsedLinks.map((link) => (
              <DatasetLinkAnchor key={link.url} link={link} tooltipSize={14} />
            ))}
          </div>
        )}
      </div>
      {!compact && (
        <div
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            marginLeft: 16,
          }}
        >
          <button
            type="button"
            onClick={() => onSelect(dataset.table_name)}
            className={styles.showDataBtn}
            aria-label={`Show data for ${dataset.table_name}`}
          >
            Show data
          </button>
        </div>
      )}
    </div>
  );
}

const COL_PREVIEW_LIMIT = 6;

type ColumnsListProps = {
  columns: string[];
  scalarSet: Set<string>;
  geneColumnSet: Set<string>;
  totalScalars: number;
  totalGeneCols: number;
};

function ColumnsList({
  columns,
  scalarSet,
  geneColumnSet,
  totalScalars,
  totalGeneCols,
}: ColumnsListProps) {
  const [expanded, setExpanded] = useState(false);
  const total = columns.length;
  const overflow = total > COL_PREVIEW_LIMIT;
  const visible = expanded || !overflow ? columns : columns.slice(0, COL_PREVIEW_LIMIT);
  const hidden = overflow && !expanded ? total - COL_PREVIEW_LIMIT : 0;

  return (
    <div style={{ marginTop: 6 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          flexWrap: "wrap",
          fontSize: 14,
          color: "#374151",
          marginBottom: 6,
        }}
      >
        <span style={{ fontWeight: 500 }}>Columns ({total})</span>
        {totalGeneCols > 0 && (
          <ColumnLegendDot
            {...COLUMN_TYPE.gene}
            label={`${totalGeneCols} gene`}
          />
        )}
        {totalScalars > 0 && (
          <ColumnLegendDot
            {...COLUMN_TYPE.numeric}
            label={`${totalScalars} numeric`}
          />
        )}
        {overflow && (
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            className={styles.toggleColsBtn}
          >
            {expanded ? "Show less" : `Show all ${total}`}
          </button>
        )}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {visible.map((c) => {
          const isGene = geneColumnSet.has(c);
          const isScalar = scalarSet.has(c);
          return (
            <span
              key={c}
              title={
                isGene
                  ? "Column type: gene identifier"
                  : isScalar
                    ? "Column type: numeric (scalar)"
                    : undefined
              }
              style={{
                fontSize: 12,
                fontFamily:
                  'ui-monospace, SFMono-Regular, Menlo, Monaco, "Courier New", monospace',
                padding: "2px 8px",
                borderRadius: 4,
                ...(isGene
                  ? COLUMN_TYPE.gene
                  : isScalar
                    ? COLUMN_TYPE.numeric
                    : COLUMN_TYPE.other),
              }}
            >
              {c}
            </span>
          );
        })}
        {hidden > 0 && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className={styles.moreColsBtn}
          >
            +{hidden} more
          </button>
        )}
      </div>
    </div>
  );
}

function ColumnLegendDot({
  background,
  border,
  label,
}: {
  background: string;
  border: string;
  label: string;
}) {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        fontSize: 12,
        color: "#6b7280",
      }}
    >
      <span
        style={{
          width: 9,
          height: 9,
          borderRadius: 2,
          background,
          border,
          display: "inline-block",
        }}
      />
      {label}
    </span>
  );
}
