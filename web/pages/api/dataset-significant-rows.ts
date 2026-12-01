import { z } from "zod";
import { HttpError, withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import {
  sanitizeIdentifier,
  parseDisplayColumns,
  parseSourceColumnsForDirection,
  buildBestOfColumnsExpr,
} from "@/lib/gene-query";
import { parseTableLabels, splitCsv } from "@/lib/table-metadata";

function defaultedQueryInt(min: number, max: number, defaultVal: number) {
  return z.preprocess(
    (v) => {
      if (v === undefined) return defaultVal;
      if (typeof v !== "string" || !/^-?\d+$/.test(v)) return v;
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    },
    z.number().int().min(min).max(max),
  );
}

const querySchema = z.object({
  tableName: z.string().min(1).max(128).regex(/^[A-Za-z0-9_]+$/),
  page: defaultedQueryInt(1, 1_000_000, 1),
  pageSize: defaultedQueryInt(1, 100, 25),
  filterBy: z.enum(["pvalue", "fdr"]),
  sortBy: z.enum(["pvalue", "fdr"]),
  sortDir: z.enum(["asc", "desc"]).default("asc"),
  regulation: z.enum(["any", "up", "down"]).default("any"),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "dataset-significant-rows",
  },
  ({ query }) => {
    const { tableName, page, pageSize, filterBy, sortBy, sortDir, regulation } =
      query;
    const db = getDb();

    // Fetch table metadata (including gene_columns and link_tables in one query)
    const tableMeta = db
      .prepare(
        `SELECT table_name, short_label, medium_label, long_label, pvalue_column, fdr_column,
                effect_column, field_labels, column_labels, display_columns, scalar_columns,
                gene_columns, link_tables
         FROM data_tables
         WHERE table_name = ?
         AND (pvalue_column IS NOT NULL OR fdr_column IS NOT NULL)`,
      )
      .get(tableName) as
      | {
          table_name: string;
          short_label: string | null;
          medium_label: string | null;
          long_label: string | null;
          pvalue_column: string | null;
          fdr_column: string | null;
          effect_column: string | null;
          field_labels: string | null;
          column_labels: string | null;
          display_columns: string;
          scalar_columns: string | null;
          gene_columns: string | null;
          link_tables: string | null;
        }
      | undefined;

    if (!tableMeta) {
      throw new HttpError(404, "Table not found");
    }

    // pvalue_column/fdr_column may be comma-separated for multi-column tables
    const filterColsRaw =
      filterBy === "pvalue" ? tableMeta.pvalue_column : tableMeta.fdr_column;
    if (!filterColsRaw) {
      throw new HttpError(400, `Table has no ${filterBy} column`);
    }

    const sortColsRaw =
      sortBy === "pvalue"
        ? tableMeta.pvalue_column || tableMeta.fdr_column
        : tableMeta.fdr_column || tableMeta.pvalue_column;
    if (!sortColsRaw) {
      throw new HttpError(400, "No sortable column");
    }

    const baseTable = sanitizeIdentifier(tableMeta.table_name);
    const filterCols = splitCsv(filterColsRaw).map(sanitizeIdentifier);
    const sortCols = splitCsv(sortColsRaw).map(sanitizeIdentifier);
    if (filterCols.length === 0) {
      throw new HttpError(400, `Table has no ${filterBy} column`);
    }
    if (sortCols.length === 0) {
      throw new HttpError(400, "No sortable column");
    }
    const displayCols = parseDisplayColumns(tableMeta.display_columns);
    if (displayCols.length === 0) {
      throw new HttpError(400, "No display columns");
    }

    const scalarColumns = splitCsv(tableMeta.scalar_columns);

    // Up/down regulation requires this table to declare an effect_column;
    // if it doesn't, the dataset has nothing to show under that mode.
    if (regulation !== "any" && !tableMeta.effect_column) {
      return {
        tableName: tableMeta.table_name,
        shortLabel: tableMeta.short_label,
        mediumLabel: tableMeta.medium_label,
        longLabel: tableMeta.long_label,
        pvalueColumn: tableMeta.pvalue_column,
        fdrColumn: tableMeta.fdr_column,
        fieldLabels: null,
        columnLabels: null,
        displayColumns: displayCols,
        scalarColumns,
        geneColumns: [],
        perturbedGeneColumns: [],
        rows: [],
        totalRows: 0,
        page,
        pageSize,
      };
    }

    // Build WHERE: any p-value column < 0.05, plus optional sign filter.
    const pvalueWhere = filterCols
      .map((c) => `(${c} IS NOT NULL AND ${c} < 0.05)`)
      .join(" OR ");
    let signClause = "";
    if (regulation !== "any" && tableMeta.effect_column) {
      const effectCol = sanitizeIdentifier(tableMeta.effect_column);
      signClause =
        regulation === "up"
          ? ` AND ${effectCol} > 0`
          : ` AND ${effectCol} < 0`;
    }
    const filterWhere = `(${pvalueWhere})${signClause}`;
    // Build ORDER BY: best (smallest) value across all sort columns, NULL when
    // they're all blank so NULLS LAST can sink those rows in both directions.
    const sortExpr = buildBestOfColumnsExpr(sortCols);

    const selectCols = displayCols.map((c) => sanitizeIdentifier(c)).join(", ");
    const offset = (page - 1) * pageSize;

    const rows = db
      .prepare(
        `SELECT ${selectCols} FROM ${baseTable}
         WHERE ${filterWhere}
         ORDER BY ${sortExpr} ${sortDir === "desc" ? "DESC" : "ASC"} NULLS LAST
         LIMIT ? OFFSET ?`,
      )
      .all(pageSize, offset) as Record<string, unknown>[];

    const countResult = db
      .prepare(
        `SELECT COUNT(*) as cnt FROM ${baseTable}
         WHERE ${filterWhere}`,
      )
      .get() as { cnt: number };

    const { fieldLabels, columnLabels } = parseTableLabels(tableMeta);
    const geneColumns = splitCsv(tableMeta.gene_columns);
    const perturbedGeneColumns = parseSourceColumnsForDirection(
      tableMeta.link_tables || "",
      "perturbed",
    );

    return {
      tableName: tableMeta.table_name,
      shortLabel: tableMeta.short_label,
      mediumLabel: tableMeta.medium_label,
      longLabel: tableMeta.long_label,
      pvalueColumn: tableMeta.pvalue_column,
      fdrColumn: tableMeta.fdr_column,
      fieldLabels,
      columnLabels,
      displayColumns: displayCols,
      scalarColumns,
      geneColumns,
      perturbedGeneColumns,
      rows,
      totalRows: countResult.cnt,
      page,
      pageSize,
    };
  },
);
