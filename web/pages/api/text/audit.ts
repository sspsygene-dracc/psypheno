import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderAuditMarkdown } from "@/lib/markdown/audit";

const querySchema = z.object({
  table: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_]+$/)
    .optional(),
  problemsOnly: z
    .enum(["0", "1", "true", "false"])
    .optional()
    .transform((v) => v === "1" || v === "true"),
  format: z.string().max(32).optional(),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    querySchema,
    errorLabel: "text/audit",
  },
  ({ res, query }) => {
    const state = getDbState();
    sendMarkdown(
      res,
      renderAuditMarkdown(state, {
        table: query.table,
        problemsOnly: query.problemsOnly,
      }),
    );
    return res;
  },
);
