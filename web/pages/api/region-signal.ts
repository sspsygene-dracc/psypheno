import type Database from "better-sqlite3";
import { z } from "zod";
import { withApiHandler } from "@/lib/api-handler";
import { REGIONS_ENABLED } from "@/lib/features";
import { columnExists, getDb, tableExists } from "@/lib/db";
import { fetchGeneSuggestions } from "@/lib/suggestions";
import {
  buildBestOfColumnsExpr,
  buildGeneQuery,
  parseDisplayColumns,
  sanitizeIdentifier,
} from "@/lib/gene-query";
import {
  NOT_PERTURBED_TABLES,
  datasetSource,
  placeOnView,
  uberonClosureToRegionKeys,
  type RegionDataset,
  type SourceKey,
} from "@/lib/brain-regions";
import { parseAnatomyMap, type AnatomyTerm } from "@/lib/dataset-tags";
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

/**
 * One study's contribution in one brain region (or coarse brain bucket) for
 * the SSPsyGene-wide "Effects across studies" mode — mirroring the Overview
 * Matrix's "by readout across studies" k/n + direction-agreement summary.
 */
export type StudyRegionEffect = {
  tableName: string;
  label: string;
  source: SourceKey;
  modelSystem: string | null;
  /** Human drawn region key OR coarse bucket ("cortex" | "forebrain" | "brain"). */
  regionKey: string;
  significant: boolean;
  sigRule: "fdr<0.05" | "p<0.05";
  nRows: number;
  nSigRows: number;
  bestFdr: number | null;
  bestPval: number | null;
  bestEffect: number | null;
  direction: "up" | "down" | "mixed" | null;
  significantOnly?: boolean;
  note?: string;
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
  /** SSPsyGene-wide per-(study, region) effects across all brain-tagged datasets with stats. */
  studies: StudyRegionEffect[];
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

function resolveGene(db: Database.Database, query: string) {
  const suggestions = fetchGeneSuggestions(db, query, 8).filter(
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

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function parseColList(raw: string | null, db: ReturnType<typeof getDb>, table: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed || !/^\w+$/.test(trimmed)) continue;
    const safe = sanitizeIdentifier(trimmed);
    if (columnExists(db, table, safe)) out.push(safe);
  }
  return out;
}

function calcDirection(
  nUp: number,
  nDown: number,
): "up" | "down" | "mixed" | null {
  if (nUp > 0 && nDown > 0) return "mixed";
  if (nUp > 0) return "up";
  if (nDown > 0) return "down";
  return null;
}

const SHI_HUMAN_DRAWN_REGIONS = [
  "cortex",
  "hippocampus",
  "striatum",
  "thalamus",
  "midbrain",
  "cerebellum",
] as const;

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
    const db = getDb();
    const perturbedGene = query.perturbed ? resolveGene(db, query.perturbed) : null;
    const targetGene = query.target ? resolveGene(db, query.target) : null;
    const eitherGene = !query.perturbed && !query.target && query.gene ? resolveGene(db, query.gene) : null;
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
      studies: [],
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

    // ── 6. SSPsyGene-wide per-(study, region) effects across all datasets ─
    const studies: StudyRegionEffect[] = [];
    const pCid = perturbedGene?.centralGeneId ?? null;
    const tCid = (targetGene ?? eitherGene)?.centralGeneId ?? null;
    const hasDataTables = tableExists(db, "data_tables");

    if (hasDataTables) {
      const optCol = (c: string) =>
        columnExists(db, "data_tables", c) ? c : `NULL AS ${c}`;
      const catalog = db
        .prepare(
          `SELECT table_name,
                  ${optCol("short_label")},
                  ${optCol("medium_label")},
                  ${optCol("gene_species")},
                  ${optCol("organism_key")},
                  ${optCol("model_system")},
                  ${optCol("anatomy")},
                  ${optCol("anatomy_closure")},
                  ${optCol("link_tables")},
                  ${optCol("display_columns")},
                  ${optCol("fdr_column")},
                  ${optCol("pvalue_column")},
                  ${optCol("effect_column")},
                  ${optCol("significant_only")},
                  ${optCol("not_perturbed_reason")},
                  ${optCol("anatomy_column")},
                  ${optCol("anatomy_map")},
                  ${optCol("anatomy_map_closure")}
             FROM data_tables
            ORDER BY table_name`,
        )
        .all() as Array<{
        table_name: string;
        short_label: string | null;
        medium_label: string | null;
        gene_species: string | null;
        organism_key: string | null;
        model_system: string | null;
        anatomy: string | null;
        anatomy_closure: string | null;
        link_tables: string | null;
        display_columns: string | null;
        fdr_column: string | null;
        pvalue_column: string | null;
        effect_column: string | null;
        significant_only: string | null;
        not_perturbed_reason: string | null;
        anatomy_column: string | null;
        anatomy_map: string | null;
        anatomy_map_closure: string | null;
      }>;

      const labelOf = (r: (typeof catalog)[number]) =>
        r.medium_label || r.short_label || r.table_name;

      for (const r of catalog) {
        if (!tableExists(db, r.table_name)) continue;
        const anatomy = parseJsonArray<AnatomyTerm>(r.anatomy);
        if (anatomy.length === 0) continue;
        const anatomyClosure = parseJsonArray<string>(r.anatomy_closure);
        const orgKeys = (r.organism_key ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const anatomyMap = parseAnatomyMap(r.anatomy_map);
        const anatomyMapClosure = parseAnatomyMap(r.anatomy_map_closure);
        const ds: RegionDataset = {
          table_name: r.table_name,
          gene_species: r.gene_species ?? "human",
          organism_key: orgKeys.length > 0 ? orgKeys : null,
          model_system: r.model_system,
          anatomy,
          anatomy_closure: anatomyClosure,
          anatomy_column: r.anatomy_column,
          anatomy_map: anatomyMap,
          anatomy_map_closure: anatomyMapClosure,
        };
        const source = datasetSource(ds);
        if (!source) continue;

        const placedRegions = placeOnView(ds, "human").filter((k) => k !== "none");
        if (placedRegions.length === 0) continue;

        const notPert =
          r.not_perturbed_reason ?? NOT_PERTURBED_TABLES[r.table_name];
        if (pCid !== null && notPert) continue;

        const studyLabel = labelOf(r);

        // (a) Gandal 2022 bulk per-Brodmann-area: exact per-lobe stats
        if (r.table_name === "gandal_2022_bulk_de_per_region") {
          if (pCid !== null || !humanInTable) continue;
          const byLobe = new Map<string, GandalAreaStat[]>();
          for (const aDef of GANDAL_AREAS) {
            const st = areas.find((x) => x.key === aDef.key);
            if (!st) continue;
            const list = byLobe.get(aDef.lobeKey) ?? [];
            list.push(st);
            byLobe.set(aDef.lobeKey, list);
          }
          for (const [lobeKey, lobeStats] of byLobe.entries()) {
            let nSig = 0;
            let bestFdr: number | null = null;
            let bestEff: number | null = null;
            let nUp = 0;
            let nDown = 0;
            for (const st of lobeStats) {
              const f = st.asd.fdr;
              const l = st.asd.log2fc;
              if (f !== null && f < 0.05) {
                nSig += 1;
                if (l !== null && l > 0) nUp += 1;
                else if (l !== null && l < 0) nDown += 1;
              }
              if (f !== null && (bestFdr === null || f < bestFdr)) {
                bestFdr = f;
                bestEff = l;
              } else if (bestFdr === null && l !== null && (bestEff === null || Math.abs(l) > Math.abs(bestEff))) {
                bestEff = l;
              }
            }
            studies.push({
              tableName: r.table_name,
              label: studyLabel,
              source,
              modelSystem: r.model_system,
              regionKey: lobeKey,
              significant: nSig > 0,
              sigRule: "fdr<0.05",
              nRows: lobeStats.length,
              nSigRows: nSig,
              bestFdr,
              bestPval: null,
              bestEffect: bestEff,
              direction: calcDirection(nUp, nDown),
              note: `${nSig}/${lobeStats.length} Brodmann areas at FDR < 0.05 (ASD vs ctrl)`,
            });
          }
          continue;
        }

        // (b) Gandal 2022 single-cell DE: exact per-lobe stats from `region` column
        if (r.table_name === "gandal_2022_singlecell_de") {
          if (pCid !== null || scHits.length === 0) continue;
          const byLobe = new Map<string, GandalSingleCellHit[]>();
          for (const h of scHits) {
            const list = byLobe.get(h.lobeKey) ?? [];
            list.push(h);
            byLobe.set(h.lobeKey, list);
          }
          for (const [lobeKey, hits] of byLobe.entries()) {
            let nSig = 0;
            let bestFdr: number | null = null;
            let bestPval: number | null = null;
            let bestEff: number | null = null;
            let nUp = 0;
            let nDown = 0;
            for (const h of hits) {
              const sig = h.fdr !== null && h.fdr < 0.05;
              if (sig) {
                nSig += 1;
                if (h.log2fc !== null && h.log2fc > 0) nUp += 1;
                else if (h.log2fc !== null && h.log2fc < 0) nDown += 1;
              }
              if (h.fdr !== null && (bestFdr === null || h.fdr < bestFdr)) {
                bestFdr = h.fdr;
                bestEff = h.log2fc;
              }
              if (h.pvalue !== null && (bestPval === null || h.pvalue < bestPval)) {
                bestPval = h.pvalue;
              }
            }
            studies.push({
              tableName: r.table_name,
              label: studyLabel,
              source,
              modelSystem: r.model_system,
              regionKey: lobeKey,
              significant: nSig > 0,
              sigRule: "fdr<0.05",
              nRows: hits.length,
              nSigRows: nSig,
              bestFdr,
              bestPval,
              bestEffect: bestEff,
              direction: calcDirection(nUp, nDown),
              significantOnly: true,
              note: `${hits.length} snRNA-seq cell-type hit${hits.length === 1 ? "" : "s"} (pre-filtered FDR < 0.01)`,
            });
          }
          continue;
        }

        // (c) Shi 2026 whole-brain mouse Perturb-seq: cell-class-resolved anatomy
        if (r.table_name === "shi_2026_deseq2") {
          if (pCid !== null && tCid !== null && pair) {
            // Pair query across Shi 2026 cell classes
            for (const [regKey, pr] of Object.entries(pair.regions)) {
              if (regKey === "olfactory_bulb") continue;
              let nSig = 0;
              let nUp = 0;
              let nDown = 0;
              let bestPval: number | null = null;
              for (const c of pr.classes) {
                if (c.fdr !== null && c.fdr < 0.05) {
                  nSig += 1;
                  if (c.log2fc !== null && c.log2fc > 0) nUp += 1;
                  else if (c.log2fc !== null && c.log2fc < 0) nDown += 1;
                }
                if (c.pval !== null && (bestPval === null || c.pval < bestPval)) {
                  bestPval = c.pval;
                }
              }
              studies.push({
                tableName: r.table_name,
                label: studyLabel,
                source,
                modelSystem: r.model_system,
                regionKey: regKey,
                significant: nSig > 0,
                sigRule: "fdr<0.05",
                nRows: pr.classes.length,
                nSigRows: nSig,
                bestFdr: pr.minFdr,
                bestPval,
                bestEffect: pr.log2fc,
                direction: calcDirection(nUp, nDown),
                significantOnly: true,
                note: `${pr.classes.length} cell class${pr.classes.length === 1 ? "" : "es"} (mouse in vivo, homologous anatomy)`,
              });
            }
            if (pair.multiRegionClasses.length > 0) {
              let nSig = 0;
              let nUp = 0;
              let nDown = 0;
              let bestFdr: number | null = null;
              let bestEff: number | null = null;
              for (const c of pair.multiRegionClasses) {
                if (c.fdr !== null && c.fdr < 0.05) {
                  nSig += 1;
                  if (c.log2fc !== null && c.log2fc > 0) nUp += 1;
                  else if (c.log2fc !== null && c.log2fc < 0) nDown += 1;
                }
                if (c.fdr !== null && (bestFdr === null || c.fdr < bestFdr)) {
                  bestFdr = c.fdr;
                  bestEff = c.log2fc;
                }
              }
              studies.push({
                tableName: r.table_name,
                label: studyLabel,
                source,
                modelSystem: r.model_system,
                regionKey: "brain",
                significant: nSig > 0,
                sigRule: "fdr<0.05",
                nRows: pair.multiRegionClasses.length,
                nSigRows: nSig,
                bestFdr,
                bestPval: null,
                bestEffect: bestEff,
                direction: calcDirection(nUp, nDown),
                significantOnly: true,
                note: `${pair.multiRegionClasses.length} multi-region / pan-brain cell class${pair.multiRegionClasses.length === 1 ? "" : "es"}`,
              });
            }
          } else if (pCid !== null && tCid === null && inShi) {
            // Perturbed-only query: emit all 6 unambiguous Shi structures (hits + 0-hit tested)
            for (const regKey of SHI_HUMAN_DRAWN_REGIONS) {
              const regSig = mouseRegions[regKey];
              if (regSig && regSig.nDegs > 0) {
                studies.push({
                  tableName: r.table_name,
                  label: studyLabel,
                  source,
                  modelSystem: r.model_system,
                  regionKey: regKey,
                  significant: true,
                  sigRule: "fdr<0.05",
                  nRows: regSig.nDegs,
                  nSigRows: regSig.nDegs,
                  bestFdr: regSig.minFdr,
                  bestPval: null,
                  bestEffect: regSig.maxAbsLog2fc,
                  direction: null,
                  significantOnly: true,
                  note: `${regSig.nDegs.toLocaleString()} DEGs across ${regSig.nClassesWithHits} cell class${regSig.nClassesWithHits === 1 ? "" : "es"} (mouse in vivo)`,
                });
              } else {
                studies.push({
                  tableName: r.table_name,
                  label: studyLabel,
                  source,
                  modelSystem: r.model_system,
                  regionKey: regKey,
                  significant: false,
                  sigRule: "fdr<0.05",
                  nRows: 0,
                  nSigRows: 0,
                  bestFdr: null,
                  bestPval: null,
                  bestEffect: null,
                  direction: null,
                  significantOnly: true,
                  note: "Assayed in Shi 2026 whole-brain Perturb-seq; 0 DEGs at FDR < 0.05",
                });
              }
            }
            if (multiRegionClasses.length > 0) {
              const totalMultiDegs = multiRegionClasses.reduce((acc, c) => acc + c.nDegs, 0);
              let minFdr: number | null = null;
              for (const c of multiRegionClasses) {
                if (c.minFdr !== null && (minFdr === null || c.minFdr < minFdr)) minFdr = c.minFdr;
              }
              studies.push({
                tableName: r.table_name,
                label: studyLabel,
                source,
                modelSystem: r.model_system,
                regionKey: "brain",
                significant: totalMultiDegs > 0,
                sigRule: "fdr<0.05",
                nRows: totalMultiDegs,
                nSigRows: totalMultiDegs,
                bestFdr: minFdr,
                bestPval: null,
                bestEffect: null,
                direction: null,
                significantOnly: true,
                note: `${totalMultiDegs.toLocaleString()} DEGs in ${multiRegionClasses.length} multi-region / pan-brain cell classes`,
              });
            }
          } else if (pCid === null && tCid !== null && tableExists(db, "shi_2026_deseq2__gene")) {
            // Target-only query in Shi 2026: aggregate across perturbations per brain structure
            const tRows = db
              .prepare(
                `SELECT b.cell_type,
                        COUNT(*) AS n_rows,
                        SUM(CASE WHEN b.pval_adj < 0.05 THEN 1 ELSE 0 END) AS n_sig,
                        SUM(CASE WHEN b.pval_adj < 0.05 AND b.log2fc > 0 THEN 1 ELSE 0 END) AS n_up,
                        SUM(CASE WHEN b.pval_adj < 0.05 AND b.log2fc < 0 THEN 1 ELSE 0 END) AS n_down,
                        MIN(b.pval_adj) AS min_fdr,
                        MIN(b.pval) AS min_pval
                   FROM shi_2026_deseq2 b
                   JOIN shi_2026_deseq2__gene l ON l.id = b.id
                  WHERE l.central_gene_id = ?
                  GROUP BY b.cell_type`,
              )
              .all(tCid) as Array<{
              cell_type: string;
              n_rows: number;
              n_sig: number;
              n_up: number;
              n_down: number;
              min_fdr: unknown;
              min_pval: unknown;
            }>;
            const byReg = new Map<
              string,
              { nRows: number; nSig: number; nUp: number; nDown: number; minFdr: number | null; minPval: number | null }
            >();
            for (const tr of tRows) {
              const meta = SHI_CLASS_MAP.get(tr.cell_type);
              const rk =
                meta && meta.placement === "region"
                  ? meta.regionKey === "olfactory_bulb"
                    ? "brain"
                    : meta.regionKey
                  : "brain";
              const cur = byReg.get(rk) ?? {
                nRows: 0,
                nSig: 0,
                nUp: 0,
                nDown: 0,
                minFdr: null,
                minPval: null,
              };
              cur.nRows += tr.n_rows;
              cur.nSig += tr.n_sig ?? 0;
              cur.nUp += tr.n_up ?? 0;
              cur.nDown += tr.n_down ?? 0;
              const f = num(tr.min_fdr);
              const p = num(tr.min_pval);
              if (f !== null && (cur.minFdr === null || f < cur.minFdr)) cur.minFdr = f;
              if (p !== null && (cur.minPval === null || p < cur.minPval)) cur.minPval = p;
              byReg.set(rk, cur);
            }
            for (const [rk, agg] of byReg.entries()) {
              studies.push({
                tableName: r.table_name,
                label: studyLabel,
                source,
                modelSystem: r.model_system,
                regionKey: rk,
                significant: agg.nSig > 0,
                sigRule: "fdr<0.05",
                nRows: agg.nRows,
                nSigRows: agg.nSig,
                bestFdr: agg.minFdr,
                bestPval: agg.minPval,
                bestEffect: null,
                direction: calcDirection(agg.nUp, agg.nDown),
                significantOnly: true,
                note: `Target DEG in ${agg.nSig.toLocaleString()} perturbation–class hit${agg.nSig === 1 ? "" : "s"} (mouse in vivo)`,
              });
            }
          }
          continue;
        }

        // (d) All other brain-tagged SSPsyGene datasets (automatic via data_tables metadata!)
        const fdrCols = parseColList(r.fdr_column, db, r.table_name);
        const pvalCols = parseColList(r.pvalue_column, db, r.table_name);
        const effCols = parseColList(r.effect_column, db, r.table_name);
        if (fdrCols.length === 0 && pvalCols.length === 0) continue;

        const displayCols = parseDisplayColumns(r.display_columns ?? "");
        const baseTable = sanitizeIdentifier(r.table_name);
        const built = buildGeneQuery({
          baseTable,
          displayCols: displayCols.length > 0 ? displayCols : ["id"],
          linkTablesRaw: r.link_tables ?? "",
          perturbedCentralGeneId: pCid,
          targetCentralGeneId: tCid,
        });
        if (!built) continue;

        const useFdr = fdrCols.length > 0;
        const statExpr = useFdr
          ? buildBestOfColumnsExpr(fdrCols, "b")
          : buildBestOfColumnsExpr(pvalCols, "b");
        const fdrExpr = useFdr ? statExpr : "NULL";
        const pvalExpr =
          pvalCols.length > 0 ? buildBestOfColumnsExpr(pvalCols, "b") : "NULL";
        const effExpr = effCols.length > 0 ? `b.${effCols[0]}` : "NULL";
        const sigCond = `(${statExpr}) IS NOT NULL AND (${statExpr}) < 0.05`;

        try {
          // Row-wise multi-region resolution whenever the dataset declares
          // `anatomy_column` + `anatomy_map` in config.yaml.
          if (r.anatomy_column && anatomyMap) {
            const safeAnatCol = sanitizeIdentifier(r.anatomy_column);
            if (columnExists(db, r.table_name, safeAnatCol)) {
              const grouped = db
                .prepare(
                  `SELECT b.${safeAnatCol} AS anat_val,
                          COUNT(*) AS n_rows,
                          SUM(CASE WHEN ${sigCond} THEN 1 ELSE 0 END) AS n_sig,
                          MIN(${fdrExpr}) AS best_fdr,
                          MIN(${pvalExpr}) AS best_pval,
                          SUM(CASE WHEN ${sigCond} AND ${effExpr} > 0 THEN 1 ELSE 0 END) AS n_up,
                          SUM(CASE WHEN ${sigCond} AND ${effExpr} < 0 THEN 1 ELSE 0 END) AS n_down
                     ${built.fromAndWhere}
                    GROUP BY b.${safeAnatCol}`,
                )
                .all(...built.params) as Array<{
                anat_val: string | null;
                n_rows: number;
                n_sig: number | null;
                best_fdr: unknown;
                best_pval: unknown;
                n_up: number | null;
                n_down: number | null;
              }>;
              const byReg = new Map<
                string,
                {
                  nRows: number;
                  nSig: number;
                  nUp: number;
                  nDown: number;
                  bestFdr: number | null;
                  bestPval: number | null;
                }
              >();
              for (const g of grouped) {
                if (!g.anat_val) continue;
                const ids = anatomyMap[g.anat_val];
                if (!ids) continue;
                const rks = uberonClosureToRegionKeys(
                  ids,
                  anatomyMapClosure?.[g.anat_val],
                  "human",
                );
                for (const rk of rks) {
                  const cur = byReg.get(rk) ?? {
                    nRows: 0,
                    nSig: 0,
                    nUp: 0,
                    nDown: 0,
                    bestFdr: null,
                    bestPval: null,
                  };
                  cur.nRows += g.n_rows;
                  cur.nSig += g.n_sig ?? 0;
                  cur.nUp += g.n_up ?? 0;
                  cur.nDown += g.n_down ?? 0;
                  const f = num(g.best_fdr);
                  const p = num(g.best_pval);
                  if (f !== null && (cur.bestFdr === null || f < cur.bestFdr)) cur.bestFdr = f;
                  if (p !== null && (cur.bestPval === null || p < cur.bestPval)) cur.bestPval = p;
                  byReg.set(rk, cur);
                }
              }
              const isPertOnly = pCid !== null && tCid === null;
              for (const [rk, agg] of byReg.entries()) {
                studies.push({
                  tableName: r.table_name,
                  label: studyLabel,
                  source,
                  modelSystem: r.model_system,
                  regionKey: rk,
                  significant: agg.nSig > 0,
                  sigRule: useFdr ? "fdr<0.05" : "p<0.05",
                  nRows: agg.nRows,
                  nSigRows: agg.nSig,
                  bestFdr: agg.bestFdr,
                  bestPval: agg.bestPval,
                  bestEffect: null,
                  direction: isPertOnly ? null : calcDirection(agg.nUp, agg.nDown),
                  significantOnly: Boolean(r.significant_only),
                });
              }
              continue;
            }
          }

          const agg = db
            .prepare(
              `SELECT COUNT(*) AS n_rows,
                      SUM(CASE WHEN ${sigCond} THEN 1 ELSE 0 END) AS n_sig,
                      MIN(${fdrExpr}) AS best_fdr,
                      MIN(${pvalExpr}) AS best_pval,
                      SUM(CASE WHEN ${sigCond} AND ${effExpr} > 0 THEN 1 ELSE 0 END) AS n_up,
                      SUM(CASE WHEN ${sigCond} AND ${effExpr} < 0 THEN 1 ELSE 0 END) AS n_down
                 ${built.fromAndWhere}`,
            )
            .get(...built.params) as
            | {
                n_rows: number;
                n_sig: number | null;
                best_fdr: unknown;
                best_pval: unknown;
                n_up: number | null;
                n_down: number | null;
              }
            | undefined;

          if (!agg || agg.n_rows === 0) continue;

          let bestEffect: number | null = null;
          if (effCols.length > 0) {
            const topRow = db
              .prepare(
                `SELECT ${effExpr} AS eff
                   ${built.fromAndWhere}
                  ORDER BY (${statExpr}) ASC NULLS LAST
                  LIMIT 1`,
              )
              .get(...built.params) as { eff: unknown } | undefined;
            bestEffect = num(topRow?.eff);
          }

          const nSig = agg.n_sig ?? 0;
          const isPertOnly = pCid !== null && tCid === null;
          const dir = isPertOnly
            ? null
            : calcDirection(agg.n_up ?? 0, agg.n_down ?? 0);

          for (const regKey of placedRegions) {
            studies.push({
              tableName: r.table_name,
              label: studyLabel,
              source,
              modelSystem: r.model_system,
              regionKey: regKey,
              significant: nSig > 0,
              sigRule: useFdr ? "fdr<0.05" : "p<0.05",
              nRows: agg.n_rows,
              nSigRows: nSig,
              bestFdr: num(agg.best_fdr),
              bestPval: num(agg.best_pval),
              bestEffect,
              direction: dir,
              significantOnly: Boolean(r.significant_only),
            });
          }
        } catch {
          // Skip any table with incompatible schema in partial/test DBs.
        }
      }
    }

    return {
      query: queryLabel,
      found: true,
      gene: primaryGene,
      perturbedGene,
      targetGene,
      studies,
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
