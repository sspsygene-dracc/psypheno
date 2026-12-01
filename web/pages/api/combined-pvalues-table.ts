import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDb, getMetaStatus, tableExists } from "@/lib/db";
import { escapeLike, sanitizeIdentifier } from "@/lib/gene-query";

const VALID_METHODS = ["fisher", "cauchy", "hmp"] as const;

const METHOD_COLUMNS: Record<string, string> = {
  fisher: "fisher_pvalue",
  cauchy: "cauchy_pvalue",
  hmp: "hmp_pvalue",
};

const VALID_FLAGS = [
  "heat_shock",
  "lncrna",
  "mitochondrial_rna",
  "nimh_priority",
  "no_hgnc",
  "non_coding",
  "pseudogene",
  "ribosomal",
  "transcription_factor",
  "ubiquitin",
] as const;

/** Positive "show" flags — used for the "Show union of" filter. */
const SHOW_FLAGS = [
  "nimh_priority",
  "transcription_factor",
] as const;

/**
 * Gene biotype filter (#193). `lncrna` is always a strict subset of
 * `non_coding` in the data, so "non_coding" subsumes "lncrna".
 */
const VALID_BIOTYPES = ["any", "protein_coding", "non_coding", "lncrna"] as const;

function defaultedQueryInt(min: number, max: number, defaultVal: number) {
  return z.preprocess(
    (v) => {
      if (v === undefined) return defaultVal;
      if (typeof v !== "string" || !/^-?\d+$/.test(v)) return v;
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    },
    z.number().int().min(min).max(max),
  );
}

function queryBool(defaultVal: boolean) {
  return z.preprocess(
    (v) => {
      if (v === undefined) return defaultVal;
      if (v === "true") return true;
      if (v === "false") return false;
      return v;
    },
    z.boolean(),
  );
}

function queryFlagList(defaultFlags: readonly (typeof VALID_FLAGS)[number][]) {
  return z.preprocess(
    (v) => {
      if (v === undefined) return [...defaultFlags];
      const rawList = Array.isArray(v) ? v : [v];
      if (!rawList.every((item) => typeof item === "string")) return v;
      return rawList
        .flatMap((s) => s.split(","))
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
    },
    z.array(z.enum(VALID_FLAGS)).max(VALID_FLAGS.length),
  );
}

const optionalFacet = z.preprocess(
  (v) => (v === undefined || v === "" ? null : v),
  z.string().max(64).regex(/^[a-z0-9_]+$/).nullable(),
);

const querySchema = z.object({
  page: defaultedQueryInt(1, 1_000_000, 1),
  pageSize: defaultedQueryInt(1, 100, 25),
  method: z.enum(VALID_METHODS).default("hmp"),
  biotype: z.enum(VALID_BIOTYPES).default("any"),
  hideFlags: queryFlagList([]),
  showFlags: queryFlagList(SHOW_FLAGS),
  showOther: queryBool(true),
  assayFilter: optionalFacet,
  conditionFilter: optionalFacet,
  organismFilter: optionalFacet,
  geneSearch: z.string().max(50).regex(/^[A-Za-z0-9._-]*$/).default(""),
  direction: z.enum(["target", "perturbed"]).default("target"),
  regulation: z.enum(["any", "up", "down"]).default("any"),
});

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "combined-pvalues-table",
  },
  ({ query }) => {
    const {
      page,
      pageSize,
      method,
      biotype,
      hideFlags,
      showFlags,
      showOther,
      assayFilter,
      conditionFilter,
      organismFilter,
      geneSearch,
      direction,
      regulation,
    } = query;
    const methodCol = METHOD_COLUMNS[method];

    const db = getDb();

    // Combined-p-value tables live in the separate, ATTACHed meta DB (#176).
    // If it isn't present (instance hasn't run `sspsygene meta-analysis` yet),
    // there's nothing to rank — return a clear "not computed" signal rather
    // than 500ing on a missing table.
    if (!getMetaStatus().attached) {
      return {
        rows: [],
        totalRows: 0,
        page,
        pageSize,
        method,
        metaUnavailable: true,
        message:
          "The cross-study meta-analysis has not been computed for this " +
          "instance yet.",
      };
    }

    const offset = (page - 1) * pageSize;
    const hasLlm = tableExists(db, "llm_gene_results");
    const hasDesc = tableExists(db, "gene_descriptions");

    // Determine which combined p-values table to query. Every group is
    // direction-aware ("target" or "perturbed") and regulation-aware
    // ("any" / "up" / "down"); filter combinations look up the matching
    // table via meta.combined_pvalue_groups. Table names from the meta DB are
    // always qualified with the `meta.` schema so they never collide with a
    // stale same-named table in the main DB during a transitional deploy.
    const regSuffix = regulation === "any" ? "" : `_${regulation}`;
    let cpTable = `meta.gene_combined_pvalues_${direction}${regSuffix}`;
    let noTable = false;
    let numSourceTables = 0;
    if (assayFilter || conditionFilter || organismFilter) {
      const hasGroups = tableExists(db, "combined_pvalue_groups", "meta");
      if (hasGroups) {
        const group = db
          .prepare(
            `SELECT table_name, num_source_tables FROM meta.combined_pvalue_groups
             WHERE assay_filter IS ? AND condition_filter IS ? AND organism_filter IS ?
             AND direction = ? AND regulation = ?`,
          )
          .get(
            assayFilter ?? null,
            conditionFilter ?? null,
            organismFilter ?? null,
            direction,
            regulation,
          ) as
          | { table_name: string | null; num_source_tables: number }
          | undefined;
        if (group && group.table_name) {
          cpTable = `meta.${sanitizeIdentifier(group.table_name)}`;
          numSourceTables = group.num_source_tables;
        } else if (group) {
          // Group exists but no table (< 2 source tables)
          noTable = true;
          numSourceTables = group.num_source_tables;
        } else {
          noTable = true;
        }
      } else {
        noTable = true;
      }
    }

    if (noTable) {
      return {
        rows: [],
        totalRows: 0,
        page,
        pageSize,
        method,
        noTable: true,
        numSourceTables,
        message:
          numSourceTables === 1
            ? "Only one dataset matches this combination — no meta-analysis needed. Browse individual dataset results on the significant rows page."
            : "No datasets match this combination.",
      };
    }

    // Build WHERE conditions
    const conditions: string[] = [];
    const flagParams: string[] = [];

    // 0. Gene biotype filter (#193). `lncrna` is a strict subset of
    // `non_coding`, so "non_coding" matches lncRNAs too.
    if (biotype === "protein_coding") {
      conditions.push(
        "(cp.gene_flags IS NULL OR (cp.gene_flags NOT LIKE ? ESCAPE '\\' AND cp.gene_flags NOT LIKE ? ESCAPE '\\'))",
      );
      flagParams.push(
        `%${escapeLike("non_coding")}%`,
        `%${escapeLike("lncrna")}%`,
      );
    } else if (biotype === "non_coding") {
      conditions.push("cp.gene_flags LIKE ? ESCAPE '\\'");
      flagParams.push(`%${escapeLike("non_coding")}%`);
    } else if (biotype === "lncrna") {
      conditions.push("cp.gene_flags LIKE ? ESCAPE '\\'");
      flagParams.push(`%${escapeLike("lncrna")}%`);
    }

    // 1. Exclude genes with hidden flags
    if (hideFlags.length > 0) {
      const hideConds = hideFlags.map(() => "cp.gene_flags LIKE ? ESCAPE '\\'");
      conditions.push(
        `(cp.gene_flags IS NULL OR NOT (${hideConds.join(" OR ")}))`,
      );
      for (const flag of hideFlags) {
        flagParams.push(`%${escapeLike(flag)}%`);
      }
    }

    // 2. Show-flag inclusion filter (union logic)
    // Only active show flags from SHOW_FLAGS are considered.
    const activeShowFlags = showFlags.filter((f) =>
      (SHOW_FLAGS as readonly string[]).includes(f),
    );
    const allShowFlagsActive =
      activeShowFlags.length === SHOW_FLAGS.length && showOther;

    if (!allShowFlagsActive) {
      // Build: gene matches if it has ANY of the active show flags,
      // OR (if showOther) it has NONE of the show flags.
      const parts: string[] = [];
      for (const flag of activeShowFlags) {
        parts.push("cp.gene_flags LIKE ? ESCAPE '\\'");
        flagParams.push(`%${escapeLike(flag)}%`);
      }
      if (showOther) {
        // Gene has none of the show-category flags
        const noneConditions = SHOW_FLAGS.map(
          () =>
            "(cp.gene_flags IS NULL OR cp.gene_flags NOT LIKE ? ESCAPE '\\')",
        );
        parts.push(`(${noneConditions.join(" AND ")})`);
        for (const flag of SHOW_FLAGS) {
          flagParams.push(`%${escapeLike(flag)}%`);
        }
      }
      if (parts.length > 0) {
        conditions.push(`(${parts.join(" OR ")})`);
      } else {
        // Nothing selected — show nothing
        conditions.push("0");
      }
    }

    const flagWhere =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const llmSelect = hasLlm
      ? `, lr.pubmed_links AS llm_pubmed_links,
           lr.summary AS llm_summary,
           lr.search_date AS llm_search_date,
           lr.status AS llm_status`
      : `, NULL AS llm_pubmed_links,
           NULL AS llm_summary,
           NULL AS llm_search_date,
           NULL AS llm_status`;

    const descSelect = hasDesc
      ? `, gd.description AS gene_description`
      : `, NULL AS gene_description`;

    // Two-CTE approach: ranks are computed over the flag-filtered set,
    // then gene name search is applied as an outer filter so ranks stay stable.
    const geneSearchLike = geneSearch ? `${escapeLike(geneSearch)}%` : null;
    const geneSearchWhere = geneSearchLike
      ? "WHERE r.human_symbol LIKE ? ESCAPE '\\'"
      : "";
    const geneSearchParams = geneSearchLike ? [geneSearchLike] : [];

    const rows = db
      .prepare(
        `WITH filtered AS (
           SELECT cp.central_gene_id,
                  cp.${methodCol} AS method_pvalue,
                  cp.num_tables, cp.num_pvalues, cp.gene_flags
           FROM ${cpTable} cp
           ${flagWhere}
         ),
         ranked AS (
           SELECT ROW_NUMBER() OVER (ORDER BY f.method_pvalue ASC NULLS LAST) AS rank,
                  cg.human_symbol, f.central_gene_id, f.method_pvalue,
                  f.num_tables, f.num_pvalues, f.gene_flags
           FROM filtered f
           JOIN central_gene cg ON cg.id = f.central_gene_id
         )
         SELECT r.rank, r.central_gene_id, r.human_symbol, r.method_pvalue,
                r.num_tables, r.num_pvalues, r.gene_flags
                ${llmSelect}
                ${descSelect}
         FROM ranked r
         ${hasLlm ? "LEFT JOIN llm_gene_results lr ON lr.central_gene_id = r.central_gene_id" : ""}
         ${hasDesc ? "LEFT JOIN gene_descriptions gd ON gd.central_gene_id = r.central_gene_id" : ""}
         ${geneSearchWhere}
         ORDER BY r.method_pvalue ASC NULLS LAST
         LIMIT ? OFFSET ?`,
      )
      .all(...flagParams, ...geneSearchParams, pageSize, offset) as Array<
      Record<string, unknown>
    >;

    const countResult = geneSearchLike
      ? (db
          .prepare(
            `WITH filtered AS (
               SELECT cp.central_gene_id
               FROM ${cpTable} cp
               ${flagWhere}
             )
             SELECT COUNT(*) as cnt
             FROM filtered f
             JOIN central_gene cg ON cg.id = f.central_gene_id
             WHERE cg.human_symbol LIKE ? ESCAPE '\\'`,
          )
          .get(...flagParams, geneSearchLike) as { cnt: number })
      : (db
          .prepare(`SELECT COUNT(*) as cnt FROM ${cpTable} cp ${flagWhere}`)
          .get(...flagParams) as { cnt: number });

    return {
      rows,
      totalRows: countResult.cnt,
      page,
      pageSize,
      method,
    };
  },
);
