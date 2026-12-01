"""Preprocess Geschwind lab bulk RNA-seq DEG data from day-28 NGN2 iPSC neurons.

Source:
  Wide-format limma-voom DEG table provided by Jacqueline Martin (Geschwind lab, UCLA).
  40 autism/NDD gene perturbations vs. control in NGN2-directed iPSC-derived neurons,
  day 28 of differentiation. Unpublished SSPsyGene consortium data.

  File: DGE_allContrasts_allGenes.csv
  Columns: Gene (Ensembl ID), then 6 stats per KO: logFC, AveExpr, t, P.Value, adj.P.Val, B

Output:
    geschwind_2026_deg.tsv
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

SOURCE_FILE = DIR / "DGE_allContrasts_allGenes.csv"
OUT_FILE = DIR / "geschwind_2026_deg.tsv"

OUTPUT_COLS = [
    "perturbed_gene",
    "gene",
    "gene_ensembl",
    "log2FC",
    "pvalue",
    "padj",
    "avg_expr",
    "t_stat",
    "B",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "gene_raw",
    "_gene_resolution",
]


def process_geschwind(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE_FILE,
    out_path: Path = OUT_FILE,
) -> pd.DataFrame:
    df = pd.read_csv(in_path, dtype={"Gene": str})
    df = df.rename(columns={"Gene": "gene_ensembl"})
    tracker.note_input(in_path.name)

    # Melt wide -> long: one row per (perturbed_gene, target_gene)
    # Column pattern: {GENE}_vs_Control_{stat}
    stat_cols = [c for c in df.columns if c != "gene_ensembl"]
    ko_genes = sorted({c.rsplit("_vs_Control_", 1)[0] for c in stat_cols})

    rows = []
    for ko in ko_genes:
        sub = df[["gene_ensembl"]].copy()
        sub["perturbed_gene"] = ko
        sub["gene"] = df["gene_ensembl"].values
        sub["log2FC"] = df[f"{ko}_vs_Control_logFC"].values
        sub["avg_expr"] = df[f"{ko}_vs_Control_AveExpr"].values
        sub["t_stat"] = df[f"{ko}_vs_Control_t"].values
        sub["pvalue"] = df[f"{ko}_vs_Control_P.Value"].values
        sub["padj"] = df[f"{ko}_vs_Control_adj.P.Val"].values
        sub["B"] = df[f"{ko}_vs_Control_B"].values
        rows.append(sub)

    melted = cast(
        pd.DataFrame,
        pd.concat(rows, ignore_index=True)[
            [
                "perturbed_gene",
                "gene",
                "gene_ensembl",
                "log2FC",
                "pvalue",
                "padj",
                "avg_expr",
                "t_stat",
                "B",
            ]
        ],
    )
    melted = melted.sort_values(["perturbed_gene", "padj"]).reset_index(drop=True)

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .from_dataframe(melted, label=in_path.name)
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
    print(f"  {out['perturbed_gene'].nunique()} KO genes")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_geschwind(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
