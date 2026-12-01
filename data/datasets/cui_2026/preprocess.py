"""Preprocess Cui et al. 2026 XPO7 LoF bulk RNA-seq DEG data.

Source:
  Supplementary Table 1, sheet "Fig3D_deseq__XPO7LoF".
  DESeq2 results for XPO7 loss-of-function vs. parental control neurons
  (XPO7+/- and XPO7-/-) at day 28, 42, and 56 of differentiation.
  Cui et al. 2026, Molecular Psychiatry 31:4995-5013,
  doi:10.1038/s41380-026-03587-3

  Pooled genotype comparisons only (het and ko); individual clone data excluded.

Output:
    cui_2026_deg.tsv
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


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_cui(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
