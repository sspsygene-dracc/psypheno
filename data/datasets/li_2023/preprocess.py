"""Preprocess Li et al. 2023 CHOOSE brain organoid CRISPR KO DEG data.

Source:
  Supplementary Data 2: DEGs from CRISPR knockout of 36 ASD risk genes
  in human telencephalic brain organoids (scRNA-seq, 4-month-old),
  compared to non-targeting gRNA controls. Results separated by neural
  trajectory (excitatory = dorsal telencephalon; inhibitory = ventral
  telencephalon).
  Li et al. 2023, Nature 621:373, doi:10.1038/s41586-023-06473-y

Usage:
    python preprocess.py

Output:
    li_2023_deg.tsv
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
SOURCE_FILE = DIR / "li_suppl_data2.txt"
OUT_FILE = DIR / "li_2023_deg.tsv"

RENAME_MAP = {
    "feature": "gene",
    "gRNA": "perturbed_gene",
    "p_val": "pvalue",
    "avg_log2FC": "log2FC",
    "pct.1": "pct_perturbed",
    "pct.2": "pct_control",
    "p_val_adj": "padj",
}
# Synthetic lentiviral/Cas9 vector constructs included in the CHOOSE custom
# CellRanger reference genome — not human genes.
VECTOR_CONSTRUCTS: tuple[str, ...] = (
    "iCrop-Chong.Guides.and.BC.masked.FIX",
    "After-flox.Flag.NLS.Cas9.dTom.WPRE.HAL.SV40",
)
SCHEMA_COLS = [
    "perturbed_gene",
    "gene",
    "lineage",
    "log2FC",
    "pvalue",
    "padj",
    "pct_perturbed",
    "pct_control",
]
OUTPUT_COLS = [
    *SCHEMA_COLS,
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "gene_raw",
    "_gene_resolution",
]


def process_li(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE_FILE,
    out_path: Path = OUT_FILE,
) -> pd.DataFrame:
    raw_cols = list(pd.read_csv(in_path, sep="\t", nrows=0).columns)
    schema_set = set(SCHEMA_COLS)
    extra_cols = [
        RENAME_MAP.get(str(c), str(c))
        for c in raw_cols
        if RENAME_MAP.get(str(c), str(c)) not in schema_set
    ]

    pipe = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .read_tsv(in_path)
        .rename(RENAME_MAP)
    )
    if extra_cols:
        pipe = pipe.drop_columns(extra_cols, errors="ignore")

    out = (
        pipe.filter_rows(
            lambda df: cast(pd.Series, ~df["gene"].isin(VECTOR_CONSTRUCTS)),
            description="drop lentiviral/Cas9 vector constructs",
        )
        .clean_gene("perturbed_gene", species="human")
        .clean_gene("gene", species="human")
        .reorder(OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_li(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
