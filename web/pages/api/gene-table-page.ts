import { z } from "zod";
import { HttpError, withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import {
  ALL_CONTROLS_SENTINEL_ID,
  sanitizeIdentifier,
  parseDisplayColumns,
  buildGeneQuery,
  queryPage,
  validateSortColumn,
  buildOrderByClause,
  type ApiSortMode,
} from "@/lib/gene-query";
import { splitCsv } from "@/lib/table-metadata";

function requiredQueryInt(min: number, max = Number.MAX_SAFE_INTEGER) {
  return z.preprocess(
    (v) => {
      if (typeof v !== "string" || !/^-?\d+$/.test(v)) return v;
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    },
    z.number().int().min(min).max(max),
  );
}

function optionalNullableQueryInt(min: number, max = Number.MAX_SAFE_INTEGER) {
  return z.preprocess(
    (v) => {
      if (v === undefined || v === "") return null;
      if (typeof v !== "string" || !/^-?\d+$/.test(v)) return v;
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    },
    z.number().int().min(min).max(max).nullable(),
  );
}

const querySchema = z.object({
  tableName: z.string().min(1).max(128).regex(/^[A-Za-z0-9_]+$/),
  page: requiredQueryInt(1, 1_000_000),
  perturbedCentralGeneId: optionalNullableQueryInt(ALL_CONTROLS_SENTINEL_ID),
  targetCentralGeneId: optionalNullableQueryInt(ALL_CONTROLS_SENTINEL_ID),
  sortBy: z.preprocess(
    (v) => (v === undefined || v === "" ? undefined : v),
    z.string().max(128).optional(),
  ),
  sortMode: z.preprocess(
    (v) => (v === undefined || v === "" ? undefined : v),
    z.enum(["asc", "desc", "asc_abs", "desc_abs"]).optional(),
  ),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "gene-table-page",
  },
  ({ query }) => {
    const {
      tableName,
      page,
      perturbedCentralGeneId,
      targetCentralGeneId,
      sortBy,
      sortMode,
    } = query;

    if (perturbedCentralGeneId == null && targetCentralGeneId == null) {
      throw new HttpError(400, "At least one gene ID is required");
    }

    const db = getDb();

    const t = db
      .prepare(
        `SELECT table_name, display_columns, scalar_columns, link_tables FROM data_tables WHERE table_name = ?`,
      )
      .get(tableName) as
      | {
          table_name: string;
          display_columns: string;
          scalar_columns: string | null;
          link_tables: string | null;
        }
      | undefined;

    if (!t) {
      throw new HttpError(400, `Table not found: ${tableName}`);
    }

    const baseTable = sanitizeIdentifier(t.table_name);
    const displayCols = parseDisplayColumns(t.display_columns);

    if (displayCols.length === 0) {
      throw new HttpError(400, "Table has no display columns");
    }

    const built = buildGeneQuery({
      baseTable,
      displayCols,
      linkTablesRaw: t.link_tables || "",
      perturbedCentralGeneId,
      targetCentralGeneId,
    });

    if (!built) {
      throw new HttpError(400, "Cannot query this table with the given parameters");
    }

    // Build ORDER BY clause if sort params provided
    let orderBy: string | undefined;
    if (sortBy && sortMode) {
      const validCol = validateSortColumn(sortBy, displayCols);
      if (validCol) {
        const scalarCols = new Set(splitCsv(t.scalar_columns));
        let mode = sortMode as ApiSortMode;
        // Only allow abs sort on scalar columns
        const isAbsMode = mode === "asc_abs" || mode === "desc_abs";
        if (isAbsMode && !scalarCols.has(validCol)) {
          mode = mode === "asc_abs" ? "asc" : "desc";
        }
        orderBy = buildOrderByClause({ column: validCol, mode, tableAlias: "b" });
      }
    }

    const result = queryPage(
      db,
      built.selectCols,
      built.fromAndWhere,
      built.params,
      page,
      orderBy,
    );

    return { tableName, ...result };
  },
);
