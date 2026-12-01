import { withApiHandler } from "@/lib/api-handler";
import { getDb, tableExists } from "@/lib/db";
import { parseJsonStringArray } from "@/lib/table-metadata";

// Modality taxonomy for the collated overview matrix (psypheno #211). The
// `modalities` table is written by load-db from data/datasets/globals.yaml.
// Each modality is a user-facing column: an ordered list of assay-type keys it
// covers plus an `alwaysShow` flag for the expensive low-output modalities that
// must render even with zero data. The /api/collated-matrix API (#212) consumes
// this to build the matrix columns.
export interface Modality {
  key: string;
  label: string;
  assayTypes: string[];
  alwaysShow: boolean;
}

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    errorLabel: "modalities",
  },
  () => {
    const db = getDb();

    let modalities: Modality[] = [];
    if (tableExists(db, "modalities")) {
      try {
        const rows = db
          .prepare(
            "SELECT key, label, assay_types, always_show FROM modalities " +
              "ORDER BY sort_order ASC",
          )
          .all() as Array<{
          key: string;
          label: string;
          assay_types: string;
          always_show: number;
        }>;
        modalities = rows.map((row) => ({
          key: row.key,
          label: row.label,
          assayTypes: parseJsonStringArray(row.assay_types),
          alwaysShow: Boolean(row.always_show),
        }));
      } catch (err) {
        console.error("modalities query error", err);
        modalities = [];
      }
    }

    return { modalities };
  },
);
