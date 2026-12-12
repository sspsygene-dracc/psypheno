"""Preprocess Dynamic Convergence (Fernandez Garcia et al. 2026) 23-KO pseudobulk DEGs.

Reads the 72 per-KO vs. Scramble pseudobulk DEG TSVs downloaded from Synapse
syn72039767 / syn78919153 (Pseudo_Bulk_DEGs) across 4 hiPSC neural cell types
(SNaPs, iGLUTs DIV7, iGLUTs DIV21, iGABAs) and produces a single cleaned TSV
with HGNC-resolved perturbed and target genes.

Inputs (in this directory):
  - syn72039767/SNaPs/*.vs.Scramble_PsuedoBulk_DEGs.tsv         (16 files)
  - syn72039767/iGLUTs/DIV7/*.vs.Scramble_PsuedoBulk_DEGs.tsv   (14 files)
  - syn72039767/iGLUTs/DIV21/*.vs.Scramble_PsuedoBulk_DEGs.tsv  (21 files)
  - syn72039767/iGABAS/*.vs.Scramble_PsuedoBulk_DEGs.tsv        (21 files)

Output:
  - dynamic_convergence_23ko_deg.tsv (1,711,838 rows across 23 KO genes x 4 cell types)
"""

from __future__ import annotations

from pathlib import Path
from typing import cast

import pandas as pd
from processing.preprocessing import (
    MANUAL_ALIASES_HUMAN,
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent
RAW_DIR = DIR / "syn72039767"
OUT_FILE = DIR / "dynamic_convergence_23ko_deg.tsv"

FOLDER_TO_CELL_TYPE: dict[str, str] = {
    "SNaPs": "SNaPs",
    "iGLUTs/DIV7": "iGLUTs_DIV7",
    "iGLUTs/DIV21": "iGLUTs_DIV21",
    "iGABAS": "iGABAs",
}

OUTPUT_COLS = [
    "perturbed_gene",
    "target_gene",
    "cell_type",
    "n_replicates",
    "logfc",
    "aveexpr",
    "t_stat",
    "p_value",
    "adj_p_val",
    "b_stat",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "target_gene_raw",
    "_target_gene_resolution",
]


def main() -> None:
    if not RAW_DIR.is_dir():
        raise FileNotFoundError(
            f"Missing raw directory {RAW_DIR}. Download syn78919153 from Synapse syn72039767."
        )

    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()

    frames: list[pd.DataFrame] = []
    for rel_folder, cell_type in FOLDER_TO_CELL_TYPE.items():
        folder = RAW_DIR / rel_folder
        if not folder.is_dir():
            raise FileNotFoundError(f"Missing expected cell-type directory: {folder}")
        tsv_files = sorted(folder.glob("*.vs.Scramble_*DEGs.tsv"))
        if not tsv_files:
            raise FileNotFoundError(f"No DEG TSV files found in {folder}")
        for tsv_path in tsv_files:
            perturbed = tsv_path.name.split(".vs.", 1)[0].strip()
            tracker.note_input(str(tsv_path.relative_to(DIR)))
            df = pd.read_csv(
                tsv_path,
                sep="\t",
                usecols=["logFC", "AveExpr", "t", "P.Value", "adj.P.Val", "B", "GeneName", "N"],
                dtype={"GeneName": str},
            )
            sub = pd.DataFrame(
                {
                    "perturbed_gene": perturbed,
                    "target_gene": df["GeneName"].astype(str).str.strip(),
                    "cell_type": cell_type,
                    "n_replicates": df["N"].astype(int),
                    "logfc": df["logFC"],
                    "aveexpr": df["AveExpr"],
                    "t_stat": df["t"],
                    "p_value": df["P.Value"],
                    "adj_p_val": df["adj.P.Val"],
                    "b_stat": df["B"],
                }
            )
            frames.append(sub)

    combined = cast(
        pd.DataFrame,
        pd.concat(frames, ignore_index=True)
        .sort_values(["perturbed_gene", "cell_type", "adj_p_val", "p_value", "target_gene"])
        .reset_index(drop=True),
    )

    out = (
        Pipeline(
            OUT_FILE.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(combined, label=f"syn72039767/Pseudo_Bulk_DEGs ({len(frames)} TSVs)")
        .clean_gene(
            "perturbed_gene",
            species="human",
            manual_aliases=MANUAL_ALIASES_HUMAN,
        )
        .clean_gene(
            "target_gene",
            species="human",
            manual_aliases=MANUAL_ALIASES_HUMAN,
        )
        .reorder(OUTPUT_COLS)
        .write_tsv(OUT_FILE)
        .run()
    )

    n_sig = int((out["adj_p_val"] < 0.05).sum())
    print(
        f"Wrote {len(out):,} rows to {OUT_FILE.name} "
        f"({out['perturbed_gene'].nunique()} KO genes across {len(frames)} KO x cell-type contrasts; "
        f"adj_p_val<0.05: {n_sig:,})"
    )


if __name__ == "__main__":
    main()
