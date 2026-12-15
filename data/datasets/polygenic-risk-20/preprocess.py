"""Preprocess Deans et al. 2026 polygenic-risk-20 supplementary tables.

Cleans both gene-name columns in Supp_1_all.csv and Supp_2_all.csv:

  * Tier A (excel_demangle): ISO-date forms `2023-03-01` ... `2023-03-11`
    -> MARCHF*; `2023-09-01` ... `2023-09-12` -> SEPTIN*. Both files
    contain these in `target_gene`; #143's scope listed Supp_1 only,
    but Supp_2 has the same ISO-date set so the flag is enabled there
    too.
  * Tier C2 (strip_make_unique): R `make.unique` `.N` suffixes such as
    `MATR3.1`, `TBCE.1`. The helper rescues these only when the
    un-suffixed form resolves and the suffixed form does not, so
    GenBank composites like `KC877982.1` correctly pass through to
    Tier B's silencer.
  * Tier C4 (resolve_gencode_clone): legacy GENCODE/HAVANA clone
    identifiers (`RP11-…`, `CTD-…`, `KB-…`, `XXbac-…`, …). Roughly
    5,100 unique clone-shaped target_gene values in Supp_1 alone; the
    GENCODE v38 + HGNC cross-reference resolves ~66% of them to the
    current HGNC symbol, the stable ENSG anchor, or a current AC
    accession. The remainder fall through to the existing Tier B
    `gencode_clone` silencer (#139).

`perturbed_gene` columns hold a small set of canonical CRISPR-target
symbols (no mangling today) but are routed through the cleaner for
symmetry.

Writes a sibling `preprocessing.yaml` (#150) with per-file action records.

Usage:
    python preprocess.py

Run inside the `processing` venv so `from processing.preprocessing
import ...` resolves.
"""

from __future__ import annotations

from pathlib import Path

import pandas as pd

from processing.preprocessing import (
    MANUAL_ALIASES_HUMAN,
    EnsemblToSymbolMapper,
    GencodeCloneIndex,
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent

JOBS: list[tuple[str, str]] = [
    ("Supp_1_all.csv", "Supp_1_all_cleaned.csv"),
    ("Supp_2_all.csv", "Supp_2_all_cleaned.csv"),
]
GENE_COLUMNS = ("perturbed_gene", "target_gene")

# hsa-mir-6723 (miRBase MI0022558, ENSG00000237973) is curated by HGNC as
# MTCO1P12 (HGNC:52014). Supp_1_all.csv has no Ensembl ID column, so map it
# explicitly alongside the cross-dataset human alias superset.
MANUAL_ALIASES: dict[str, str] = {
    **MANUAL_ALIASES_HUMAN,
    "hsa-mir-6723": "MTCO1P12",
}


def process_table(
    *,
    in_path: Path,
    out_path: Path,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
) -> pd.DataFrame:
    pipe = Pipeline(
        out_path.name,
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
    ).read_csv(in_path)
    for column in GENE_COLUMNS:
        pipe = pipe.clean_gene(
            column,
            species="human",
            manual_aliases=MANUAL_ALIASES,
        )
    return (
        pipe.filter_rows(
            lambda df: df["_target_gene_resolution"] != "non_symbol_rna_family",
            description="drop unresolved RNA family labels (Y_RNA, snoU*, U3/U6, Metazoa_SRP, ...)",
        )
        .write_csv(out_path)
        .run()
    )


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()

    for in_name, out_name in JOBS:
        process_table(
            in_path=DIR / in_name,
            out_path=DIR / out_name,
            tracker=tracker,
            normalizer=normalizer,
        )


if __name__ == "__main__":
    main()
