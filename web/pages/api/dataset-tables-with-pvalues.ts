import { withApiHandler } from "@/lib/api-handler";
import { getDb, getMetaStatus, tableExists } from "@/lib/db";
import { readLabelMap, splitCsv } from "@/lib/table-metadata";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    errorLabel: "dataset-tables-with-pvalues",
  },
  () => {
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
         ORDER BY id ASC`,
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

    const assayTypeLabels = readLabelMap(db, "assay_types");
    const conditionTypeLabels = readLabelMap(db, "condition_types");
    const organismTypeLabels = readLabelMap(db, "organism_types");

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
          .prepare(
            "SELECT assay_filter, condition_filter, organism_filter, direction, regulation, table_name, num_source_tables, source_table_names FROM meta.combined_pvalue_groups",
          )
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
          sourceTableNames: splitCsv(g.source_table_names),
        }));
      } catch (err) {
        console.error(
          "dataset-tables-with-pvalues combined_pvalue_groups query error",
          err,
        );
      }
    }

    return {
      tables: rows.map((r) => ({
        tableName: r.table_name,
        shortLabel: r.short_label,
        mediumLabel: r.medium_label,
        longLabel: r.long_label,
        pvalueColumn: r.pvalue_column,
        fdrColumn: r.fdr_column,
        effectColumn: r.effect_column,
        assay: r.assay ? splitCsv(r.assay) : null,
        condition: r.condition ? splitCsv(r.condition) : null,
        organismKey: r.organism_key ? splitCsv(r.organism_key) : null,
      })),
      assayTypeLabels,
      conditionTypeLabels,
      organismTypeLabels,
      combinedPvalueGroups,
      // Meta-analysis DB availability + freshness (#176), so /most-significant
      // can show a "not yet computed" / "last refreshed; datasets changed
      // since" banner without an extra round-trip.
      meta: getMetaStatus(),
    };
  },
);
