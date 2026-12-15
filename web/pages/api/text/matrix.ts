import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderMatrixMarkdown } from "@/lib/markdown/matrix";

const querySchema = z.object({
  gene: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  format: z.string().max(32).optional(),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    querySchema,
    errorLabel: "text/matrix",
  },
  ({ res, query }) => {
    const state = getDbState();
    sendMarkdown(
      res,
      renderMatrixMarkdown(state, { gene: query.gene, limit: query.limit }),
    );
    return res;
  },
);
