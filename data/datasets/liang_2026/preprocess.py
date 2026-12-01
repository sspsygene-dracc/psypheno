"""Preprocess Liang et al. 2026 TF KO DEG data from the CHOOSE-like system.

Source:
  CSV files provided directly by Jubao Duan (co-corresponding author).
  Each file contains Seurat FindMarkers DEG results for one (KO gene, cell
  type, time point) combination: RORB, MEF2C, or TCF4 KO in GABAergic or
  Glutamatergic neurons at 0hr, 1hr, or 6hr KCl stimulation.
  Liang et al. 2026, Science 392, eadw3949,
  doi:10.1126/science.adw3949

Output:
    liang_2026_ko_deg.tsv
"""

from __future__ import annotations

from pathlib import Path

import pandas as pd

from processing.preprocessing import (
    EnsemblToSymbolMapper,
    GencodeCloneIndex,
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent
SRC_DIR = DIR / "Data_for_Brittney"
OUT_FILE = DIR / "liang_2026_ko_deg.tsv"

CELL_TYPE_MAP = {
    "GABA": "GABAergic",
    "glut": "Glutamatergic",
}

RENAME_MAP = {
    "avg_log2FC": "log2FC",
    "p_val": "pvalue",
    "p_val_adj": "padj",
    "pct.1": "pct_perturbed",
    "pct.2": "pct_control",
}
SCHEMA_COLS = [
    "perturbed_gene",
    "gene",
    "cell_type",
    "time_point",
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


def _read_csv_sheet(csv_file: Path) -> pd.DataFrame:
    df = pd.read_csv(csv_file, index_col=0, dtype=str)
    df.index.name = "gene"
    return df.reset_index()


def process_liang(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    src_dir: Path = SRC_DIR,
    out_path: Path = OUT_FILE,
) -> pd.DataFrame:
    csv_files = sorted(src_dir.glob("*.csv"))
    if not csv_files:
        raise FileNotFoundError(f"No CSV files found in {src_dir}")

    sheets = {csv_file.name: _read_csv_sheet(csv_file) for csv_file in csv_files}
    schema_set = set(SCHEMA_COLS)

    def _build_sheet(p: Pipeline, sheet_key: str) -> Pipeline:
        parts = Path(sheet_key).stem.split("_")
        cell_type_raw = parts[0]
        time_point = parts[1]
        perturbed_gene = parts[2]

        sheet_df = sheets[sheet_key]
        extra_cols = [
            RENAME_MAP.get(str(c), str(c))
            for c in sheet_df.columns
            if RENAME_MAP.get(str(c), str(c)) not in schema_set
        ]
        p = p.rename(RENAME_MAP)
        if extra_cols:
            p = p.drop_columns(extra_cols, errors="ignore")
        return (
            p.insert_column("perturbed_gene", perturbed_gene, position=0)
            .insert_column("cell_type", CELL_TYPE_MAP[cell_type_raw])
            .insert_column("time_point", time_point)
        )

    out = Pipeline.concat_sheets(
        out_path,
        tracker=tracker,
        sheets=sheets,
        build=_build_sheet,
        inputs=[csv_file.name for csv_file in csv_files],
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        sep="\t",
        post_concat=lambda p: (
            p.clean_gene("perturbed_gene", species="human")
            .clean_gene("gene", species="human")
            .reorder(OUTPUT_COLS)
        ),
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_liang(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
