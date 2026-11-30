import { NextApiRequest, NextApiResponse } from "next";
import { getDb, getMetaStatus, tableExists } from "@/lib/db";
import { setReadCacheHeaders } from "@/lib/cache-headers";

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

    // Dataset catalog: labels + per-table assay/condition/organism. Used only
    // to resolve display labels for the table names the meta DB reports as
    // contributing — the "which datasets fed the ranking" decision itself comes
    // from the meta DB (combined_pvalue_groups.source_table_names), not here.
    const rows = db
      .prepare(
        `SELECT table_name, short_label, medium_label, long_label, pvalue_column, fdr_column, effect_column, assay, condition, organism_key
         FROM data_tables
         WHERE pvalue_column IS NOT NULL OR fdr_column IS NOT NULL
         ORDER BY id ASC`
      )
      .all() as Array<{
        table_name: string;
        short_label: string | null;
        medium_label: string | null;
        long_label: string | null;
        pvalue_column: string | null;
        fdr_column: string | null;
        effect_column: string | null;
        assay: string | null;
        condition: string | null;
        organism_key: string | null;
      }>;

    // Also fetch assay type labels
    let assayTypeLabels: Record<string, string> = {};
    if (tableExists(db, "assay_types")) {
      try {
        const assayRows = db
          .prepare("SELECT key, label FROM assay_types")
          .all() as Array<{ key: string; label: string }>;
        assayTypeLabels = Object.fromEntries(
          assayRows.map((r) => [r.key, r.label])
        );
      } catch (err) {
        console.error("dataset-tables-with-pvalues assay_types query error", err);
      }
    }

    // Fetch condition type labels
    let conditionTypeLabels: Record<string, string> = {};
    if (tableExists(db, "condition_types")) {
      try {
        const diseaseRows = db
          .prepare("SELECT key, label FROM condition_types")
          .all() as Array<{ key: string; label: string }>;
        conditionTypeLabels = Object.fromEntries(
          diseaseRows.map((r) => [r.key, r.label])
        );
      } catch (err) {
        console.error("dataset-tables-with-pvalues condition_types query error", err);
      }
    }

    // Fetch organism type labels
    let organismTypeLabels: Record<string, string> = {};
    if (tableExists(db, "organism_types")) {
      try {
        const organismRows = db
          .prepare("SELECT key, label FROM organism_types")
          .all() as Array<{ key: string; label: string }>;
        organismTypeLabels = Object.fromEntries(
          organismRows.map((r) => [r.key, r.label])
        );
      } catch (err) {
        console.error("dataset-tables-with-pvalues organism_types query error", err);
      }
    }

    // Fetch available filter combinations from combined_pvalue_groups. Each
    // group carries the exact list of source tables that fed it
    // (source_table_names) — this is the authoritative "which datasets are in
    // the ranking" record, straight from the meta DB (#187).
    let combinedPvalueGroups: Array<{
      assayFilter: string | null;
      conditionFilter: string | null;
      organismFilter: string | null;
      direction: string;
      regulation: string;
      tableName: string | null;
      numSourceTables: number;
      sourceTableNames: string[];
    }> = [];
    if (
      getMetaStatus().attached &&
      tableExists(db, "combined_pvalue_groups", "meta")
    ) {
      try {
        const rawGroups = db
          .prepare("SELECT assay_filter, condition_filter, organism_filter, direction, regulation, table_name, num_source_tables, source_table_names FROM meta.combined_pvalue_groups")
          .all() as Array<{
            assay_filter: string | null;
            condition_filter: string | null;
            organism_filter: string | null;
            direction: string;
            regulation: string;
            table_name: string | null;
            num_source_tables: number;
            source_table_names: string | null;
          }>;
        combinedPvalueGroups = rawGroups.map((g) => ({
          assayFilter: g.assay_filter,
          conditionFilter: g.condition_filter,
          organismFilter: g.organism_filter,
          direction: g.direction,
          regulation: g.regulation,
          tableName: g.table_name,
          numSourceTables: g.num_source_tables,
          sourceTableNames: g.source_table_names
            ? g.source_table_names.split(",").map((s) => s.trim()).filter(Boolean)
            : [],
        }));
      } catch (err) {
        console.error("dataset-tables-with-pvalues combined_pvalue_groups query error", err);
      }
    }

    setReadCacheHeaders(res);
    return res.status(200).json({
      tables: rows.map((r) => ({
        tableName: r.table_name,
        shortLabel: r.short_label,
        mediumLabel: r.medium_label,
        longLabel: r.long_label,
        pvalueColumn: r.pvalue_column,
        fdrColumn: r.fdr_column,
        effectColumn: r.effect_column,
        assay: r.assay ? r.assay.split(",").map((s) => s.trim()).filter(Boolean) : null,
        condition: r.condition ? r.condition.split(",").map((s) => s.trim()).filter(Boolean) : null,
        organismKey: r.organism_key ? r.organism_key.split(",").map((s) => s.trim()).filter(Boolean) : null,
      })),
      assayTypeLabels,
      conditionTypeLabels,
      organismTypeLabels,
      combinedPvalueGroups,
      // Meta-analysis DB availability + freshness (#176), so /most-significant
      // can show a "not yet computed" / "last refreshed; datasets changed
      // since" banner without an extra round-trip.
      meta: getMetaStatus(),
    });
  } catch (err) {
    console.error("dataset-tables-with-pvalues handler error", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
