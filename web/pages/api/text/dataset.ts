import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import {
  renderDatasetDetailMarkdown,
  renderDatasetsCatalogMarkdown,
} from "@/lib/markdown/dataset";

const querySchema = z.object({
  table: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_]+$/)
    .optional(),
  tableName: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_]+$/)
    .optional(),
  filter: z.string().max(128).optional(),
  destination: z.enum(["dev", "int", "prod"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  format: z.string().max(32).optional(),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    querySchema,
    errorLabel: "text/dataset",
  },
  ({ res, query }) => {
    const state = getDbState();
    const targetTable = query.table ?? query.tableName;
    if (targetTable) {
      const md = renderDatasetDetailMarkdown(state, targetTable, {
        limit: query.limit,
      });
      if (!md) {
        sendMarkdown(
          res,
          `# Dataset Not Found\n\nTable \`${targetTable}\` is not present in this database. See \`/api/text/dataset\` for all available tables.`,
          404,
        );
        return res;
      }
      sendMarkdown(res, md);
      return res;
    }

    const md = renderDatasetsCatalogMarkdown(state, {
      filter: query.filter,
      destination: query.destination,
    });
    sendMarkdown(res, md);
    return res;
  },
);
