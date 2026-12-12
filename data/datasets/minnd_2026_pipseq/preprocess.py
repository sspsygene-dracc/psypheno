"""Preprocess MiNND PIP-seq 107-gene LoF MAST DEG dataset (Glut + GABA neurons).

Unpublished SSPsyGene Level 4 consortium internal data (staged 2026-12-08 at
/hive/groups/SSPsyGene/level4/MiNND_Pip_seq/).

Inputs (in this directory):
  - All_deg_from_geneset1to5.Rdata   (exc_all_deg + inh_all_deg, 107 LoF genes each)
  - metadata_for_geneset1to5..xlsx   (library/batch/cell-line QC & NPD category metadata)

Output:
  - minnd_2026_pipseq_deg.tsv        (1,870,317 human DEG rows after dropping 1,746
                                      mouse feeder-cell `mm-*` rows)
"""

from __future__ import annotations

import subprocess
import tempfile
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
RDATA_FILE = DIR / "All_deg_from_geneset1to5.Rdata"
META_FILE = DIR / "metadata_for_geneset1to5..xlsx"
OUT_FILE = DIR / "minnd_2026_pipseq_deg.tsv"

OUTPUT_COLS = [
    "perturbed_gene",
    "target_gene",
    "cell_type",
    "geneset",
    "npd_category",
    "n_cell_lines",
    "avg_log2fc",
    "pct_1",
    "pct_2",
    "p_val",
    "p_val_adj",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "target_gene_raw",
    "_target_gene_resolution",
]

R_EXPORT_SCRIPT = r"""
args <- commandArgs(trailingOnly = TRUE)
rdata_path <- args[1]
out_tsv <- args[2]

env <- new.env()
load(rdata_path, envir = env)

flatten_list <- function(lst, cell_type_label) {
  genes <- names(lst)
  parts <- vector("list", length(genes))
  for (i in seq_along(genes)) {
    df <- lst[[i]]
    parts[[i]] <- data.frame(
      perturbed_gene = rep.int(genes[i], nrow(df)),
      target_gene = as.character(df$gene_name),
      cell_type = rep.int(cell_type_label, nrow(df)),
      avg_log2fc = df$avg_log2FC,
      pct_1 = df$pct.1,
      pct_2 = df$pct.2,
      p_val = df$p_val,
      p_val_adj = df$p_val_adj,
      stringsAsFactors = FALSE
    )
  }
  do.call(rbind, parts)
}

exc_df <- flatten_list(env$exc_all_deg, "Glut")
inh_df <- flatten_list(env$inh_all_deg, "GABA")
combined <- rbind(exc_df, inh_df)

write.table(
  combined,
  file = out_tsv,
  sep = "\t",
  quote = FALSE,
  row.names = FALSE,
  na = ""
)
cat(sprintf("Exported %d rows (%d Glut + %d GABA) from %s\n",
            nrow(combined), nrow(exc_df), nrow(inh_df), basename(rdata_path)))
"""


def _batch_to_geneset(batch: str) -> str:
    num = int(str(batch).lower().replace("batch", "").strip())
    if 1 <= num <= 4:
        return "Geneset1"
    if 7 <= num <= 10:
        return "Geneset2"
    if 13 <= num <= 16:
        return "Geneset3"
    if 17 <= num <= 19:
        return "Geneset4"
    if 20 <= num <= 22:
        return "Geneset5"
    raise ValueError(f"Unexpected batch identifier: {batch!r}")


def _load_lof_metadata(meta_path: Path) -> pd.DataFrame:
    meta = pd.read_excel(meta_path, engine="openpyxl")
    passed = meta[
        (meta["Passed/Removed"] == "Passed") & (meta["Loss_of_function"] != "NTC")
    ].copy()
    passed["geneset"] = passed["Batches"].map(_batch_to_geneset)
    grouped = (
        passed.groupby("Loss_of_function", as_index=False)
        .agg(
            geneset=("geneset", lambda s: _single_unique(s, "geneset")),
            npd_category=("NPD Categories", lambda s: _single_unique(s, "NPD Categories")),
            n_cell_lines=("Source", "nunique"),
        )
        .rename(columns={"Loss_of_function": "perturbed_gene"})
    )
    grouped["n_cell_lines"] = grouped["n_cell_lines"].astype(int)
    return grouped


def _single_unique(series: pd.Series, label: str) -> str:
    vals = sorted(set(series.dropna().astype(str).str.strip()))
    if len(vals) != 1:
        raise ValueError(f"Expected 1 unique {label} value per LoF gene, got {vals}")
    return vals[0]


def main() -> None:
    if not RDATA_FILE.is_file():
        raise FileNotFoundError(
            f"Missing raw input {RDATA_FILE}. Copy from /hive/groups/SSPsyGene/level4/MiNND_Pip_seq/"
        )
    if not META_FILE.is_file():
        raise FileNotFoundError(
            f"Missing raw metadata {META_FILE}. Copy from /hive/groups/SSPsyGene/level4/MiNND_Pip_seq/"
        )

    tracker = Tracker()
    tracker.note_input(RDATA_FILE.name)
    tracker.note_input(META_FILE.name)
    normalizer = GeneSymbolNormalizer.from_env()

    lof_meta = _load_lof_metadata(META_FILE)

    with tempfile.TemporaryDirectory() as tmpdir:
        raw_tsv = Path(tmpdir) / "minnd_raw_deg.tsv"
        subprocess.run(
            ["Rscript", "-e", R_EXPORT_SCRIPT, str(RDATA_FILE), str(raw_tsv)],
            check=True,
        )
        df = pd.read_csv(
            raw_tsv,
            sep="\t",
            dtype={
                "perturbed_gene": str,
                "target_gene": str,
                "cell_type": str,
            },
        )

    missing_meta = set(df["perturbed_gene"].unique()) - set(lof_meta["perturbed_gene"])
    if missing_meta:
        raise ValueError(f"LoF genes missing from passed metadata: {sorted(missing_meta)}")

    merged = df.merge(
        lof_meta,
        on="perturbed_gene",
        how="left",
        validate="many_to_one",
    )
    merged = cast(
        pd.DataFrame,
        merged.sort_values(
            ["perturbed_gene", "cell_type", "p_val_adj", "p_val", "target_gene"]
        ).reset_index(drop=True),
    )

    out = (
        Pipeline(
            OUT_FILE.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(merged, label=RDATA_FILE.name)
        .filter_rows(
            lambda d: ~d["target_gene"].astype(str).str.startswith("mm-"),
            description="Drop mouse feeder-cell (mm-*) genes from human-mouse co-culture reference",
        )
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

    n_sig = int((out["p_val_adj"] < 0.05).sum())
    n_author_deg = int(((out["p_val_adj"] < 0.05) & (out["avg_log2fc"].abs() > 0.2)).sum())
    print(
        f"Wrote {len(out):,} rows to {OUT_FILE.name} "
        f"({out['perturbed_gene'].nunique()} LoF genes x {out['cell_type'].nunique()} cell types; "
        f"p_val_adj<0.05: {n_sig:,}, p_val_adj<0.05 & |log2FC|>0.2: {n_author_deg:,})"
    )


if __name__ == "__main__":
    main()
