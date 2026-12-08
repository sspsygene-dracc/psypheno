"""Preprocess Cui et al. 2026 XPO7 LoF bulk RNA-seq DEG and TMT-MS proteomics data.

Sources:
  1. Supplementary Table 1, sheet "Fig3D_deseq__XPO7LoF":
     DESeq2 results for XPO7 loss-of-function vs. parental control neurons
     (XPO7+/- and XPO7-/-) at day 28, 42, and 56 of differentiation.
     Pooled genotype comparisons only (het and ko); individual clone data excluded.

  2. Supplementary Table 2, sheets:
       - "Fig5B_Cytoplasmic_heterozygous" (Day 42 cytoplasmic proteome, XPO7+/- vs. ctrl)
       - "Fig5C_Cytoplasmic_homozygous"   (Day 42 cytoplasmic proteome, XPO7-/- vs. ctrl)
       - "Fig5I_5J_SynapticProteome"      (Day 42 synaptic proteome, XPO7+/- and XPO7-/- vs. ctrl)
     Skipped sheets (GSEA pathway summaries, not per-protein differential abundance):
       - "Fig5A_CytoplasmicProteome_GSEA"
       - "Fig5H_Synapse_GSEA_MSigDB"
       - "Fig5H_Synaptic_GSEA_SynGO"

  Cui et al. 2026, Molecular Psychiatry 31:4995-5013,
  doi:10.1038/s41380-026-03587-3

Outputs:
    cui_2026_deg.tsv
    cui_2026_proteomics.tsv
"""

from __future__ import annotations

from pathlib import Path
from typing import cast

import pandas as pd
from processing.preprocessing import (
    EnsemblToSymbolMapper,
    GencodeCloneIndex,
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent
SOURCE_FILE = DIR / "cui_suppl_table_1.xlsx"
OUT_FILE = DIR / "cui_2026_deg.tsv"
SHEET = "Fig3D_deseq__XPO7LoF"

PROTEOMICS_SOURCE_FILE = DIR / "cui_suppl_table_2.xlsx"
PROTEOMICS_OUT_FILE = DIR / "cui_2026_proteomics.tsv"
PROTEOMICS_CYTOPLASMIC_SHEETS = {
    "Fig5B_Cytoplasmic_heterozygous": "XPO7+/-",
    "Fig5C_Cytoplasmic_homozygous": "XPO7-/-",
}
PROTEOMICS_SYNAPTIC_SHEET = "Fig5I_5J_SynapticProteome"

# wk4 = day 28, wk6 = day 42, wk8 = day 56 post-neuronal induction
TIMEPOINTS = {
    "wk4": "Day 28",
    "wk6": "Day 42",
    "wk8": "Day 56",
}
GENOTYPES = {
    "het": "XPO7+/-",
    "ko": "XPO7-/-",
}

OUTPUT_COLS = [
    "perturbed_gene",
    "gene",
    "gene_ensembl",
    "genotype",
    "time_point",
    "padj",
    "log2FC_shrink",
    "stat",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "gene_raw",
    "_gene_resolution",
]

PROTEOMICS_NUMERIC_COLS = [
    "logfc",
    "ave_expr",
    "t_stat",
    "pval",
    "padj",
    "sca_t",
    "sca_pval",
    "sca_padj",
]

PROTEOMICS_OUTPUT_COLS = [
    "perturbed_gene",
    "genotype",
    "fraction",
    "uniprot_id",
    "gene",
    "logfc",
    "ave_expr",
    "t_stat",
    "pval",
    "padj",
    "peptide_count",
    "sca_t",
    "sca_pval",
    "sca_padj",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "gene_raw",
    "_gene_resolution",
]


def process_cui(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE_FILE,
    out_path: Path = OUT_FILE,
) -> pd.DataFrame:
    df = pd.read_excel(in_path, sheet_name=SHEET, dtype={"Ensembl ID": str})
    df = df.rename(columns={"Ensembl ID": "gene_ensembl"})
    tracker.note_input(in_path.name)

    rows = []
    for wk, day in TIMEPOINTS.items():
        for geno_short, geno_label in GENOTYPES.items():
            sub = df[["gene_ensembl"]].copy()
            sub["perturbed_gene"] = "XPO7"
            sub["gene"] = df["gene_ensembl"].values
            sub["genotype"] = geno_label
            sub["time_point"] = day
            sub["log2FC_shrink"] = df[f"{wk}_{geno_short}_Log2FC_shrink"].values
            sub["stat"] = df[f"{wk}_{geno_short}_stat"].values
            sub["padj"] = df[f"{wk}_{geno_short}_P_adj"].values
            rows.append(sub)

    melted = cast(
        pd.DataFrame,
        pd.concat(rows, ignore_index=True)[
            [
                "perturbed_gene",
                "gene",
                "gene_ensembl",
                "genotype",
                "time_point",
                "padj",
                "log2FC_shrink",
                "stat",
            ]
        ],
    )
    melted = melted.sort_values(["genotype", "time_point", "padj"]).reset_index(
        drop=True
    )

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .from_dataframe(melted, label=f"{in_path.name}:{SHEET}")
        .clean_gene("perturbed_gene", species="human")
        .clean_gene(
            "gene",
            species="human",
            resolve_via_ensembl_map=True,
            resolve_gencode_clone=True,
            drop_non_symbols=False,
        )
        .reorder(OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    print(f"  Genotypes: {sorted(out['genotype'].unique())}")
    print(f"  Time points: {sorted(out['time_point'].unique())}")
    return out


def process_proteomics(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    in_path: Path = PROTEOMICS_SOURCE_FILE,
    out_path: Path = PROTEOMICS_OUT_FILE,
) -> pd.DataFrame:
    tracker.note_input(in_path.name)
    frames: list[pd.DataFrame] = []

    for sheet_name, geno_label in PROTEOMICS_CYTOPLASMIC_SHEETS.items():
        df = pd.read_excel(
            in_path,
            sheet_name=sheet_name,
            dtype={"Row.names": str, "gene.y": str},
        )
        sub = pd.DataFrame(
            {
                "perturbed_gene": "XPO7",
                "genotype": geno_label,
                "fraction": "Cytoplasmic",
                "uniprot_id": df["Row.names"].str.strip(),
                "gene": df["gene.y"].str.strip(),
                "logfc": df["logFC"],
                "ave_expr": df["AveExpr"],
                "t_stat": df["t"],
                "pval": df["P.Value"],
                "padj": df["adj.P.Val"],
                "peptide_count": df["count"],
                "sca_t": df["sca.t"],
                "sca_pval": df["sca.P.Value"],
                "sca_padj": df["sca.adj.pval"],
            }
        )
        frames.append(sub)

    syn = pd.read_excel(
        in_path,
        sheet_name=PROTEOMICS_SYNAPTIC_SHEET,
        dtype={"Row.names": str, "gene": str},
    )
    for geno_short, geno_label in GENOTYPES.items():
        sub = pd.DataFrame(
            {
                "perturbed_gene": "XPO7",
                "genotype": geno_label,
                "fraction": "Synaptic",
                "uniprot_id": syn["Row.names"].str.strip(),
                "gene": syn["gene"].str.strip(),
                "logfc": syn[f"{geno_short}_logFC"],
                "ave_expr": syn[f"{geno_short}_AveExpr"],
                "t_stat": syn[f"{geno_short}_t"],
                "pval": syn[f"{geno_short}_P.Value"],
                "padj": syn[f"{geno_short}_adj.P.Val"],
                "peptide_count": syn[f"{geno_short}_count"],
                "sca_t": syn[f"{geno_short}_sca.t"],
                "sca_pval": syn[f"{geno_short}_sca.P.Value"],
                "sca_padj": syn[f"{geno_short}_sca.adj.pval"],
            }
        )
        frames.append(sub)

    melted = cast(pd.DataFrame, pd.concat(frames, ignore_index=True))

    # Coerce Excel error cells (e.g. '#NAME?' in AveExpr for XAB2), literal
    # 'NA' strings, and blanks (e.g. het_P.Value for HDLBP) to proper NaN.
    for col in PROTEOMICS_NUMERIC_COLS:
        melted[col] = pd.to_numeric(melted[col], errors="coerce")
    melted["peptide_count"] = pd.to_numeric(
        melted["peptide_count"], errors="coerce"
    ).astype("Int64")

    melted = melted.sort_values(
        ["fraction", "genotype", "padj", "uniprot_id"], na_position="last"
    ).reset_index(drop=True)

    sheet_labels = ",".join(
        [*PROTEOMICS_CYTOPLASMIC_SHEETS.keys(), PROTEOMICS_SYNAPTIC_SHEET]
    )
    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(melted, label=f"{in_path.name}:{sheet_labels}")
        .clean_gene("perturbed_gene", species="human")
        .clean_gene("gene", species="human", excel_demangle=True)
        .reorder(PROTEOMICS_OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    print(f"  Fractions: {sorted(out['fraction'].unique())}")
    print(f"  Genotypes: {sorted(out['genotype'].unique())}")
    return out


def main() -> None:
    normalizer = GeneSymbolNormalizer.from_env()
    process_cui(tracker=Tracker(), normalizer=normalizer)
    process_proteomics(tracker=Tracker(), normalizer=normalizer)


if __name__ == "__main__":
    main()
