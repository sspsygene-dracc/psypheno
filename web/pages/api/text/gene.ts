import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDbState } from "@/lib/db";
import { sendMarkdown } from "@/lib/markdown/format";
import { renderGeneMarkdown } from "@/lib/markdown/gene";

const querySchema = z.object({
  gene: z.string().trim().min(1).max(64).optional(),
  perturbed: z.string().trim().min(1).max(64).optional(),
  target: z.string().trim().min(1).max(64).optional(),
  direction: z.enum(["all", "perturbed", "target"]).optional(),
  table: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9_]+$/)
    .optional(),
  limit: z.coerce.number().int().min(0).max(50).optional(),
  format: z.string().max(32).optional(),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "none",
    querySchema,
    errorLabel: "text/gene",
  },
  ({ res, query }) => {
    const symbol = query.gene ?? query.perturbed ?? query.target;
    if (!symbol) {
      sendMarkdown(
        res,
        "# Gene Query Required\n\nPass `?gene=<SYMBOL>` (or `?perturbed=<SYMBOL>` / `?target=<SYMBOL>`), e.g. `/api/text/gene?gene=SHANK3`.",
        400,
      );
      return res;
    }
    const direction =
      query.direction ??
      (query.perturbed && !query.gene && !query.target
        ? "perturbed"
        : query.target && !query.gene && !query.perturbed
          ? "target"
          : "all");

    const state = getDbState();
    const md = renderGeneMarkdown(state, {
      gene: symbol,
      direction,
      table: query.table,
      limit: query.limit,
    });
    if (!md) {
      sendMarkdown(
        res,
        `# Gene Not Found\n\nNo central gene matched \`${symbol}\` (checked human symbols, mouse symbols, and synonyms).`,
        404,
      );
      return res;
    }
    sendMarkdown(res, md);
    return res;
  },
);
