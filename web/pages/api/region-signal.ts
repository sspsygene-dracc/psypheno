import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { REGIONS_ENABLED } from "@/lib/features";
import { getDb, tableExists } from "@/lib/db";
import { fetchGeneSuggestions } from "@/lib/suggestions";
import {
  GANDAL_AREAS,
  GANDAL_SC_REGION_TO_LOBE,
  SHI_CLASS_MAP,
} from "@/lib/regions/signal-defs";

/**
 * GET /api/region-signal?gene=SYMBOL — quantitative per-region measurements
 * for one gene across the portal's regionally-resolved datasets:
 *
 *   Human:
 *     - gandal_2022_bulk_de_per_region: ASD and dup15q log2FC + FDR across
 *       Whole Cortex and 11 Brodmann areas (postmortem bulk RNA-seq).
 *     - gandal_2022_singlecell_de: per-(region, cell_type) ASD vs control
 *       DEGs across PFC, Parietal, Occipital (pre-filtered by authors to
 *       FDR < 0.01).
 *
 *   Mouse:
 *     - shi_2026_deseq2: per-(cell_type) perturbation DEGs (pre-filtered by
 *       authors to FDR < 0.05) partitioned into unambiguous single-region
 *       Allen structures vs multi-region / pan-brain cell classes.
 *     - mouse_perturb_deg & zheng_2026_deg: supplemental in vivo cortical
 *       perturbation DEG counts when the gene was perturbed there.
 *
 * All queries join through central_gene_id link tables so human symbols
 * (e.g. SETD1A) resolve to mouse orthologs (Setd1a) automatically.
 */

const symSchema = z.string().trim().min(1).max(64);
const querySchema = z
  .object({
    gene: symSchema.optional(),
    perturbed: symSchema.optional(),
    target: symSchema.optional(),
  })
  .refine((q) => q.gene || q.perturbed || q.target);

export type PairClassHit = {
  cellType: string;
  placement: "region" | "multi";
  regionKey?: string;
  spans: readonly string[];
  note: string;
  log2fc: number | null;
  fdr: number | null;
  pval: number | null;
};

export type PairRegionSignal = {
  regionKey: string;
  /** Strongest-magnitude log2FC among unambiguous cell classes in this region. */
  log2fc: number | null;
  minFdr: number | null;
  classes: PairClassHit[];
};

export type StatPair = {
  log2fc: number | null;
  fdr: number | null;
};

export type GandalAreaStat = {
  key: string;
  asd: StatPair;
  dup15q: StatPair;
};

export type GandalSingleCellHit = {
  region: string;
  lobeKey: string;
  cellType: string;
  log2fc: number | null;
  fdr: number | null;
  pvalue: number | null;
};

export type ShiTopDeg = {
  gene: string;
  log2fc: number | null;
  fdr: number | null;
};

export type ShiClassSignal = {
  cellType: string;
  placement: "region" | "multi";
  regionKey?: string;
  spans: readonly string[];
  note: string;
  nDegs: number;
  nUp: number;
  nDown: number;
  minFdr: number | null;
  maxAbsLog2fc: number | null;
  topDegs: ShiTopDeg[];
};

export type MouseRegionSignal = {
  regionKey: string;
  nDegs: number;
  nClassesWithHits: number;
  minFdr: number | null;
  maxAbsLog2fc: number | null;
  classes: ShiClassSignal[];
};

export type CorticalPerturbSummary = {
  tableName: string;
  label: string;
  nSig: number;
  nTested: number;
  nCellTypesSig: number;
};

export type RegionSignalResponse = {
  query: string;
  found: boolean;
  gene: {
    centralGeneId: number;
    symbol: string;
    humanSymbol: string | null;
    mouseSymbols: string[];
  } | null;
  perturbedGene: {
    centralGeneId: number;
    symbol: string;
    humanSymbol: string | null;
    mouseSymbols: string[];
  } | null;
  targetGene: {
    centralGeneId: number;
    symbol: string;
    humanSymbol: string | null;
    mouseSymbols: string[];
  } | null;
  human: {
    available: boolean;
    inTable: boolean;
    geneSymbolInTable: string | null;
    wholeCortex: { asd: StatPair; dup15q: StatPair } | null;
    areas: GandalAreaStat[];
    singleCell: {
      available: boolean;
      hits: GandalSingleCellHit[];
    };
  };
  mouse: {
    available: boolean;
    inShi: boolean;
    perturbationSymbolInShi: string | null;
    totalDegs: number;
    totalClassesWithHits: number;
    /** Only unambiguous single-region Allen structures. */
    regions: Record<string, MouseRegionSignal>;
    /** Multi-region / span-crossing / pan-brain classes with >= 1 DEG. */
    multiRegionClasses: ShiClassSignal[];
    /** Supplemental in vivo cortical perturbation tables (mouse_perturb_deg, zheng_2026_deg). */
    corticalPerturb: CorticalPerturbSummary[];
  };
  /** Exact perturbed -> target pair readout across Shi 2026 cell classes (when both perturbed & target are supplied). */
  pair: {
    available: boolean;
    totalHits: number;
    regions: Record<string, PairRegionSignal>;
    multiRegionClasses: PairClassHit[];
  } | null;
};

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function resolveGene(query: string) {
  const suggestions = fetchGeneSuggestions(query, 8).filter(
    (s) => s.centralGeneId >= 0,
  );
  const upper = query.toUpperCase();
  const pick =
    suggestions.find((s) => s.humanSymbol?.toUpperCase() === upper) ??
    suggestions.find((s) =>
      (s.mouseSymbols ?? []).some((m) => m.toUpperCase() === upper),
    ) ??
    suggestions[0] ??
    null;
  if (!pick) return null;
  return {
    centralGeneId: pick.centralGeneId,
    symbol: pick.displayLabel ?? pick.humanSymbol ?? query,
    humanSymbol: pick.humanSymbol,
    mouseSymbols: pick.mouseSymbols ?? [],
  };
}

const TOP_DEGS_PER_CLASS = 8;

export default withApiHandler(
  {
    methods: ["GET"],
    cache: "read",
    enabled: REGIONS_ENABLED,
    querySchema,
    errorLabel: "region-signal",
    invalidQueryMessage: "Invalid gene query",
  },
  ({ query }): RegionSignalResponse => {
    const perturbedGene = query.perturbed ? resolveGene(query.perturbed) : null;
    const targetGene = query.target ? resolveGene(query.target) : null;
    const eitherGene = !query.perturbed && !query.target && query.gene ? resolveGene(query.gene) : null;
    const primaryGene = targetGene ?? perturbedGene ?? eitherGene;
    const queryLabel =
      query.perturbed && query.target
        ? `${query.perturbed} → ${query.target}`
        : (query.perturbed ?? query.target ?? query.gene ?? "");

    const empty: RegionSignalResponse = {
      query: queryLabel,
      found: false,
      gene: null,
      perturbedGene,
      targetGene,
      human: {
        available: false,
        inTable: false,
        geneSymbolInTable: null,
        wholeCortex: null,
        areas: [],
        singleCell: { available: false, hits: [] },
      },
      mouse: {
        available: false,
        inShi: false,
        perturbationSymbolInShi: null,
        totalDegs: 0,
        totalClassesWithHits: 0,
        regions: {},
        multiRegionClasses: [],
        corticalPerturb: [],
      },
      pair: null,
    };

    const missingPert = !!query.perturbed && !perturbedGene;
    const missingTarg = !!query.target && !targetGene;
    if (!primaryGene || missingPert || missingTarg) return empty;

    const db = getDb();
    const humanCid = (targetGene ?? eitherGene)?.centralGeneId ?? null;
    const mouseCid = (perturbedGene ?? eitherGene)?.centralGeneId ?? null;

    // ── 1. Human: Gandal 2022 bulk per-Brodmann-area DE ──────────────────
    const hasGandalBulk =
      tableExists(db, "gandal_2022_bulk_de_per_region") &&
      tableExists(db, "gandal_2022_bulk_de_per_region__gene");
    let humanInTable = false;
    let geneSymbolInTable: string | null = null;
    let wholeCortex: { asd: StatPair; dup15q: StatPair } | null = null;
    let areas: GandalAreaStat[] = [];

    if (hasGandalBulk && humanCid !== null) {
      const areaCols = GANDAL_AREAS.flatMap((a) => [
        `b.asd_${a.colPrefix}_logfc`,
        `b.asd_${a.colPrefix}_fdr`,
        `b.dup15q_${a.colPrefix}_logfc`,
        `b.dup15q_${a.colPrefix}_fdr`,
      ]);
      const sql = `
        SELECT b.gene_symbol,
               b.wholecortex_asd_logfc, b.wholecortex_asd_fdr,
               b.wholecortex_dup15q_logfc, b.wholecortex_dup15q_fdr,
               ${areaCols.join(", ")}
          FROM gandal_2022_bulk_de_per_region b
          JOIN gandal_2022_bulk_de_per_region__gene l ON l.id = b.id
         WHERE l.central_gene_id = ?
         ORDER BY b.wholecortex_asd_fdr ASC NULLS LAST
         LIMIT 1
      `;
      const row = db.prepare(sql).get(humanCid) as Record<string, unknown> | undefined;
      if (row) {
        humanInTable = true;
        geneSymbolInTable = typeof row.gene_symbol === "string" ? row.gene_symbol : null;
        wholeCortex = {
          asd: {
            log2fc: num(row.wholecortex_asd_logfc),
            fdr: num(row.wholecortex_asd_fdr),
          },
          dup15q: {
            log2fc: num(row.wholecortex_dup15q_logfc),
            fdr: num(row.wholecortex_dup15q_fdr),
          },
        };
        areas = GANDAL_AREAS.map((a) => ({
          key: a.key,
          asd: {
            log2fc: num(row[`asd_${a.colPrefix}_logfc`]),
            fdr: num(row[`asd_${a.colPrefix}_fdr`]),
          },
          dup15q: {
            log2fc: num(row[`dup15q_${a.colPrefix}_logfc`]),
            fdr: num(row[`dup15q_${a.colPrefix}_fdr`]),
          },
        }));
      }
    }

    // ── 2. Human: Gandal 2022 single-cell per-(region, cell_type) DE ─────
    const hasGandalSc =
      tableExists(db, "gandal_2022_singlecell_de") &&
      tableExists(db, "gandal_2022_singlecell_de__gene");
    const scHits: GandalSingleCellHit[] = [];
    if (hasGandalSc && humanCid !== null) {
      const rows = db
        .prepare(
          `SELECT b.region, b.cell_type, b.log2fc, b.fdr, b.pvalue
             FROM gandal_2022_singlecell_de b
             JOIN gandal_2022_singlecell_de__gene l ON l.id = b.id
            WHERE l.central_gene_id = ?
            ORDER BY b.fdr ASC NULLS LAST, ABS(b.log2fc) DESC NULLS LAST
            LIMIT 200`,
        )
        .all(humanCid) as Array<{
        region: string;
        cell_type: string;
        log2fc: unknown;
        fdr: unknown;
        pvalue: unknown;
      }>;
      for (const r of rows) {
        const lobeKey = GANDAL_SC_REGION_TO_LOBE[r.region];
        if (!lobeKey) continue;
        scHits.push({
          region: r.region,
          lobeKey,
          cellType: r.cell_type,
          log2fc: num(r.log2fc),
          fdr: num(r.fdr),
          pvalue: num(r.pvalue),
        });
      }
    }

    // ── 3. Mouse: Shi 2026 whole-brain in vivo Perturb-seq ───────────────
    const hasShi =
      tableExists(db, "shi_2026_deseq2") &&
      tableExists(db, "shi_2026_deseq2__perturbation_gene");
    let inShi = false;
    let perturbationSymbolInShi: string | null = null;
    let totalDegs = 0;
    let totalClassesWithHits = 0;
    const mouseRegions: Record<string, MouseRegionSignal> = {};
    const multiRegionClasses: ShiClassSignal[] = [];

    if (hasShi && mouseCid !== null) {
      const aggRows = db
        .prepare(
          `SELECT b.cell_type,
                  MAX(b.perturbation) AS pert_sym,
                  COUNT(*) AS n_degs,
                  SUM(CASE WHEN b.log2fc > 0 THEN 1 ELSE 0 END) AS n_up,
                  SUM(CASE WHEN b.log2fc < 0 THEN 1 ELSE 0 END) AS n_down,
                  MIN(b.pval_adj) AS min_fdr,
                  MAX(ABS(b.log2fc)) AS max_abs_lfc
             FROM shi_2026_deseq2 b
             JOIN shi_2026_deseq2__perturbation_gene l ON l.id = b.id
            WHERE l.central_gene_id = ?
            GROUP BY b.cell_type
            ORDER BY n_degs DESC, min_fdr ASC NULLS LAST`,
        )
        .all(mouseCid) as Array<{
        cell_type: string;
        pert_sym: string | null;
        n_degs: number;
        n_up: number;
        n_down: number;
        min_fdr: unknown;
        max_abs_lfc: unknown;
      }>;

      if (aggRows.length > 0) {
        inShi = true;
        perturbationSymbolInShi = aggRows[0].pert_sym;
        totalClassesWithHits = aggRows.length;

        const topDegStmt = db.prepare(
          `SELECT b.gene, b.log2fc, b.pval_adj
             FROM shi_2026_deseq2 b
             JOIN shi_2026_deseq2__perturbation_gene l ON l.id = b.id
            WHERE l.central_gene_id = ? AND b.cell_type = ?
            ORDER BY b.pval_adj ASC NULLS LAST, ABS(b.log2fc) DESC NULLS LAST
            LIMIT ?`,
        );

        for (const r of aggRows) {
          totalDegs += r.n_degs;
          const topRows = topDegStmt.all(mouseCid, r.cell_type, TOP_DEGS_PER_CLASS) as Array<{
            gene: string;
            log2fc: unknown;
            pval_adj: unknown;
          }>;
          const topDegs: ShiTopDeg[] = topRows.map((tr) => ({
            gene: tr.gene,
            log2fc: num(tr.log2fc),
            fdr: num(tr.pval_adj),
          }));

          const meta = SHI_CLASS_MAP.get(r.cell_type);
          const cls: ShiClassSignal =
            meta && meta.placement === "region"
              ? {
                  cellType: r.cell_type,
                  placement: "region",
                  regionKey: meta.regionKey,
                  spans: [meta.regionKey],
                  note: meta.note,
                  nDegs: r.n_degs,
                  nUp: r.n_up ?? 0,
                  nDown: r.n_down ?? 0,
                  minFdr: num(r.min_fdr),
                  maxAbsLog2fc: num(r.max_abs_lfc),
                  topDegs,
                }
              : {
                  cellType: r.cell_type,
                  placement: "multi",
                  spans: meta ? meta.spans : [],
                  note:
                    meta?.note ??
                    "Unclassified cell class; not attributed to a single region.",
                  nDegs: r.n_degs,
                  nUp: r.n_up ?? 0,
                  nDown: r.n_down ?? 0,
                  minFdr: num(r.min_fdr),
                  maxAbsLog2fc: num(r.max_abs_lfc),
                  topDegs,
                };

          if (cls.placement === "region" && cls.regionKey) {
            const existing = mouseRegions[cls.regionKey];
            if (!existing) {
              mouseRegions[cls.regionKey] = {
                regionKey: cls.regionKey,
                nDegs: cls.nDegs,
                nClassesWithHits: 1,
                minFdr: cls.minFdr,
                maxAbsLog2fc: cls.maxAbsLog2fc,
                classes: [cls],
              };
            } else {
              existing.nDegs += cls.nDegs;
              existing.nClassesWithHits += 1;
              if (
                cls.minFdr !== null &&
                (existing.minFdr === null || cls.minFdr < existing.minFdr)
              ) {
                existing.minFdr = cls.minFdr;
              }
              if (
                cls.maxAbsLog2fc !== null &&
                (existing.maxAbsLog2fc === null ||
                  cls.maxAbsLog2fc > existing.maxAbsLog2fc)
              ) {
                existing.maxAbsLog2fc = cls.maxAbsLog2fc;
              }
              existing.classes.push(cls);
            }
          } else {
            multiRegionClasses.push(cls);
          }
        }
      }
    }

    // ── 4. Mouse: supplemental cortical perturbation tables ──────────────
    const corticalPerturb: CorticalPerturbSummary[] = [];
    const corticalSpecs = [
      {
        table: "mouse_perturb_deg",
        link: "mouse_perturb_deg__perturbation_gene",
        fallbackLabel: "Zheng et al. 2024 (in utero cortical Perturb-seq, P7)",
      },
      {
        table: "zheng_2026_deg",
        link: "zheng_2026_deg__perturbation_gene",
        fallbackLabel: "Zheng et al. 2026 (developing mouse cortex, P28)",
      },
    ];
    for (const spec of corticalSpecs) {
      if (mouseCid === null) break;
      if (!tableExists(db, spec.table) || !tableExists(db, spec.link)) continue;
      const metaRow = db
        .prepare(`SELECT medium_label FROM data_tables WHERE table_name = ?`)
        .get(spec.table) as { medium_label: string | null } | undefined;
      const row = db
        .prepare(
          `SELECT COUNT(*) AS n_tested,
                  SUM(CASE WHEN b.padj < 0.05 THEN 1 ELSE 0 END) AS n_sig,
                  COUNT(DISTINCT CASE WHEN b.padj < 0.05 THEN b.cell_type END) AS n_ct_sig
             FROM ${spec.table} b
             JOIN ${spec.link} l ON l.id = b.id
            WHERE l.central_gene_id = ?`,
        )
        .get(mouseCid) as { n_tested: number; n_sig: number | null; n_ct_sig: number | null } | undefined;
      if (row && row.n_tested > 0) {
        corticalPerturb.push({
          tableName: spec.table,
          label: metaRow?.medium_label ?? spec.fallbackLabel,
          nSig: row.n_sig ?? 0,
          nTested: row.n_tested,
          nCellTypesSig: row.n_ct_sig ?? 0,
        });
      }
    }

    // ── 5. Perturbed -> Target pair signal across Shi 2026 cell classes ──
    let pair: RegionSignalResponse["pair"] = null;
    if (perturbedGene && targetGene) {
      const hasShiPair = hasShi && tableExists(db, "shi_2026_deseq2__gene");
      const pairRegions: Record<string, PairRegionSignal> = {};
      const pairMulti: PairClassHit[] = [];
      let totalPairHits = 0;

      if (hasShiPair) {
        const pairRows = db
          .prepare(
            `SELECT b.cell_type, b.log2fc, b.pval_adj, b.pval
               FROM shi_2026_deseq2 b
               JOIN shi_2026_deseq2__perturbation_gene lp ON lp.id = b.id
               JOIN shi_2026_deseq2__gene lt ON lt.id = b.id
              WHERE lp.central_gene_id = ? AND lt.central_gene_id = ?
              ORDER BY b.pval_adj ASC NULLS LAST, ABS(b.log2fc) DESC NULLS LAST`,
          )
          .all(perturbedGene.centralGeneId, targetGene.centralGeneId) as Array<{
          cell_type: string;
          log2fc: unknown;
          pval_adj: unknown;
          pval: unknown;
        }>;

        totalPairHits = pairRows.length;
        for (const r of pairRows) {
          const meta = SHI_CLASS_MAP.get(r.cell_type);
          const lfc = num(r.log2fc);
          const fdr = num(r.pval_adj);
          const hit: PairClassHit =
            meta && meta.placement === "region"
              ? {
                  cellType: r.cell_type,
                  placement: "region",
                  regionKey: meta.regionKey,
                  spans: [meta.regionKey],
                  note: meta.note,
                  log2fc: lfc,
                  fdr,
                  pval: num(r.pval),
                }
              : {
                  cellType: r.cell_type,
                  placement: "multi",
                  spans: meta ? meta.spans : [],
                  note:
                    meta?.note ??
                    "Unclassified cell class; not attributed to a single region.",
                  log2fc: lfc,
                  fdr,
                  pval: num(r.pval),
                };

          if (hit.placement === "region" && hit.regionKey) {
            const existing = pairRegions[hit.regionKey];
            if (!existing) {
              pairRegions[hit.regionKey] = {
                regionKey: hit.regionKey,
                log2fc: lfc,
                minFdr: fdr,
                classes: [hit],
              };
            } else {
              if (
                lfc !== null &&
                (existing.log2fc === null || Math.abs(lfc) > Math.abs(existing.log2fc))
              ) {
                existing.log2fc = lfc;
              }
              if (fdr !== null && (existing.minFdr === null || fdr < existing.minFdr)) {
                existing.minFdr = fdr;
              }
              existing.classes.push(hit);
            }
          } else {
            pairMulti.push(hit);
          }
        }
      }

      pair = {
        available: hasShiPair,
        totalHits: totalPairHits,
        regions: pairRegions,
        multiRegionClasses: pairMulti,
      };
    }

    return {
      query: queryLabel,
      found: true,
      gene: primaryGene,
      perturbedGene,
      targetGene,
      human: {
        available: hasGandalBulk,
        inTable: humanInTable,
        geneSymbolInTable,
        wholeCortex,
        areas,
        singleCell: {
          available: hasGandalSc,
          hits: scHits,
        },
      },
      mouse: {
        available: hasShi,
        inShi,
        perturbationSymbolInShi,
        totalDegs,
        totalClassesWithHits,
        regions: mouseRegions,
        multiRegionClasses,
        corticalPerturb,
      },
      pair,
    };
  },
);
