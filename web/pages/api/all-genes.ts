import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { escapeLike } from "@/lib/gene-query";
import { splitCsv } from "@/lib/table-metadata";
import type { SearchSuggestion } from "@/state/SearchSuggestion";

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  q: z.string().max(100).default(""),
  sortBy: z.enum(["human_symbol", "num_datasets"]).default("num_datasets"),
  sortDir: z.enum(["asc", "desc"]).optional(),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "all-genes",
  },
  ({ query }) => {
    const { page, pageSize, sortBy: sortByRaw, sortDir: sortDirRaw } = query;
    const qRaw = query.q.trim();
    const q = qRaw.toLowerCase();
    const likePrefix = `${escapeLike(q)}%`;

    const db = getDb();

    const filters: string[] = [
      "cg.num_datasets > 0",     // always require datasets
      "cg.kind = 'gene'",        // exclude controls from the gene browser
    ];
    const params: string[] = [];
    if (q.length > 0) {
      filters.unshift(
        `(
          LOWER(cg.human_symbol) LIKE ? ESCAPE '\\'
          OR LOWER(cg.mouse_symbols) LIKE ? ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM extra_gene_synonyms s
            WHERE s.central_gene_id = cg.id AND LOWER(s.synonym) LIKE ? ESCAPE '\\'
          )
          OR EXISTS (
            SELECT 1 FROM extra_mouse_symbols s
            WHERE s.central_gene_id = cg.id AND LOWER(s.symbol) LIKE ? ESCAPE '\\'
          )
        )`,
      );
      params.push(likePrefix, likePrefix, likePrefix, likePrefix);
    }
    const whereSql = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

    const countSql = `SELECT COUNT(*) as cnt
                      FROM central_gene cg
                      ${whereSql}`;
    const countRow = db.prepare(countSql).get(...params) as
      | { cnt: number }
      | undefined;
    const total = countRow?.cnt ?? 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const offset = (page - 1) * pageSize;

    const VALID_SORT_COLUMNS: Record<
      string,
      { sql: string; defaultDir: "ASC" | "DESC" }
    > = {
      human_symbol: { sql: "cg.human_symbol COLLATE NOCASE", defaultDir: "ASC" },
      num_datasets: { sql: "cg.num_datasets", defaultDir: "DESC" },
    };
    const sortEntry = VALID_SORT_COLUMNS[sortByRaw];
    const sortDir =
      sortDirRaw === "asc"
        ? "ASC"
        : sortDirRaw === "desc"
          ? "DESC"
          : sortEntry.defaultDir;
    const nullsLast = "NULLS LAST";
    const tiebreaker =
      sortByRaw === "human_symbol"
        ? ", cg.num_datasets DESC"
        : ", cg.human_symbol COLLATE NOCASE ASC";

    const dataSql = `SELECT cg.id,
                     cg.human_symbol,
                     cg.mouse_symbols,
                     cg.human_synonyms,
                     cg.mouse_synonyms,
                     cg.num_datasets AS dataset_count
                     FROM central_gene cg
                     ${whereSql}
                     ORDER BY ${sortEntry.sql} ${sortDir} ${nullsLast}${tiebreaker}
                     LIMIT ? OFFSET ?`;

    const rows = db.prepare(dataSql).all(...params, pageSize, offset) as Array<{
      id: number;
      human_symbol: string | null;
      mouse_symbols: string | null;
      human_synonyms: string | null;
      mouse_synonyms: string | null;
      dataset_count: number;
    }>;

    const genes: SearchSuggestion[] = rows.map((r) => {
      const mouseSymbols = r.mouse_symbols ? splitCsv(r.mouse_symbols) : null;
      return {
        centralGeneId: r.id,
        searchQuery: "",
        displayLabel: r.human_symbol ?? mouseSymbols?.[0] ?? null,
        humanSymbol: r.human_symbol,
        mouseSymbols,
        humanSynonyms: r.human_synonyms ? splitCsv(r.human_synonyms) : null,
        mouseSynonyms: r.mouse_synonyms ? splitCsv(r.mouse_synonyms) : null,
        datasetCount: r.dataset_count,
        kind: "gene",
      };
    });

    return { genes, page, pageSize, total, totalPages, query: qRaw };
  },
);
