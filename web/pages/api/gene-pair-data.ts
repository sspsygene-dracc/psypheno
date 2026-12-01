import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { loadDestinations } from "@/lib/destinations";
import {
  ALL_CONTROLS_SENTINEL_ID,
  sanitizeIdentifier,
  parseDisplayColumns,
  parseSourceColumnsForDirection,
  buildGeneQuery,
  queryFirstPage,
  pickDefaultSortColumn,
  validateSortColumn,
  buildOrderByClause,
} from "@/lib/gene-query";
import { parseTableLabels, readLabelMap, splitCsv } from "@/lib/table-metadata";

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

const optionalFilter = z.preprocess(
  (v) => (v === undefined || v === "" ? null : v),
  z.string().max(64).nullable(),
);

const querySchema = z.object({
  perturbedCentralGeneId: optionalNullableQueryInt(ALL_CONTROLS_SENTINEL_ID),
  targetCentralGeneId: optionalNullableQueryInt(ALL_CONTROLS_SENTINEL_ID),
  // Optional dataset-level restrictors (#191). null / absent = no restriction.
  assay: optionalFilter,
  condition: optionalFilter,
  organism: optionalFilter,
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "gene-pair-data",
  },
  ({ query }) => {
    const {
      perturbedCentralGeneId,
      targetCentralGeneId,
      assay: assayFilter,
      condition: conditionFilter,
      organism: organismFilter,
    } = query;

    const db = getDb();
    // Per-table deployTo (#225) — drives the "not on production" badge on the
    // home page's per-dataset result sections.
    const destinations = loadDestinations(db);
    const tables = db
      .prepare(
        `SELECT table_name, short_label, medium_label, long_label, description, source, assay, condition, organism, organism_key, field_labels, column_labels, gene_columns, display_columns, scalar_columns, link_tables, pvalue_column, fdr_column, effect_column FROM data_tables ORDER BY id ASC`,
      )
      .all() as Array<{
      table_name: string;
      short_label: string | null;
      medium_label: string | null;
      long_label: string | null;
      description: string | null;
      source: string | null;
      assay: string | null;
      condition: string | null;
      organism: string | null;
      organism_key: string | null;
      field_labels: string | null;
      column_labels: string | null;
      display_columns: string;
      scalar_columns: string | null;
      link_tables: string | null;
      gene_columns: string;
      pvalue_column: string | null;
      fdr_column: string | null;
      effect_column: string | null;
    }>;

    type GeneTableResult = {
      tableName: string;
      // Instances this dataset's config.yaml allows it on (#225).
      destinations: string[] | null;
      shortLabel: string | null;
      mediumLabel: string | null;
      longLabel: string | null;
      description: string | null;
      source: string | null;
      assay: string[];
      organism: string | null;
      fieldLabels: Record<string, string> | null;
      columnLabels: Record<string, string> | null;
      displayColumns: string[];
      scalarColumns: string[];
      geneColumns: string[];
      perturbedGeneColumns: string[];
      pvalueColumn: string | null;
      fdrColumn: string | null;
      effectColumn: string | null;
      rows: Record<string, unknown>[];
      totalRows: number;
    };

    // Every table that has data for this gene (pre-restrictor), paired with the
    // axis values used to filter it. `availableAssays` etc. are computed from
    // this full set so the restrictor chips always reflect what the queried
    // gene actually has data for — not just what survives the current filter.
    const contributing: Array<{
      result: GeneTableResult;
      assay: string[];
      condition: string[];
      organismKey: string[];
    }> = [];

    for (const t of tables) {
      const baseTable = sanitizeIdentifier(t.table_name);
      const displayCols = parseDisplayColumns(t.display_columns);
      if (displayCols.length === 0) continue;

      const built = buildGeneQuery({
        baseTable,
        displayCols,
        linkTablesRaw: t.link_tables || "",
        perturbedCentralGeneId,
        targetCentralGeneId,
      });
      if (!built) continue;

      // Default sort: FDR (or pvalue) ascending. Tables without either keep
      // insertion order. (#86)
      let orderBy: string | undefined;
      const defaultSortCol = pickDefaultSortColumn({
        fdr_column: t.fdr_column,
        pvalue_column: t.pvalue_column,
      });
      if (defaultSortCol) {
        const validCol = validateSortColumn(defaultSortCol, displayCols);
        if (validCol) {
          orderBy = buildOrderByClause({
            column: validCol,
            mode: "asc",
            tableAlias: "b",
          });
        }
      }

      try {
        const result = queryFirstPage(
          db,
          built.selectCols,
          built.fromAndWhere,
          built.params,
          orderBy,
        );
        if (!result) continue;

        const { fieldLabels, columnLabels } = parseTableLabels(t);
        const assay = splitCsv(t.assay);
        contributing.push({
          assay,
          condition: splitCsv(t.condition),
          organismKey: splitCsv(t.organism_key),
          result: {
            tableName: t.table_name,
            destinations: destinations.get(t.table_name) ?? null,
            shortLabel: t.short_label ?? null,
            mediumLabel: t.medium_label ?? null,
            longLabel: t.long_label ?? null,
            description: t.description ?? null,
            source: t.source ?? null,
            assay,
            organism: t.organism ?? null,
            fieldLabels,
            columnLabels,
            displayColumns: displayCols,
            scalarColumns: splitCsv(t.scalar_columns),
            geneColumns: splitCsv(t.gene_columns),
            perturbedGeneColumns: parseSourceColumnsForDirection(
              t.link_tables || "",
              "perturbed",
            ),
            pvalueColumn: t.pvalue_column ?? null,
            fdrColumn: t.fdr_column ?? null,
            effectColumn: t.effect_column ?? null,
            rows: result.rows,
            totalRows: result.totalRows,
          },
        });
      } catch (innerErr) {
        console.error(`Pair query failed for table ${baseTable}`, innerErr);
      }
    }

    // Available axis values: union across every contributing table (#191).
    const uniqSorted = (vals: string[]) => [...new Set(vals)].sort();
    const availableAssays = uniqSorted(contributing.flatMap((c) => c.assay));
    const availableConditions = uniqSorted(
      contributing.flatMap((c) => c.condition),
    );
    const availableOrganisms = uniqSorted(
      contributing.flatMap((c) => c.organismKey),
    );

    // Apply the restrictor: a table survives only if it matches every active
    // axis. An empty/absent filter on an axis imposes no restriction there.
    const results = contributing
      .filter(
        (c) =>
          (!assayFilter || c.assay.includes(assayFilter)) &&
          (!conditionFilter || c.condition.includes(conditionFilter)) &&
          (!organismFilter || c.organismKey.includes(organismFilter)),
      )
      .map((c) => c.result);

    return {
      perturbedCentralGeneId,
      targetCentralGeneId,
      results,
      availableAssays,
      availableConditions,
      availableOrganisms,
      assayTypeLabels: readLabelMap(db, "assay_types"),
      conditionTypeLabels: readLabelMap(db, "condition_types"),
      organismTypeLabels: readLabelMap(db, "organism_types"),
    };
  },
);
