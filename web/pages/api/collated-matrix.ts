import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDb, tableExists } from "@/lib/db";
import {
  emptyResponse,
  loadDatasetMetadata,
  loadGenesAndInfo,
  loadModalities,
} from "@/lib/collated-matrix/shared";
import { buildSummaryResponse } from "@/lib/collated-matrix/summary";
import { buildCollatedResponse } from "@/lib/collated-matrix/collated";
import { buildExpandedResponse } from "@/lib/collated-matrix/expanded";

/**
 * GET /api/collated-matrix — the collated cross-modality overview table
 * ("red table", epic #220, #213).
 *
 * Reads the materialization that `sspsygene overview-matrix` writes into its own
 * file (sspsygene-overview.db, ATTACHed as `overview`) rather than aggregating
 * live. Degradation: when the overview DB isn't attached (never built), the
 * matrix is empty (`meta.materialized:false`) rather than 500ing.
 */
const querySchema = z.object({
  colsPerDataset: z.coerce.number().int().min(1).max(200).default(25),
  mode: z.enum(["expanded", "summary", "collated"]).default("expanded"),
  /** Collated mode: how many readout columns (most convergent first). */
  readouts: z.coerce.number().int().min(1).max(500).default(100),
  /**
   * Expanded mode: show studies that declare condition columns (one perturbed
   * gene, several genotypes / time points) as one compact column per condition.
   * On by default; `compact=0` turns it off.
   */
  compact: z
    .enum(["0", "1"])
    .default("1")
    .transform((v) => v === "1"),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "collated-matrix",
    invalidQueryMessage: "Invalid query parameters",
  },
  ({ query }) => {
    const { colsPerDataset: K, mode, readouts, compact } = query;
    const db = getDb();
    // Absent overview DB → empty matrix, never a 500.
    if (!tableExists(db, "overview_matrix_genes", "overview")) {
      return emptyResponse(K, mode);
    }

    const summaryAvailable = tableExists(
      db,
      "overview_matrix_summary_columns",
      "overview",
    );
    const collatedAvailable = tableExists(
      db,
      "overview_matrix_collated_columns",
      "overview",
    );
    if (mode === "summary" && !summaryAvailable) {
      const empty = emptyResponse(K, mode);
      return {
        ...empty,
        meta: { ...empty.meta, collatedAvailable, materialized: true },
      };
    }
    if (mode === "collated" && !collatedAvailable) {
      const empty = emptyResponse(K, mode);
      return {
        ...empty,
        meta: { ...empty.meta, summaryAvailable, materialized: true },
      };
    }

    const { genes, byId, floor, topM, builtAt } = loadGenesAndInfo(db);

    if (mode === "collated") {
      return buildCollatedResponse({
        db,
        genes,
        byId,
        summaryAvailable,
        readouts,
        floor,
        topM,
        builtAt,
        K,
      });
    }

    const modalities = loadModalities(db);
    const { datasetMeta, datasetGroups } = loadDatasetMetadata(db);

    if (mode === "summary") {
      return buildSummaryResponse({
        db,
        genes,
        byId,
        modalities,
        datasetMeta,
        datasetGroups,
        collatedAvailable,
        floor,
        topM,
        builtAt,
        K,
      });
    }

    return buildExpandedResponse({
      db,
      genes,
      byId,
      modalities,
      datasetMeta,
      datasetGroups,
      summaryAvailable,
      collatedAvailable,
      compact,
      floor,
      topM,
      builtAt,
      K,
    });
  },
);
