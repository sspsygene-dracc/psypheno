"""Preprocess Boggess et al. 2026 CRISPRi + CaMPARI2 neuronal depolarization screen.

Sources:
  - Supplementary Data 8 (published as file S5 on Nature Communications):
    Gene-level phenotype scores for 389 hit genes across 12 screen conditions.
  - Source Data file (boggess_source_data.xlsx), Figures 6c and 6f:
    CROP-seq DEG results for TRIP12 and PTEN knockdowns.

Usage:
    python preprocess.py

Outputs:
    boggess_2026_screen.tsv
    boggess_2026_cropseq_deg.tsv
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

S5_FILE = DIR / "boggess_s5.xlsx"
SOURCE_DATA_FILE = DIR / "boggess_source_data.xlsx"
SCREEN_OUT = DIR / "boggess_2026_screen.tsv"
CROPSEQ_OUT = DIR / "boggess_2026_cropseq_deg.tsv"

# Conditions to include and their human-readable labels.
# Skipping replicate A/B (redundant with primary) and iPSC controls
# (undifferentiated cells, less relevant to neuronal phenotype).
CONDITIONS = {
    "glut.primary":          "Primary glutamate screen",
    "glut.secondary":        "Secondary glutamate screen",
    "kcl.secondary":         "KCl secondary screen",
    "ttx.secondary":         "TTX secondary screen",
    "coculture.spontaneous": "Co-culture spontaneous activity",
    "coculture.glut":        "Co-culture glutamate screen",
    "survival":              "Survival screen",
}

SCREEN_OUTPUT_COLS = [
    "gene",
    "condition",
    "log2FC",
    "pvalue",
    "fdr",
    "phenotype_score",
    "gene_raw",
    "_gene_resolution",
]

CROPSEQ_RENAME = {
    "log2FoldChange": "log2FC",
    "lfcSE": "log2FC_SE",
}
CROPSEQ_SCHEMA_COLS = [
    "knockdown",
    "gene",
    "log2FC",
    "pvalue",
    "padj",
    "log2FC_SE",
    "stat",
    "baseMean",
]
CROPSEQ_OUTPUT_COLS = [
    *CROPSEQ_SCHEMA_COLS,
    "knockdown_raw",
    "_knockdown_resolution",
    "gene_raw",
    "_gene_resolution",
]
CROPSEQ_SHEETS = ("Figure6c", "Figure6f")


def make_screen(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = S5_FILE,
    out_path: Path = SCREEN_OUT,
) -> pd.DataFrame:
    df = pd.read_excel(in_path, dtype={"gene": str})
    tracker.note_input(in_path.name)

    rows = []
    for cond_key, cond_label in CONDITIONS.items():
        chunk = df[["gene"]].copy()
        chunk["condition"] = cond_label
        chunk["log2FC"] = df[f"{cond_key}.log_fold_change"]
        chunk["pvalue"] = df[f"{cond_key}.pvalue"]
        chunk["fdr"] = df[f"{cond_key}.fdr"]
        chunk["phenotype_score"] = df[f"{cond_key}.phenotype_score"]
        rows.append(chunk)

    melted = cast(
        pd.DataFrame,
        pd.concat(rows, ignore_index=True)[
            ["gene", "condition", "log2FC", "pvalue", "fdr", "phenotype_score"]
        ],
    )
    melted = melted.sort_values(["gene", "condition"]).reset_index(drop=True)

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .from_dataframe(melted, label=in_path.name)
        .clean_gene("gene", species="human")
        .reorder(SCREEN_OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    return out


def make_cropseq_deg(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE_DATA_FILE,
    out_path: Path = CROPSEQ_OUT,
) -> pd.DataFrame:
    xl = pd.ExcelFile(in_path)
    sheets = {
        name: pd.read_excel(xl, sheet_name=name, dtype={"knockdown": str, "gene": str})
        for name in CROPSEQ_SHEETS
    }
    schema_set = set(CROPSEQ_SCHEMA_COLS)
    extra_cols = sorted(
        {
            CROPSEQ_RENAME.get(str(col), str(col))
            for sheet_df in sheets.values()
            for col in sheet_df.columns
            if CROPSEQ_RENAME.get(str(col), str(col)) not in schema_set
        }
    )

    def _post_concat(p: Pipeline) -> Pipeline:
        p = p.rename(CROPSEQ_RENAME)
        if extra_cols:
            p = p.drop_columns(extra_cols, errors="ignore")
        return (
            p.filter_rows(
                lambda d: ~d["gene"].astype(str).str.startswith("nan-"),
                description="Drop unnamed DESeq2 transcripts (nan-*)",
            )
            .filter_rows(
                lambda d: d["knockdown"] != d["gene"],
                description="Drop self-referential rows where knockdown == gene",
            )
            .clean_gene("knockdown", species="human")
            .clean_gene("gene", species="human")
            .reorder(CROPSEQ_OUTPUT_COLS)
        )

    out = Pipeline.concat_sheets(
        out_path,
        tracker=tracker,
        sheets=sheets,
        build=lambda p, _sheet_key: p,
        inputs=[in_path.name],
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        sep="\t",
        post_concat=_post_concat,
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    make_screen(tracker=tracker, normalizer=normalizer)
    make_cropseq_deg(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
