import { NextApiRequest, NextApiResponse } from "next";
import { columnExists, getDb, tableExists } from "@/lib/db";
import { setReadCacheHeaders } from "@/lib/cache-headers";
import type { Dataset } from "@/components/DatasetItem";
import { parseDatasetLinks, type DatasetLink } from "@/lib/links";
import { loadDestinations } from "@/lib/destinations";
import { isRestricted } from "@/lib/destination-labels";
import {
  parseTags,
  tagSelectSql,
  type AnatomyTerm,
  type RawTagColumns,
} from "@/lib/dataset-tags";

export type PublicationTableEntry = {
  tableName: string;
  label: string;
  organism: string | null;
  links: DatasetLink[];
  dataset: Dataset;
};

export type PublicationEntry = {
  doi: string;
  pmid: string | null;
  /** Paper title from the dataset config; null for papers predating the field. */
  title: string | null;
  year: number | null;
  journal: string | null;
  firstAuthor: string | null;
  lastAuthor: string | null;
  authorCount: number | null;
  authors: string[];
  organisms: string[];
  assays: string[];
  sspsygeneGrants: string[];
  /** Union of the tables' (or the link-only dataset's) tags, first-seen order. */
  modelSystems: string[];
  anatomy: AnatomyTerm[];
  tables: PublicationTableEntry[];
  /**
   * Paper-level links and blurb from a link-only dataset (#242) — a paper
   * listed for its links (e.g. a UCSC Cell Browser) with no data table. Empty /
   * null for papers that only have tables; their links live on each table.
   */
  links: DatasetLink[];
  description: string | null;
  /** deployTo of the link-only dataset, for the badge when `tables` is empty. */
  linkOnlyDestinations: string[];
  /**
   * True when NOT ONE of this publication's tables is cleared for prod (#225),
   * i.e. the paper is entirely absent from the public site. Deliberately
   * all-not-just-any: a paper with a mix is publicly visible, so flagging the
   * whole paper would overstate it — the per-table badges on the expanded
   * datasets carry that case.
   */
  restricted: boolean;
};

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }
  try {
    const db = getDb();
    const destinations = loadDestinations(db);

    // `publication_title` post-dates some deployed DBs. Naming it unconditionally
    // would fail at prepare time and 500 the whole route — not just blank the
    // title — on any site whose DB predates the loader change, i.e. between a
    // code deploy and the next load-db.
    const titleColumn = columnExists(db, "data_tables", "publication_title")
      ? "publication_title"
      : "NULL AS publication_title";
    const tagColumns = tagSelectSql((c) => columnExists(db, "data_tables", c));

    const rows = db
      .prepare(
        `SELECT
           table_name, short_label, medium_label, long_label, description,
           gene_columns, gene_species, display_columns, scalar_columns,
           link_tables, links, categories, source, assay, organism,
           ${titleColumn},
           publication_doi, publication_pmid, publication_year, publication_journal,
           publication_first_author, publication_last_author, publication_author_count,
           publication_authors, publication_sspsygene_grants,
           ${tagColumns}
         FROM data_tables
         WHERE publication_doi IS NOT NULL
         ORDER BY publication_year DESC, publication_first_author ASC, table_name ASC`,
      )
      .all() as Array<{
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
      links: string | null;
      categories: string | null;
      source: string | null;
      assay: string | null;
      organism: string | null;
      publication_title: string | null;
      publication_doi: string;
      publication_pmid: string | null;
      publication_year: number | null;
      publication_journal: string | null;
      publication_first_author: string | null;
      publication_last_author: string | null;
      publication_author_count: number | null;
      publication_authors: string | null;
      publication_sspsygene_grants: string | null;
    } & RawTagColumns>;

    const byDoi = new Map<string, PublicationEntry>();

    const mergeTags = (
      entry: PublicationEntry,
      tags: ReturnType<typeof parseTags>,
    ) => {
      if (tags.model_system && !entry.modelSystems.includes(tags.model_system)) {
        entry.modelSystems.push(tags.model_system);
      }
      for (const t of tags.anatomy) {
        if (!entry.anatomy.some((a) => a.id === t.id)) entry.anatomy.push(t);
      }
    };

    const parseStringArray = (raw: string | null): string[] => {
      if (!raw) return [];
      try {
        const v = JSON.parse(raw);
        return Array.isArray(v)
          ? v.filter((x): x is string => typeof x === "string")
          : [];
      } catch {
        return [];
      }
    };

    for (const r of rows) {
      const existing = byDoi.get(r.publication_doi);
      const entry: PublicationEntry =
        existing ??
        {
          doi: r.publication_doi,
          pmid: r.publication_pmid,
          title: r.publication_title,
          year: r.publication_year,
          journal: r.publication_journal,
          firstAuthor: r.publication_first_author,
          lastAuthor: r.publication_last_author,
          authorCount: r.publication_author_count,
          authors: parseStringArray(r.publication_authors),
          organisms: [],
          assays: [],
          sspsygeneGrants: parseStringArray(r.publication_sspsygene_grants),
          modelSystems: [],
          anatomy: [],
          tables: [],
          links: [],
          description: null,
          linkOnlyDestinations: [],
          // Narrowed to false as soon as any table turns out to be prod-bound.
          restricted: true,
        };
      if (!existing) byDoi.set(r.publication_doi, entry);
      // Merge per-table assays into the publication-level set.
      const tableAssays = (r.assay || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const a of tableAssays) {
        if (!entry.assays.includes(a)) entry.assays.push(a);
      }
      const tableLinks = parseDatasetLinks(r.links);
      const tableDestinations = destinations.get(r.table_name) ?? [];
      if (!isRestricted(tableDestinations)) entry.restricted = false;
      const tags = parseTags(r);
      const dataset: Dataset = {
        destinations: tableDestinations,
        table_name: r.table_name,
        short_label: r.short_label,
        medium_label: r.medium_label,
        long_label: r.long_label,
        description: r.description,
        gene_columns: r.gene_columns,
        gene_species: r.gene_species,
        display_columns: r.display_columns,
        scalar_columns: r.scalar_columns,
        link_tables: r.link_tables,
        links: tableLinks,
        categories: r.categories,
        source: r.source,
        assay: r.assay,
        organism: r.organism,
        publication_first_author: r.publication_first_author,
        publication_last_author: r.publication_last_author,
        publication_author_count: r.publication_author_count,
        publication_year: r.publication_year,
        publication_journal: r.publication_journal,
        publication_doi: r.publication_doi,
        ...tags,
      };
      mergeTags(entry, tags);
      entry.tables.push({
        tableName: r.table_name,
        label: r.medium_label || r.table_name,
        organism: r.organism,
        links: tableLinks,
        dataset,
      });
      if (r.organism && !entry.organisms.includes(r.organism)) {
        entry.organisms.push(r.organism);
      }
    }

    // Link-only papers (#242). Merged by DOI, so a paper that also has tables
    // elsewhere gains its links rather than appearing twice.
    if (tableExists(db, "link_only_publications")) {
      const linkOnly = db
        .prepare(
          `SELECT dataset, deploy_to, description, links, publication_title,
                  publication_first_author, publication_last_author,
                  publication_author_count, publication_authors, publication_year,
                  publication_journal, publication_doi, publication_pmid,
                  publication_sspsygene_grants,
                  ${tagSelectSql(
                    (c) =>
                      c !== "anatomy_column" &&
                      columnExists(db, "link_only_publications", c),
                  )}
             FROM link_only_publications`,
        )
        .all() as Array<RawTagColumns & {
        dataset: string;
        deploy_to: string;
        description: string | null;
        links: string;
        publication_title: string | null;
        publication_first_author: string | null;
        publication_last_author: string | null;
        publication_author_count: number | null;
        publication_authors: string | null;
        publication_year: number | null;
        publication_journal: string | null;
        publication_doi: string;
        publication_pmid: string | null;
        publication_sspsygene_grants: string | null;
      }>;
      for (const r of linkOnly) {
        const existing = byDoi.get(r.publication_doi);
        const entry: PublicationEntry = existing ?? {
          doi: r.publication_doi,
          pmid: r.publication_pmid,
          title: r.publication_title,
          year: r.publication_year,
          journal: r.publication_journal,
          firstAuthor: r.publication_first_author,
          lastAuthor: r.publication_last_author,
          authorCount: r.publication_author_count,
          authors: parseStringArray(r.publication_authors),
          organisms: [],
          assays: [],
          sspsygeneGrants: parseStringArray(r.publication_sspsygene_grants),
          modelSystems: [],
          anatomy: [],
          tables: [],
          links: [],
          description: null,
          linkOnlyDestinations: [],
          restricted: true,
        };
        mergeTags(entry, parseTags(r));
        if (!existing) byDoi.set(r.publication_doi, entry);
        const destinationsForRow = r.deploy_to.split(",").filter(Boolean);
        for (const link of parseDatasetLinks(r.links)) {
          if (!entry.links.some((l) => l.url === link.url)) entry.links.push(link);
        }
        entry.description = entry.description ?? r.description;
        entry.linkOnlyDestinations = destinationsForRow;
        if (!isRestricted(destinationsForRow)) entry.restricted = false;
      }
    }

    // Year (newest first, unknown last), then first author — the same order
    // the SQL above produces for table-backed papers, re-applied so merged-in
    // link-only papers land in place rather than at the end. Plain `<` matches
    // SQLite's binary collation; Array.sort is stable, so ties keep SQL order.
    const publications = Array.from(byDoi.values()).sort((a, b) => {
      if (a.year !== b.year) {
        if (a.year == null) return 1;
        if (b.year == null) return -1;
        return b.year - a.year;
      }
      const fa = a.firstAuthor ?? "";
      const fb = b.firstAuthor ?? "";
      return fa < fb ? -1 : fa > fb ? 1 : 0;
    });

    setReadCacheHeaders(res);
    return res.status(200).json({ publications });
  } catch (err) {
    console.error("publications handler error", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
