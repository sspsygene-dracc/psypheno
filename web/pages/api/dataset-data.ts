import { z } from "zod";
import { HttpError, withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import {
  sanitizeIdentifier,
  validateSortColumn,
  buildOrderByClause,
  buildFilterClause,
  parseDisplayColumns,
  parseSourceColumnsForDirection,
  pickDefaultSortColumn,
  type ApiSortMode,
} from "@/lib/gene-query";
import { parseDatasetLinks } from "@/lib/links";
import { parseTableLabels, splitCsv } from "@/lib/table-metadata";

const DATASET_PAGE_LIMIT = 10;

// Unfiltered row count per table, keyed on the Database instance so a
// load-db swap (new connection) invalidates it.
const rowCounts = new WeakMap<object, Map<string, number>>();
function cachedRowCount(
  db: object,
  tableName: string,
  count: () => number,
): number {
  let byTable = rowCounts.get(db);
  if (!byTable) {
    byTable = new Map();
    rowCounts.set(db, byTable);
  }
  let n = byTable.get(tableName);
  if (n === undefined) {
    n = count();
    byTable.set(tableName, n);
  }
  return n;
}

const MAX_FILTER_ENTRIES = 50;
const MAX_FILTER_KEY_LEN = 128;
const MAX_FILTER_VAL_LEN = 256;

const querySchema = z.object({
  tableName: z.string().min(1).max(128).regex(/^[A-Za-z0-9_]+$/),
  page: z.coerce.number().int().min(1).max(1_000_000).optional(),
  sortBy: z.string().max(128).optional(),
  sortMode: z.string().max(32).optional(),
  filters: z.string().max(8192).optional(),
});

function parseFilters(raw: string | undefined): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (Object.keys(out).length >= MAX_FILTER_ENTRIES) break;
      if (
        k.length <= MAX_FILTER_KEY_LEN &&
        typeof v === "string" &&
        v.length <= MAX_FILTER_VAL_LEN &&
        v.trim()
      ) {
        out[k] = v;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "dataset-data",
  },
  ({ query }) => {
    const tableName = sanitizeIdentifier(query.tableName);
    const page = query.page ?? 1;
    const db = getDb();

    const metadata = db
      .prepare(
        `SELECT display_columns, scalar_columns, description, short_label, medium_label, long_label,
                links, categories, source, assay, field_labels, column_labels, organism,
                gene_columns, link_tables, pvalue_column, fdr_column,
                publication_first_author, publication_last_author, publication_year,
                publication_journal, publication_doi, publication_pmid
         FROM data_tables WHERE table_name = ?`,
      )
      .get(tableName) as
      | {
          display_columns: string;
          scalar_columns: string | null;
          description: string | null;
          short_label: string | null;
          medium_label: string | null;
          long_label: string | null;
          links: string | null;
          categories: string | null;
          source: string | null;
          assay: string | null;
          field_labels: string | null;
          column_labels: string | null;
          organism: string | null;
          gene_columns: string | null;
          link_tables: string | null;
          pvalue_column: string | null;
          fdr_column: string | null;
          publication_first_author: string | null;
          publication_last_author: string | null;
          publication_year: number | null;
          publication_journal: string | null;
          publication_doi: string | null;
          publication_pmid: string | null;
        }
      | undefined;

    if (!metadata) {
      throw new HttpError(404, "Dataset not found");
    }

    const displayCols = parseDisplayColumns(metadata.display_columns);
    if (displayCols.length === 0) {
      throw new HttpError(400, "No display columns found");
    }

    const selectCols = displayCols.join(", ");
    const scalarCols = new Set(splitCsv(metadata.scalar_columns));

    const filterMap = parseFilters(query.filters);
    const filterSpec = buildFilterClause({
      filters: filterMap,
      displayColumns: displayCols,
      scalarColumns: scalarCols,
    });
    const whereClause = filterSpec.clause ? `WHERE ${filterSpec.clause}` : "";
    const filterParams = filterSpec.params;

    const countRows = () =>
      (
        db
          .prepare(`SELECT COUNT(*) as count FROM ${tableName} ${whereClause}`)
          .get(...filterParams) as { count: number } | undefined
      )?.count ?? 0;
    const totalRows = whereClause
      ? countRows()
      : cachedRowCount(db, tableName, countRows);
    const totalPages = Math.max(1, Math.ceil(totalRows / DATASET_PAGE_LIMIT));
    const effectivePage = Math.min(page, totalPages);
    const offset = (effectivePage - 1) * DATASET_PAGE_LIMIT;

    let orderByClause = "";
    let effectiveSortBy: string | null = null;
    let effectiveSortMode: ApiSortMode | "none" = "none";
    if (query.sortBy && query.sortMode) {
      const validModes = new Set(["asc", "desc", "asc_abs", "desc_abs"]);
      if (validModes.has(query.sortMode)) {
        const validCol = validateSortColumn(query.sortBy, displayCols);
        if (validCol) {
          let mode = query.sortMode as ApiSortMode;
          const isAbsMode = mode === "asc_abs" || mode === "desc_abs";
          if (isAbsMode && !scalarCols.has(validCol)) {
            mode = mode === "asc_abs" ? "asc" : "desc";
          }
          orderByClause = buildOrderByClause({ column: validCol, mode });
          effectiveSortBy = validCol;
          effectiveSortMode = mode;
        }
      }
    }
    if (!orderByClause) {
      const defaultSortCol = pickDefaultSortColumn({
        fdr_column: metadata.fdr_column,
        pvalue_column: metadata.pvalue_column,
      });
      const validCol = defaultSortCol
        ? validateSortColumn(defaultSortCol, displayCols)
        : null;
      if (validCol) {
        orderByClause = buildOrderByClause({ column: validCol, mode: "asc" });
        effectiveSortBy = validCol;
        effectiveSortMode = "asc";
      }
    }

    const sql = `SELECT ${selectCols} FROM ${tableName} ${whereClause} ${orderByClause} LIMIT ${DATASET_PAGE_LIMIT} OFFSET ${offset}`;
    const rows = db.prepare(sql).all(...filterParams) as Record<
      string,
      unknown
    >[];

    const links = parseDatasetLinks(metadata.links);
    const categories = splitCsv(metadata.categories);
    const assay = splitCsv(metadata.assay);
    const { fieldLabels, columnLabels } = parseTableLabels(metadata);

    return {
      tableName,
      page: effectivePage,
      pageSize: DATASET_PAGE_LIMIT,
      totalPages,
      description: metadata.description ?? null,
      shortLabel: metadata.short_label ?? null,
      mediumLabel: metadata.medium_label ?? null,
      longLabel: metadata.long_label ?? null,
      organism: metadata.organism ?? null,
      source: metadata.source ?? null,
      links,
      categories,
      assay,
      fieldLabels,
      columnLabels,
      publication: {
        firstAuthor: metadata.publication_first_author,
        lastAuthor: metadata.publication_last_author,
        year: metadata.publication_year,
        journal: metadata.publication_journal,
        doi: metadata.publication_doi,
        pmid: metadata.publication_pmid,
      },
      displayColumns: displayCols,
      scalarColumns: Array.from(scalarCols),
      geneColumns: splitCsv(metadata.gene_columns),
      perturbedGeneColumns: parseSourceColumnsForDirection(
        metadata.link_tables || "",
        "perturbed",
      ),
      pvalueColumn: metadata.pvalue_column ?? null,
      fdrColumn: metadata.fdr_column ?? null,
      rows,
      totalRows,
      sortBy: effectiveSortBy,
      sortMode: effectiveSortMode,
    };
  },
);
