import type Database from "better-sqlite3";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { fetchGeneSuggestions } from "@/lib/suggestions";
import {
  ALL_CONTROLS_SENTINEL_ID,
  parseLinkTablesForDirection,
  sanitizeIdentifier,
  type SearchDirection,
} from "@/lib/gene-query";

const optionalSymbol = z.preprocess(
  (v) => (v === undefined || v === "" ? null : v),
  z.string().max(128).nullable(),
);

const querySchema = z.object({
  perturbedSymbol: optionalSymbol,
  targetSymbol: optionalSymbol,
});

// Resolve a user-entered symbol to a central_gene_id, mirroring
// resolveSymbol() on the home page (index.tsx). Returns
// ALL_CONTROLS_SENTINEL_ID for the CONTROL pseudo-symbol so callers can
// expand it through the same kind='control' subquery used elsewhere.
function resolveSymbolToId(
  db: Database.Database,
  symbol: string,
  direction: SearchDirection,
): number | null {
  const trimmed = symbol.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === "CONTROL") {
    return ALL_CONTROLS_SENTINEL_ID;
  }
  const suggestions = fetchGeneSuggestions(db, trimmed, 8, direction);
  const exact =
    suggestions.find((s) => s.humanSymbol?.toUpperCase() === upper) ??
    suggestions.find(
      (s) =>
        !s.humanSymbol &&
        (s.mouseSymbols ?? []).some((m) => m.trim().toUpperCase() === upper),
    );
  const pick = exact ?? suggestions[0] ?? null;
  return pick?.centralGeneId ?? null;
}

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "gene-pair-exists",
  },
  ({ query }) => {
    const { perturbedSymbol, targetSymbol } = query;
    if (!perturbedSymbol || !targetSymbol) {
      return { exists: false };
    }

    const db = getDb();
    const perturbedId = resolveSymbolToId(db, perturbedSymbol, "perturbed");
    const targetId = resolveSymbolToId(db, targetSymbol, "target");
    if (perturbedId == null || targetId == null) {
      return { exists: false };
    }

    const tables = db
      .prepare(`SELECT link_tables FROM data_tables`)
      .all() as Array<{ link_tables: string | null }>;

    const allControls = `SELECT id FROM central_gene WHERE kind = 'control'`;
    const [pertCond, pertParams]: [string, number[]] =
      perturbedId === ALL_CONTROLS_SENTINEL_ID
        ? [`IN (${allControls})`, []]
        : [`= ?`, [perturbedId]];
    const [targCond, targParams]: [string, number[]] =
      targetId === ALL_CONTROLS_SENTINEL_ID
        ? [`IN (${allControls})`, []]
        : [`= ?`, [targetId]];

    for (const t of tables) {
      const raw = t.link_tables || "";
      const pertLT = parseLinkTablesForDirection(raw, "perturbed");
      const targLT = parseLinkTablesForDirection(raw, "target");
      if (pertLT.length !== 1 || targLT.length !== 1) continue;
      const p = sanitizeIdentifier(pertLT[0]);
      const tgt = sanitizeIdentifier(targLT[0]);

      const sql = `
        SELECT 1
        FROM ${p} p
        JOIN ${tgt} t ON t.id = p.id
        WHERE p.central_gene_id ${pertCond}
          AND t.central_gene_id ${targCond}
        LIMIT 1`;
      const hit = db.prepare(sql).get(...pertParams, ...targParams);
      if (hit) {
        return { exists: true };
      }
    }

    return { exists: false };
  },
);
