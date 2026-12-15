import type Database from "better-sqlite3";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { REGIONS_ENABLED } from "@/lib/features";
import { columnExists, getDb, tableExists } from "@/lib/db";
import { fetchGeneSuggestions } from "@/lib/suggestions";
import {
  buildGeneQuery,
  parseDisplayColumns,
  parseLinkTablesForDirection,
  sanitizeIdentifier,
} from "@/lib/gene-query";
import { NOT_PERTURBED_TABLES, uberonClosureToRegionKeys } from "@/lib/brain-regions";
import { parseAnatomyMap } from "@/lib/dataset-tags";
import {
  GANDAL_SC_REGION_TO_LOBE,
  SHI_CLASS_MAP,
} from "@/lib/regions/signal-defs";

/**
 * GET /api/gene-regions — which tables a gene query matches, for the gene
 * view of /regions. Same semantics as the home page search:
 *
 *   ?perturbed=X            tables where X is a perturbed gene (the table's
 *                           perturbed-gene column);
 *   ?target=Y               tables where Y is a measured / target gene
 *                           (readout, DE gene, associated gene);
 *   ?perturbed=X&target=Y   tables with a row where X was perturbed and Y
 *                           measured (the home page's pair search);
 *   ?gene=Z                 old links: Z perturbed *or* measured.
 *
 * "Matched" means the gene appears there, not that it is significant. Tables
 * with a `not_perturbed_reason` (or in NOT_PERTURBED_TABLES) never match on
 * their perturbed column (it isn't a perturbation); they're listed under
 * `excluded` when they would have. For perturbed-only queries on
 * overview-matrix tables it adds the gene's significant / measured readout
 * counts. The page places the tables on the drawings with the same region
 * rules as the dataset view.
 */

const symbol = z.string().trim().min(1).max(64);
const querySchema = z
  .object({
    perturbed: symbol.optional(),
    target: symbol.optional(),
    gene: symbol.optional(),
  })
  .refine((q) => q.perturbed || q.target || q.gene);

export type GeneRef = {
  centralGeneId: number;
  symbol: string;
  humanSymbol: string | null;
};

/** How the query matched a table. */
export type GeneMatchRole = "perturbed" | "measured" | "pair";

export type GeneRegionsTable = {
  table: string;
  role: GeneMatchRole;
  /** Overview-matrix summary for a perturbed gene, when the table is a matrix source. */
  nSig?: number;
  nMeasured?: number;
  sigRule?: string;
  /**
   * Row-resolved human region keys for multi-region tables (e.g. shi_2026_deseq2,
   * gandal_2022_singlecell_de) so Dataset coverage paints only the structures
   * where the query actually matched rows.
   */
  regions?: string[];
};

export type GeneRegionsResponse = {
  perturbed: GeneRef | null;
  target: GeneRef | null;
  /** ?gene= alias: the gene, perturbed or measured. */
  either: GeneRef | null;
  /** Symbols in the query that matched no gene. */
  notFound: string[];
  tables: GeneRegionsTable[];
  /** Tables left out on purpose (`not_perturbed_reason` / `NOT_PERTURBED_TABLES`), with the reason. */
  excluded: Array<{ table: string; reason: string }>;
};

/** Same resolution as the home page: exact human symbol, exact mouse-only symbol, else the best suggestion. */
function resolve(db: Database.Database, query: string): GeneRef | null {
  const suggestions = fetchGeneSuggestions(db, query, 8).filter(
    (s) => s.centralGeneId >= 0,
  );
  const upper = query.toUpperCase();
  const pick =
    suggestions.find((s) => s.humanSymbol?.toUpperCase() === upper) ??
    suggestions.find(
      (s) =>
        !s.humanSymbol &&
        (s.mouseSymbols ?? []).some((m) => m.toUpperCase() === upper),
    ) ??
    suggestions[0] ??
    null;
  if (!pick) return null;
  return {
    centralGeneId: pick.centralGeneId,
    symbol: pick.displayLabel ?? pick.humanSymbol ?? query,
    humanSymbol: pick.humanSymbol,
  };
}

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    enabled: REGIONS_ENABLED,
    querySchema,
    errorLabel: "gene-regions",
    invalidQueryMessage: "Invalid query parameters",
  },
  ({ query: q }): GeneRegionsResponse => {
    const db = getDb();
    const pairMode = !!(q.perturbed || q.target);
    const perturbed = pairMode && q.perturbed ? resolve(db, q.perturbed) : null;
    const target = pairMode && q.target ? resolve(db, q.target) : null;
    const either = !pairMode && q.gene ? resolve(db, q.gene) : null;
    const notFound = [
      ...(pairMode && q.perturbed && !perturbed ? [q.perturbed] : []),
      ...(pairMode && q.target && !target ? [q.target] : []),
      ...(!pairMode && q.gene && !either ? [q.gene] : []),
    ];
    const empty: GeneRegionsResponse = {
      perturbed,
      target,
      either,
      notFound,
      tables: [],
      excluded: [],
    };
    if (notFound.length > 0) {
      return empty;
    }

    const optCol = (c: string) =>
      columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;
    const rows = db
      .prepare(
        `SELECT table_name, link_tables, display_columns,
                ${optCol("not_perturbed_reason")},
                ${optCol("anatomy_column")},
                ${optCol("anatomy_map")},
                ${optCol("anatomy_map_closure")}
           FROM data_tables
          ORDER BY table_name`,
      )
      .all() as Array<{
      table_name: string;
      link_tables: string | null;
      display_columns: string;
      not_perturbed_reason: string | null;
      anatomy_column: string | null;
      anatomy_map: string | null;
      anatomy_map_closure: string | null;
    }>;

    // One row with the given perturbed / target gene ids (either may be
    // null), exactly as the home page's gene search builds it.
    const buildForRow = (
      r: (typeof rows)[number],
      p: number | null,
      t: number | null,
    ) => {
      const displayCols = parseDisplayColumns(r.display_columns);
      if (displayCols.length === 0) return null;
      return buildGeneQuery({
        baseTable: sanitizeIdentifier(r.table_name),
        displayCols,
        linkTablesRaw: r.link_tables ?? "",
        perturbedCentralGeneId: p,
        targetCentralGeneId: t,
      });
    };

    const hasRow = (
      r: (typeof rows)[number],
      p: number | null,
      t: number | null,
    ): boolean => {
      const built = buildForRow(r, p, t);
      if (!built) return false;
      return !!db
        .prepare(`SELECT 1 ${built.fromAndWhere} LIMIT 1`)
        .get(...built.params);
    };

    // For multi-region tables whose rows carry region/cell-class identity
    // (either via DB-driven `anatomy_column` + `anatomy_map`, or fallback for
    // DBs predating `anatomy_map`), return the exact human region keys that
    // matched the gene query.
    const matchedRowRegions = (
      r: (typeof rows)[number],
      p: number | null,
      t: number | null,
    ): string[] | undefined => {
      const anatMap = parseAnatomyMap(r.anatomy_map);
      if (r.anatomy_column && anatMap) {
        let safeCol: string;
        try {
          safeCol = sanitizeIdentifier(r.anatomy_column);
        } catch {
          return undefined;
        }
        if (!columnExists(db, r.table_name, safeCol)) return undefined;
        const built = buildForRow(r, p, t);
        if (!built) return undefined;
        const anatClosure = parseAnatomyMap(r.anatomy_map_closure);
        const vals = db
          .prepare(`SELECT DISTINCT b.${safeCol} AS v ${built.fromAndWhere}`)
          .all(...built.params) as Array<{ v: string | null }>;
        const out = new Set<string>();
        for (const { v } of vals) {
          if (!v) continue;
          const ids = anatMap[v];
          if (!ids) continue;
          for (const k of uberonClosureToRegionKeys(ids, anatClosure?.[v], "human")) {
            out.add(k);
          }
        }
        return out.size > 0 ? Array.from(out) : undefined;
      }

      if (r.table_name !== "shi_2026_deseq2" && r.table_name !== "gandal_2022_singlecell_de") {
        return undefined;
      }
      const built = buildForRow(r, p, t);
      if (!built) return undefined;
      const col = r.table_name === "shi_2026_deseq2" ? "cell_type" : "region";
      if (!columnExists(db, r.table_name, col)) return undefined;
      const vals = db
        .prepare(`SELECT DISTINCT b."${col}" AS v ${built.fromAndWhere}`)
        .all(...built.params) as Array<{ v: string | null }>;
      const out = new Set<string>();
      for (const { v } of vals) {
        if (!v) continue;
        if (r.table_name === "shi_2026_deseq2") {
          const info = SHI_CLASS_MAP.get(v);
          if (info?.placement === "region") {
            if (info.regionKey !== "olfactory_bulb") out.add(info.regionKey);
          } else {
            out.add("brain");
          }
        } else {
          const lobe = GANDAL_SC_REGION_TO_LOBE[v];
          if (lobe) out.add(lobe);
        }
      }
      return out.size > 0 ? Array.from(out) : undefined;
    };
    const inLinkTables = (
      r: (typeof rows)[number],
      dir: "perturbed" | "target",
      id: number,
    ) =>
      parseLinkTablesForDirection(r.link_tables ?? "", dir).some(
        (lt) =>
          !!db
            .prepare(`SELECT 1 FROM ${lt} WHERE central_gene_id = ? LIMIT 1`)
            .get(id),
      );

    const tables: GeneRegionsTable[] = [];
    const excluded: GeneRegionsResponse["excluded"] = [];
    for (const r of rows) {
      const notPerturbed =
        r.not_perturbed_reason ?? NOT_PERTURBED_TABLES[r.table_name];
      if (either) {
        const isPert = inLinkTables(r, "perturbed", either.centralGeneId);
        const isMeas = inLinkTables(r, "target", either.centralGeneId);
        const eitherRegions = (): string[] | undefined => {
          const set = new Set<string>();
          if (isPert && !notPerturbed) {
            for (const k of matchedRowRegions(r, either.centralGeneId, null) ?? []) set.add(k);
          }
          if (isMeas) {
            for (const k of matchedRowRegions(r, null, either.centralGeneId) ?? []) set.add(k);
          }
          return set.size > 0 ? Array.from(set) : undefined;
        };
        if (isPert && notPerturbed) {
          excluded.push({ table: r.table_name, reason: notPerturbed });
          if (isMeas) {
            const regions = eitherRegions();
            tables.push({ table: r.table_name, role: "measured", ...(regions ? { regions } : {}) });
          }
        } else if (isPert) {
          const regions = eitherRegions();
          tables.push({ table: r.table_name, role: "perturbed", ...(regions ? { regions } : {}) });
        } else if (isMeas) {
          const regions = eitherRegions();
          tables.push({ table: r.table_name, role: "measured", ...(regions ? { regions } : {}) });
        }
        continue;
      }
      const p = perturbed?.centralGeneId ?? null;
      const t = target?.centralGeneId ?? null;
      if (!hasRow(r, p, t)) continue;
      if (p !== null && notPerturbed) {
        excluded.push({ table: r.table_name, reason: notPerturbed });
        continue;
      }
      const regions = matchedRowRegions(r, p, t);
      tables.push({
        table: r.table_name,
        role:
          p !== null && t !== null
            ? "pair"
            : p !== null
              ? "perturbed"
              : "measured",
        ...(regions ? { regions } : {}),
      });
    }

    // Readout counts for a perturbed gene (perturbed-only queries).
    const countsFor = perturbed && !target ? perturbed : either;
    if (
      countsFor &&
      tableExists(db, "overview_matrix_summary_cells", "overview") &&
      tableExists(db, "overview_matrix_summary_columns", "overview")
    ) {
      const summary = db
        .prepare(
          `SELECT c.source_table AS t, c.n_sig AS nSig, c.n_measured AS nMeasured, s.sig_rule AS sigRule
             FROM overview.overview_matrix_summary_cells c
             JOIN overview.overview_matrix_summary_columns s ON s.source_table = c.source_table
            WHERE c.central_gene_id = ?`,
        )
        .all(countsFor.centralGeneId) as Array<{
        t: string;
        nSig: number;
        nMeasured: number;
        sigRule: string;
      }>;
      for (const s of summary) {
        const tbl = tables.find((x) => x.table === s.t);
        if (tbl && tbl.role === "perturbed") {
          Object.assign(tbl, {
            nSig: s.nSig,
            nMeasured: s.nMeasured,
            sigRule: s.sigRule,
          });
        }
      }
    }

    return { ...empty, tables, excluded };
  },
);
