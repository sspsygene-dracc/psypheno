import { NextApiRequest, NextApiResponse } from "next";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { setReadCacheHeaders } from "@/lib/cache-headers";
import {
  sanitizeIdentifier,
  parseDisplayColumns,
  parseLinkTablesForDirection,
  buildBestOfColumnsExpr,
} from "@/lib/gene-query";

const bodySchema = z.object({
  centralGeneId: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  filterBy: z.enum(["pvalue", "fdr"]),
  sortBy: z.enum(["pvalue", "fdr"]),
  direction: z.enum(["target", "perturbed"]).optional(),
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

  const { centralGeneId, filterBy, sortBy } = parse.data;
  const direction = parse.data.direction ?? "target";

  try {
    const db = getDb();

    // Fetch all tables that have the relevant pvalue/fdr columns
    const allTables = db
      .prepare(
        `SELECT table_name, short_label, pvalue_column, fdr_column,
                link_tables, field_labels, column_labels, display_columns, scalar_columns
         FROM data_tables
         WHERE pvalue_column IS NOT NULL OR fdr_column IS NOT NULL
         ORDER BY id ASC`
      )
      .all() as Array<{
        table_name: string;
        short_label: string | null;
        pvalue_column: string | null;
        fdr_column: string | null;
        link_tables: string | null;
        field_labels: string | null;
        column_labels: string | null;
        display_columns: string;
        scalar_columns: string | null;
      }>;

    const results: Array<{
      tableName: string;
      shortLabel: string | null;
      pvalueColumn: string | null;
      fdrColumn: string | null;
      fieldLabels: Record<string, string> | null;
      columnLabels: Record<string, string> | null;
      displayColumns: string[];
      scalarColumns: string[];
      rows: Record<string, unknown>[];
      totalSignificantRows: number;
    }> = [];

    for (const t of allTables) {
      // Determine which columns to filter on (may be comma-separated)
      const filterColsRaw =
        filterBy === "pvalue" ? t.pvalue_column : t.fdr_column;
      if (!filterColsRaw) continue; // Table doesn't have the requested column

      // Determine which columns to sort by (fall back to filter columns)
      const sortColsRaw =
        sortBy === "pvalue"
          ? t.pvalue_column || t.fdr_column
          : t.fdr_column || t.pvalue_column;
      if (!sortColsRaw) continue;

      const baseTable = sanitizeIdentifier(t.table_name);
      const filterCols = filterColsRaw
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
        .map(sanitizeIdentifier);
      const sortCols = sortColsRaw
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
        .map(sanitizeIdentifier);
      if (filterCols.length === 0 || sortCols.length === 0) continue;
      const displayCols = parseDisplayColumns(t.display_columns);
      if (displayCols.length === 0) continue;

      const linkTableNames = parseLinkTablesForDirection(
        t.link_tables || "",
        direction,
      );
      if (linkTableNames.length === 0) continue;

      const subqueries = linkTableNames.map((lt) => {
        return `SELECT id FROM ${lt} WHERE central_gene_id = ?`;
      });
      const idSubquery =
        subqueries.length === 1 ? subqueries[0] : subqueries.join(" UNION ");
      const params = linkTableNames.map(() => String(centralGeneId));

      const selectCols = displayCols.map((c) => `b.${c}`).join(", ");

      // Build WHERE: any p-value column < 0.05
      const filterWhere = filterCols
        .map((c) => `(b.${c} IS NOT NULL AND b.${c} < 0.05)`)
        .join(" OR ");
      // Build ORDER BY: best (smallest) value across all sort columns, NULL
      // when they're all blank so NULLS LAST can sink those rows.
      const sortExpr = buildBestOfColumnsExpr(sortCols, "b");

      try {
        const query = `SELECT DISTINCT ${selectCols} FROM ${baseTable} b
          WHERE b.id IN (${idSubquery})
          AND (${filterWhere})
          ORDER BY ${sortExpr} ASC NULLS LAST
          LIMIT 500`;

        const rows = db.prepare(query).all(...params) as Record<
          string,
          unknown
        >[];

        if (rows.length === 0) continue;

        // Count total significant rows
        const countQuery = `SELECT COUNT(*) as cnt FROM (
          SELECT DISTINCT ${selectCols} FROM ${baseTable} b
          WHERE b.id IN (${idSubquery})
          AND (${filterWhere})
        )`;
        const countResult = db.prepare(countQuery).get(...params) as {
          cnt: number;
        };

        let fieldLabels: Record<string, string> | null = null;
        if (t.field_labels) {
          try {
            fieldLabels = JSON.parse(t.field_labels);
          } catch {
            fieldLabels = null;
          }
        }

        let columnLabels: Record<string, string> | null = null;
        if (t.column_labels) {
          try {
            columnLabels = JSON.parse(t.column_labels);
          } catch {
            columnLabels = null;
          }
        }

        results.push({
          tableName: t.table_name,
          shortLabel: t.short_label,
          pvalueColumn: t.pvalue_column,
          fdrColumn: t.fdr_column,
          fieldLabels,
          columnLabels,
          displayColumns: displayCols,
          scalarColumns: (t.scalar_columns || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          rows,
          totalSignificantRows: countResult.cnt,
        });
      } catch (innerErr) {
        console.error(`Query failed for table ${baseTable}`, innerErr);
      }
    }

    setReadCacheHeaders(res);
    return res.status(200).json({ centralGeneId, tables: results });
  } catch (err) {
    console.error("significant-rows handler error", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
