import { NextApiRequest, NextApiResponse } from "next";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { setReadCacheHeaders } from "@/lib/cache-headers";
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

const bodySchema = z.object({
  tableName: z.string().min(1).max(128).regex(/^[A-Za-z0-9_]+$/),
  page: z.number().int().min(1).max(1_000_000),
  perturbedCentralGeneId: z
    .number()
    .int()
    .min(ALL_CONTROLS_SENTINEL_ID)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
  targetCentralGeneId: z
    .number()
    .int()
    .min(ALL_CONTROLS_SENTINEL_ID)
    .max(Number.MAX_SAFE_INTEGER)
    .nullable()
    .optional(),
  sortBy: z.string().max(128).optional(),
  sortMode: z.enum(["asc", "desc", "asc_abs", "desc_abs"]).optional(),
});

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse
) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const parse = bodySchema.safeParse(req.body);
  if (!parse.success) {
    return res.status(400).json({ error: "Invalid request body" });
  }

  const { tableName, page, perturbedCentralGeneId, targetCentralGeneId } = parse.data;

  if (perturbedCentralGeneId == null && targetCentralGeneId == null) {
    return res.status(400).json({ error: "At least one gene ID is required" });
  }

  try {
    const db = getDb();

    const t = db
      .prepare(
        `SELECT table_name, display_columns, scalar_columns, link_tables FROM data_tables WHERE table_name = ?`
      )
      .get(tableName) as {
        table_name: string;
        display_columns: string;
        scalar_columns: string | null;
        link_tables: string | null;
      } | undefined;

    if (!t) {
      return res.status(400).json({ error: `Table not found: ${tableName}` });
    }

    const baseTable = sanitizeIdentifier(t.table_name);
    const displayCols = parseDisplayColumns(t.display_columns);

    if (displayCols.length === 0) {
      return res.status(400).json({ error: "Table has no display columns" });
    }

    const query = buildGeneQuery({
      baseTable,
      displayCols,
      linkTablesRaw: t.link_tables || "",
      perturbedCentralGeneId,
      targetCentralGeneId,
    });

    if (!query) {
      return res.status(400).json({ error: "Cannot query this table with the given parameters" });
    }

    // Build ORDER BY clause if sort params provided
    let orderBy: string | undefined;
    if (parse.data.sortBy && parse.data.sortMode) {
      const validCol = validateSortColumn(parse.data.sortBy, displayCols);
      if (validCol) {
        const scalarCols = new Set(
          (t.scalar_columns || "").split(",").map((s) => s.trim()).filter(Boolean)
        );
        let mode = parse.data.sortMode as ApiSortMode;
        // Only allow abs sort on scalar columns
        const isAbsMode = mode === "asc_abs" || mode === "desc_abs";
        if (isAbsMode && !scalarCols.has(validCol)) {
          mode = mode === "asc_abs" ? "asc" : "desc";
        }
        orderBy = buildOrderByClause({ column: validCol, mode, tableAlias: "b" });
      }
    }

    const result = queryPage(db, query.selectCols, query.fromAndWhere, query.params, page, orderBy);

    setReadCacheHeaders(res);
    return res.status(200).json({ tableName, ...result });
  } catch (err) {
    console.error("gene-table-page handler error", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
