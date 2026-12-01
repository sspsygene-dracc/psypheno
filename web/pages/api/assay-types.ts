import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { readLabelMap } from "@/lib/table-metadata";

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    errorLabel: "assay-types",
  },
  () => {
    const db = getDb();
    const assayTypes = readLabelMap(db, "assay_types", { orderByKey: true });
    return { assayTypes };
  },
);
