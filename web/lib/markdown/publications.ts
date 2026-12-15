import { columnExists, tableExists, type DbState } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import { parseDatasetLinks } from "@/lib/links";
import { parseJsonStringArray } from "@/lib/table-metadata";
import {
  fmtInt,
  formatDbBanner,
  getTableRowCount,
  mdTable,
  readDbStatus,
  truncateText,
} from "@/lib/markdown/format";

interface PubTableRow {
  table_name: string;
  medium_label: string | null;
  assay: string | null;
  organism: string | null;
  publication_title: string | null;
  publication_doi: string | null;
  publication_pmid: string | null;
  publication_year: number | null;
  publication_journal: string | null;
  publication_first_author: string | null;
  publication_last_author: string | null;
  publication_sspsygene_grants: string | null;
}

export function renderPublicationsMarkdown(
  state: Pick<DbState, "db" | "meta" | "overview">,
): string {
  const { db } = state;
  const status = readDbStatus(state);
  const destinations = loadDestinations(db);
  const titleCol = columnExists(db, "data_tables", "publication_title")
    ? "publication_title"
    : "NULL AS publication_title";
  const pmidCol = columnExists(db, "data_tables", "publication_pmid")
    ? "publication_pmid"
    : "NULL AS publication_pmid";

  const rows = db
    .prepare(
      `SELECT table_name, medium_label, assay, organism,
              ${titleCol}, publication_doi, ${pmidCol}, publication_year,
              publication_journal, publication_first_author, publication_last_author,
              publication_sspsygene_grants
         FROM data_tables
        ORDER BY publication_year DESC, publication_first_author ASC, table_name ASC`,
    )
    .all() as PubTableRow[];

  interface GroupedPub {
    key: string;
    doi: string | null;
    pmid: string | null;
    title: string | null;
    year: number | null;
    journal: string | null;
    firstAuthor: string | null;
    grants: Set<string>;
    tables: Array<{ name: string; rows: number; dests: string[] }>;
    extraLinks: string[];
  }

  const published = new Map<string, GroupedPub>();
  const unpublished: PubTableRow[] = [];

  for (const r of rows) {
    if (!r.publication_doi) {
      unpublished.push(r);
      continue;
    }
    const existing = published.get(r.publication_doi);
    const grants = parseJsonStringArray(r.publication_sspsygene_grants);
    const dests = destinations.get(r.table_name) ?? [];
    const nRows = getTableRowCount(db, r.table_name);
    if (existing) {
      existing.tables.push({ name: r.table_name, rows: nRows, dests });
      for (const g of grants) existing.grants.add(g);
      if (!existing.title && r.publication_title) existing.title = r.publication_title;
      if (!existing.pmid && r.publication_pmid) existing.pmid = r.publication_pmid;
    } else {
      published.set(r.publication_doi, {
        key: r.publication_doi,
        doi: r.publication_doi,
        pmid: r.publication_pmid,
        title: r.publication_title,
        year: r.publication_year,
        journal: r.publication_journal,
        firstAuthor: r.publication_first_author,
        grants: new Set(grants),
        tables: [{ name: r.table_name, rows: nRows, dests }],
        extraLinks: [],
      });
    }
  }

  // Merge link-only publications if present
  if (tableExists(db, "link_only_publications")) {
    const linkRows = db
      .prepare(
        `SELECT dataset, deploy_to, links, publication_title, publication_doi,
                publication_pmid, publication_year, publication_journal,
                publication_first_author, publication_sspsygene_grants
           FROM link_only_publications`,
      )
      .all() as Array<{
      dataset: string;
      deploy_to: string | null;
      links: string | null;
      publication_title: string | null;
      publication_doi: string | null;
      publication_pmid: string | null;
      publication_year: number | null;
      publication_journal: string | null;
      publication_first_author: string | null;
      publication_sspsygene_grants: string | null;
    }>;
    for (const lr of linkRows) {
      if (!lr.publication_doi) continue;
      const parsedLinks = parseDatasetLinks(lr.links).map(
        (l) => l.label ?? l.url,
      );
      const existing = published.get(lr.publication_doi);
      if (existing) {
        existing.extraLinks.push(...parsedLinks);
      } else {
        published.set(lr.publication_doi, {
          key: lr.publication_doi,
          doi: lr.publication_doi,
          pmid: lr.publication_pmid,
          title: lr.publication_title,
          year: lr.publication_year,
          journal: lr.publication_journal,
          firstAuthor: lr.publication_first_author,
          grants: new Set(parseJsonStringArray(lr.publication_sspsygene_grants)),
          tables: [],
          extraLinks: parsedLinks,
        });
      }
    }
  }

  const pubList = [...published.values()].sort((a, b) => {
    const ya = a.year ?? -1;
    const yb = b.year ?? -1;
    if (ya !== yb) return yb - ya;
    return (a.firstAuthor ?? "").localeCompare(b.firstAuthor ?? "");
  });

  const lines: string[] = [
    "# Psypheno Publications & Unpublished Datasets",
    "",
    formatDbBanner(status),
    "",
    `**${pubList.length}** published / preprint papers with DOI, plus **${unpublished.length}** unpublished / non-DOI table(s).`,
    "",
    `## Publications with DOI (${pubList.length})`,
    "",
    mdTable(
      ["Year", "First Author", "Journal", "DOI", "Grants", "Title", "Tables (Rows)"],
      pubList.map((p) => {
        const tblDesc =
          p.tables.length > 0
            ? p.tables
                .map((t) => `\`${t.name}\` (${fmtInt(t.rows)})`)
                .join(", ")
            : `*(link-only: ${p.extraLinks.join(", ") || "no table"})*`;
        return [
          p.year ? String(p.year) : "—",
          p.firstAuthor ?? "—",
          p.journal ?? "—",
          p.doi ?? "—",
          p.grants.size > 0 ? [...p.grants].join(", ") : "—",
          truncateText(p.title ?? "—", 70),
          tblDesc,
        ];
      }),
    ),
  ];

  if (unpublished.length > 0) {
    lines.push(
      "",
      `## Unpublished / Consortium Internal Tables (no DOI: ${unpublished.length})`,
      "",
      mdTable(
        ["Table", "deployTo", "Author / Lab", "Grants", "Rows", "Title"],
        unpublished.map((r) => [
          `\`${r.table_name}\``,
          (destinations.get(r.table_name) ?? []).join(",") || "—",
          r.publication_first_author ?? "—",
          parseJsonStringArray(r.publication_sspsygene_grants).join(", ") || "—",
          fmtInt(getTableRowCount(db, r.table_name)),
          truncateText(r.medium_label ?? r.publication_title ?? r.table_name, 70),
        ]),
        ["left", "left", "left", "left", "right", "left"],
      ),
    );
  }

  return lines.join("\n");
}
