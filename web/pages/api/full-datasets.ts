import { NextApiRequest, NextApiResponse } from "next";
import { columnExists, getDb } from "@/lib/db";
import { setReadCacheHeaders } from "@/lib/cache-headers";
import { parseDatasetLinks } from "@/lib/links";
import { loadDestinations } from "@/lib/destinations";
import { parseTags, tagSelectSql, type RawTagColumns } from "@/lib/dataset-tags";

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const db = getDb();
    const tagColumns = tagSelectSql((c) => columnExists(db, "data_tables", c));
    // organism_key feeds /regions (species of the samples, and
    // perturbation vs case-control); NULL for a DB that predates them.
    const optional = (c: string) =>
      columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;

    const rows = db
      .prepare(
        `SELECT table_name, short_label, medium_label, long_label, description, gene_columns, gene_species, display_columns, scalar_columns, link_tables,
                links, categories, source, assay, organism,
                publication_first_author, publication_last_author, publication_author_count, publication_authors,
                publication_year, publication_journal, publication_doi, publication_sspsygene_grants,
                preprocessing IS NOT NULL AS has_preprocessing,
                ${tagColumns}, ${optional("organism_key")}
         FROM data_tables
         ORDER BY table_name ASC`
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
      publication_first_author: string | null;
      publication_last_author: string | null;
      publication_author_count: number | null;
      publication_authors: string | null;
      publication_year: number | null;
      publication_journal: string | null;
      publication_doi: string | null;
      publication_sspsygene_grants: string | null;
      has_preprocessing: 0 | 1;
      organism_key: string | null;
      experiment_type: string | null;
    } & RawTagColumns>;

    // Per-table deployTo (#225) — drives the "not on production" badge.
    const destinations = loadDestinations(db);

    const datasets = rows.map((r) => {
      const {
        publication_authors,
        publication_sspsygene_grants,
        links,
        has_preprocessing,
        model_system,
        anatomy,
        anatomy_closure,
        anatomy_column,
        stage,
        stage_detail,
        experiment_type,
        organism_key,
        ...rest
      } = r;
      let authors: string[] = [];
      if (publication_authors) {
        try {
          const parsed = JSON.parse(publication_authors);
          if (Array.isArray(parsed)) authors = parsed.map(String);
        } catch {
          // ignore malformed JSON
        }
      }
      let grants: string[] = [];
      if (publication_sspsygene_grants) {
        try {
          const parsed = JSON.parse(publication_sspsygene_grants);
          if (Array.isArray(parsed)) grants = parsed.map(String);
        } catch {
          // ignore malformed JSON
        }
      }
      return {
        ...rest,
        links: parseDatasetLinks(links),
        publication_authors: authors,
        publication_sspsygene_grants: grants,
        has_preprocessing: has_preprocessing === 1,
        organism_key: organism_key
          ? organism_key.split(",").map((k) => k.trim()).filter(Boolean)
          : [],
        ...parseTags({
          model_system,
          anatomy,
          anatomy_closure,
          anatomy_column,
          stage,
          stage_detail,
          experiment_type,
        }),
        destinations: destinations.get(r.table_name) ?? null,
      };
    });

    setReadCacheHeaders(res);
    return res.status(200).json({ datasets });
  } catch (err) {
    console.error("full-datasets handler error", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}

