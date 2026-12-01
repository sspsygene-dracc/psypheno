import { z } from "zod";
import { HttpError, withApiHandler } from "@/lib/api-handler";
import { getDb } from "@/lib/db";
import { buildGeneQuery, ALL_CONTROLS_SENTINEL_ID } from "@/lib/gene-query";
import { effectCapFor, getVolcanoBackground } from "@/lib/volcano-background";

function optionalQueryInt(min: number, max = Number.MAX_SAFE_INTEGER) {
  return z.preprocess(
    (v) => {
      if (v === undefined || v === "") return undefined;
      if (typeof v !== "string" || !/^-?\d+$/.test(v)) return v;
      const n = Number(v);
      return Number.isSafeInteger(n) ? n : v;
    },
    z.number().int().min(min).max(max).optional(),
  );
}

// IDs are non-negative auto-increment ints in central_gene, plus the
// reserved sentinel for "all controls" — accept either, reject anything
// else by lower-bounding at the sentinel.
const querySchema = z.object({
  tableName: z.string().min(1).max(128).regex(/^[A-Za-z0-9_]+$/),
  perturbedCentralGeneId: optionalQueryInt(ALL_CONTROLS_SENTINEL_ID),
  targetCentralGeneId: optionalQueryInt(ALL_CONTROLS_SENTINEL_ID),
});

type GeneRow = {
  effect: number | null;
  pvalue: number | null;
  fdr: number | null;
  rowKey: string;
  effectCapped?: true;
};

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    querySchema,
    errorLabel: "effect-distribution",
  },
  ({ query }) => {
    const { tableName, perturbedCentralGeneId, targetCentralGeneId } = query;
    const db = getDb();

    // Everything except the orange-dot gene rows is independent of the
    // target gene and cached per table (lib/volcano-background.ts).
    const result = getVolcanoBackground(db, tableName, perturbedCentralGeneId);
    if (!result.ok) {
      throw new HttpError(404, result.error);
    }
    const bg = result.background;
    const { baseTable, displayCols, linkTablesRaw, effectCol, pvalueCol, fdrCol } = bg;

    // Orange-dot rows highlight the *target* gene (per #152). When only a
    // perturbed gene is given, the background already represents that
    // perturbation's experiment — there's no separate row to single out.
    // When both are given, intersect (target row WITHIN the perturbation's
    // background); same as gene-data's pair-search semantics. Per-gene tables
    // keep the whole-table background, so there the orange dot is the
    // perturbed gene's own row.
    const highlightPerturbed =
      bg.perGeneTable &&
      perturbedCentralGeneId != null &&
      perturbedCentralGeneId >= 0;
    const geneRows: GeneRow[] = [];
    if (targetCentralGeneId != null || highlightPerturbed) {
      const geneQuery = buildGeneQuery({
        baseTable,
        displayCols,
        linkTablesRaw,
        perturbedCentralGeneId,
        targetCentralGeneId: highlightPerturbed ? undefined : targetCentralGeneId,
      });
      if (geneQuery) {
        const fdrSelectGene = fdrCol ? `, b.${fdrCol} AS fdr` : `, NULL AS fdr`;
        const sql = `SELECT DISTINCT b.id, b.${effectCol} AS effect, b.${pvalueCol} AS pvalue${fdrSelectGene} ${geneQuery.fromAndWhere}`;
        const rows = db.prepare(sql).all(...geneQuery.params) as Array<{
          id: number;
          effect: number | null;
          pvalue: number | null;
          fdr: number | null;
        }>;
        for (const r of rows) {
          const effect = r.effect == null ? null : Number(r.effect);
          const effectCapped =
            effect != null && !Number.isNaN(effect) && !Number.isFinite(effect);
          geneRows.push({
            effect: effectCapped
              ? Math.sign(effect) * effectCapFor(db, baseTable, effectCol)
              : effect,
            pvalue: r.pvalue == null ? null : Number(r.pvalue),
            fdr: r.fdr == null ? null : Number(r.fdr),
            rowKey: String(r.id),
            ...(effectCapped ? { effectCapped } : {}),
          });
        }
      }
    }

    return {
      effectColumn: bg.effectColumn,
      // pvalueColumn names the y-axis source — when the table only ships
      // FDR, that's `qval`/etc., and the frontend renders `-log10(qval)`.
      pvalueColumn: pvalueCol,
      fdrColumn: bg.fdrColumn,
      nTotal: bg.nNonNull,
      nNonNull: bg.nNonNull,
      // Which gene a tooltip link should search by: "target" → /?target=SYM,
      // "perturbed" → /?perturbed=SYM. null when the table has no single
      // labelling link table (#189).
      labelDirection: bg.labelDirection,
      perGeneTable: bg.perGeneTable,
      volcanoPoints: bg.volcanoPoints,
      geneRows,
      fieldLabels: bg.fieldLabels,
    };
  },
);
