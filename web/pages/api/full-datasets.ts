import { withApiHandler } from "@/lib/api-handler";
import { columnExists, getDb } from "@/lib/db";
import { parseDatasetLinks } from "@/lib/links";
import { loadDestinations } from "@/lib/destinations";
import { parseTags, tagSelectSql, type RawTagColumns } from "@/lib/dataset-tags";
import { parseJsonStringArray, splitCsv } from "@/lib/table-metadata";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    errorLabel: "full-datasets",
  },
  () => {
    const db = getDb();
    const tagColumns = tagSelectSql((c) => columnExists(db, "data_tables", c));
    // organism_key and study_kind feed /regions; NULL for DBs that predate them.
    const optional = (c: string) =>
      columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;

    const rows = db
      .prepare(
        `SELECT table_name, short_label, medium_label, long_label, description, gene_columns, gene_species, display_columns, scalar_columns, link_tables,
                links, categories, source, assay, organism,
                publication_first_author, publication_last_author, publication_author_count, publication_authors,
                publication_year, publication_journal, publication_doi, publication_sspsygene_grants,
                preprocessing IS NOT NULL AS has_preprocessing,
                ${tagColumns}, ${optional("organism_key")}, ${optional("study_kind")}
         FROM data_tables
         ORDER BY table_name ASC`,
      )
      .all() as Array<
      {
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
        study_kind: string | null;
        experiment_type: string | null;
      } & RawTagColumns
    >;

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
        anatomy_map,
        anatomy_map_closure,
        stage,
        stage_detail,
        experiment_type,
        organism_key,
        study_kind,
        ...rest
      } = r;
      return {
        ...rest,
        links: parseDatasetLinks(links),
        publication_authors: parseJsonStringArray(publication_authors),
        publication_sspsygene_grants: parseJsonStringArray(
          publication_sspsygene_grants,
        ),
        has_preprocessing: has_preprocessing === 1,
        organism_key: splitCsv(organism_key),
        study_kind: study_kind ?? null,
        ...parseTags({
          model_system,
          anatomy,
          anatomy_closure,
          anatomy_column,
          anatomy_map,
          anatomy_map_closure,
          stage,
          stage_detail,
          experiment_type,
        }),
        destinations: destinations.get(r.table_name) ?? null,
      };
    });

    return { datasets };
  },
);
