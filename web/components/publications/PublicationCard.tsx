import { useMemo } from "react";
import type { Dataset } from "@/components/DatasetItem";
import DatasetLinkAnchor from "@/components/DatasetLinkAnchor";
import DatasetTagChips from "@/components/DatasetTagChips";
import DestinationBadge from "@/components/DestinationBadge";
import AuthorListLine from "@/components/publications/AuthorListLine";
import CollapsibleDatasetCard from "@/components/publications/CollapsibleDatasetCard";
import { formatAuthors } from "@/lib/format-authors";
import { hostFromUrl, type DatasetLink } from "@/lib/links";
import { LINK, STATUS, TAG, TAG_NAME } from "@/lib/palette";
import type { PublicationEntry } from "@/pages/api/publications";

export default function PublicationCard({
  pub,
  assayTypeLabels,
  authorQuery,
  onOpenDataset,
}: {
  pub: PublicationEntry;
  assayTypeLabels: Record<string, string>;
  /** Lowercased, trimmed author search; drives highlighting in the author list. */
  authorQuery: string;
  onOpenDataset: (d: Dataset) => void;
}) {
  const citation = formatAuthors(
    pub.firstAuthor ?? undefined,
    pub.lastAuthor ?? undefined,
    pub.authorCount ?? undefined,
  );
  const distinctTableLinks = useMemo(() => {
    const seen = new Set<string>();
    const out: { link: DatasetLink; tableName: string }[] = [];
    for (const t of pub.tables) {
      for (const link of t.links) {
        if (seen.has(link.url)) continue;
        seen.add(link.url);
        out.push({ link, tableName: t.tableName });
      }
    }
    return out;
  }, [pub.tables]);
  const allDestinations = useMemo(() => {
    const out = new Set<string>();
    for (const t of pub.tables) {
      for (const d of t.dataset?.destinations ?? []) out.add(d);
    }
    for (const d of pub.linkOnlyDestinations) out.add(d);
    return Array.from(out);
  }, [pub.tables, pub.linkOnlyDestinations]);

  return (
    <article
      id={`pub-${encodeURIComponent(pub.doi)}`}
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 12,
        padding: "16px 18px",
        background: "#ffffff",
        scrollMarginTop: 16,
      }}
    >
      <header style={{ marginBottom: 10 }}>
        <div style={{ fontWeight: 600, fontSize: 16, color: "#1f2937" }}>
          {/* Title is the headline; the author list lives on its own line
              below, so falling back to the citation only matters for papers
              whose config predates the publication `title` field. */}
          {pub.title || citation || "Unknown authors"}
          {pub.year != null && ` (${pub.year})`}
          {pub.journal && (
            <span style={{ fontWeight: 400, color: "#4b5563" }}>
              {" "}— {pub.journal}
            </span>
          )}
          {/* Paper-level flag (#225): set only when NONE of this paper's
              tables are prod-bound, i.e. the paper is absent from the public
              site entirely. A paper with a mix IS publicly visible, so the
              per-table badges on its datasets below carry that case instead
              — flagging the whole paper would overstate it. */}
          {pub.restricted && (
            <DestinationBadge destinations={allDestinations} />
          )}
        </div>
        {pub.authors.length > 0 && (
          <AuthorListLine authors={pub.authors} query={authorQuery} />
        )}
        <div
          style={{
            marginTop: 4,
            fontSize: 13,
            color: "#6b7280",
            display: "flex",
            gap: 14,
            flexWrap: "wrap",
          }}
        >
          <a
            href={`https://doi.org/${pub.doi}`}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: LINK.color, textDecoration: "underline" }}
          >
            doi:{pub.doi}
          </a>
          {pub.pmid && (
            <a
              href={`https://pubmed.ncbi.nlm.nih.gov/${pub.pmid}/`}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: LINK.color, textDecoration: "underline" }}
            >
              PMID:{pub.pmid}
            </a>
          )}
        </div>
      </header>

      {pub.description && (
        <p
          style={{
            margin: "0 0 12px",
            fontSize: 14,
            color: "#374151",
            lineHeight: 1.5,
          }}
        >
          {pub.description}
        </p>
      )}

      {(pub.organisms.length > 0 ||
        pub.sspsygeneGrants.length > 0 ||
        pub.modelSystems.length > 0 ||
        pub.anatomy.length > 0 ||
        pub.tables.length === 0) && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            marginBottom: 12,
          }}
        >
          {pub.tables.length === 0 && (
            <span
              title="Status: this paper is listed for its links; no data table from it is loaded into the knowledge base."
              style={{
                fontSize: 12,
                ...STATUS.noTable,
                borderRadius: 9999,
                padding: "1px 10px",
              }}
            >
              No data table
            </span>
          )}
          {pub.sspsygeneGrants.length > 0 && (
            <span
              title="Status: funded by SSPsyGene"
              style={{
                fontSize: 12,
                ...STATUS.funded,
                borderRadius: 9999,
                padding: "2px 10px",
                fontWeight: 600,
              }}
            >
              SSPsyGene
            </span>
          )}
          {pub.organisms.map((o) => (
            <span
              key={o}
              title={`${TAG_NAME.species}: ${o}`}
              style={{
                fontSize: 12,
                ...TAG.species,
                borderRadius: 9999,
                padding: "2px 10px",
              }}
            >
              {o}
            </span>
          ))}
          <DatasetTagChips
            tags={{ modelSystems: pub.modelSystems, anatomy: pub.anatomy }}
            maxRegions={6}
          />
        </div>
      )}

      {pub.links.length > 0 && (
        <div style={{ marginBottom: pub.tables.length > 0 ? 12 : 0 }}>
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "#374151",
              marginBottom: 6,
            }}
          >
            Links
          </div>
          <ul
            style={{
              margin: 0,
              paddingLeft: 18,
              color: "#1f2937",
              fontSize: 13,
            }}
          >
            {pub.links.map((link) => (
              <li key={link.url}>
                <DatasetLinkAnchor link={link} tooltipSize={13} />
                {link.label && (
                  <span style={{ color: "#6b7280", fontSize: 12 }}>
                    {" "}— {hostFromUrl(link.url)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {pub.tables.length > 0 && (
        <div style={{ marginBottom: distinctTableLinks.length > 0 ? 10 : 0 }}>
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "#374151",
              marginBottom: 8,
            }}
          >
            Datasets ({pub.tables.length})
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {pub.tables.map((t) => (
              <CollapsibleDatasetCard
                key={t.tableName}
                entry={t}
                assayTypeLabels={assayTypeLabels}
                onOpenDataset={onOpenDataset}
              />
            ))}
          </div>
        </div>
      )}

      {distinctTableLinks.length > 0 && (
        <div>
          <div
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "#374151",
              marginBottom: 6,
            }}
          >
            Raw data / supplementary
          </div>
          <ul
            style={{
              margin: 0,
              paddingLeft: 18,
              color: "#1f2937",
              fontSize: 13,
            }}
          >
            {distinctTableLinks.map(({ link }) => (
              <li key={link.url}>
                <DatasetLinkAnchor link={link} tooltipSize={13} />
                {link.label && (
                  <span style={{ color: "#6b7280", fontSize: 12 }}>
                    {" "}— {hostFromUrl(link.url)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}
