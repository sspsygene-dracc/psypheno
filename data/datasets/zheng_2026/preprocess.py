"""Preprocess Zheng et al. 2026 in vivo multiome Perturb-seq DEG data.

Reads Supplementary Table 3 (filtered_DE_padj0.05 sheet), drops the
safe-target and non-targeting control rows, cleans the Perturbation and
Gene columns, and writes the output TSV.

Usage:
    python preprocess.py

Inputs:
    zheng_suppl_table3.xlsx  (Supplementary Table 3 from Zheng et al. 2026)

Outputs:
    zheng_2026_deg.tsv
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
SOURCE = DIR / "zheng_suppl_table3.xlsx"
OUT = DIR / "zheng_2026_deg.tsv"
SHEET = "filtered_DE_padj0.05"

CONTROLS = {"ST1", "ST2", "NT1", "NT2"}

CELL_TYPE_MAP = {
    "L4-5.IT": "Layer 4-5 IT",
    "L5.ET":   "Layer 5 ET",
    "L5.IT":   "Layer 5 IT",
    "L6.CT":   "Layer 6 CT",
    "L6.IT":   "Layer 6 IT",
}

RENAME_MAP = {
    "Perturbation": "perturbation",
    "CT": "cell_type",
}
SCHEMA_COLS = [
    "perturbation",
    "Gene",
    "logFC",
    "logCPM",
    "LR",
    "PValue",
    "padj",
    "cell_type",
]
OUTPUT_COLS = [
    *SCHEMA_COLS,
    "perturbation_raw",
    "_perturbation_resolution",
    "Gene_raw",
    "_Gene_resolution",
]


def process_zheng(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE,
    out_path: Path = OUT,
) -> pd.DataFrame:
    df = pd.read_excel(
        in_path,
        sheet_name=SHEET,
        header=0,
        dtype={"Perturbation": str, "Gene": str, "CT": str},
    )
    print(f"Loaded {len(df)} rows")
    tracker.note_input(in_path.name)

    schema_set = set(SCHEMA_COLS)
    extra_cols = [
        RENAME_MAP.get(str(c), str(c))
        for c in df.columns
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
        .from_dataframe(df, label=f"{in_path.name}:{SHEET}")
        .rename(RENAME_MAP)
        .transform_column(
            "perturbation",
            lambda s: (
                s.astype(str)
                .str.replace(r"^condition", "", regex=True)
                .str.replace(r"_g\d+$", "", regex=True)
            ),
            description="Strip condition prefix and _gN guide suffix from perturbation",
        )
        .filter_rows(
            lambda d: cast(pd.Series, ~d["perturbation"].isin(list(CONTROLS))),
            description="drop safe-target and non-targeting controls",
        )
        .transform_column(
            "cell_type",
            lambda s: s.replace(CELL_TYPE_MAP),
            description="Expand cortical layer cell type abbreviations",
        )
    )
    if extra_cols:
        pipe = pipe.drop_columns(extra_cols, errors="ignore")

    out = (
        pipe.clean_gene("perturbation", species="mouse")
        .clean_gene("Gene", species="mouse")
        .reorder(OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_zheng(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
