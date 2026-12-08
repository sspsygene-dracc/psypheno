"""Preprocess Yale (Hoffman lab) zebrafish L0/L1 bulk RNA-seq DESeq2 DEGs.

Source:
  Unpublished SSPsyGene L4 consortium internal data (received 2026-12-07).
  18 Excel workbooks (`Sheet 1`) across 9 NDD risk gene mutant lines
  (arid1, cacna1g, dld1, gabra1, kmt2c, pten, scn1, shank3, smarcc2) x
  2 genotypes (HET vs. WT and HOM vs. WT).

Output:
  yale_zfish_rnaseq_deg.tsv
"""

from __future__ import annotations

import csv
import os
from collections import defaultdict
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
RAW_DIR = DIR / "L0_L1_RNAseq_data"
OUT_FILE = DIR / "yale_zfish_rnaseq_deg.tsv"

FALLBACK_ZFIN_ORTHOS = Path(
    "/hive/groups/SSPsyGene/sspsygene_website_dev/data/homology/human_orthos.txt"
)

# Folder name -> (human HGNC perturbed gene, zebrafish mutant symbol)
FOLDER_TO_GENE: dict[str, tuple[str, str]] = {
    "arid1": ("ARID1B", "arid1b"),
    "cacna1g": ("CACNA1G", "cacna1g"),
    "dld1": ("DLL1", "dld"),
    "gabra1": ("GABRA1", "gabra1"),
    "kmt2c": ("KMT2C", "kmt2cab"),
    "pten": ("PTEN", "pten"),
    "scn1": ("SCN1A", "scn1lab"),
    "shank3": ("SHANK3", "shank3ab"),
    "smarcc2": ("SMARCC2", "smarcc2"),
}

GENOTYPES: tuple[str, ...] = ("HET", "HOM")

MUTANT_MEAN_COLS: frozenset[str] = frozenset(
    {
        "mean_HET",
        "mean_HOM",
        "mean_H",
        "mean_O",
        "mean_scn1_HET",
        "mean_scn1_HOM",
    }
)
WT_MEAN_COLS: frozenset[str] = frozenset({"mean_WT", "mean_W", "mean_scn1_WT"})

OUTPUT_COLS = [
    "perturbed_gene",
    "zebrafish_mutant",
    "genotype",
    "human_gene",
    "zebrafish_gene",
    "zebrafish_ensembl_id",
    "gene_type",
    "mean_mutant",
    "mean_wt",
    "log2foldchange",
    "lfcse",
    "stat",
    "pvalue",
    "padj",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
    "human_gene_raw",
    "_human_gene_resolution",
]


def resolve_zfin_orthos_path() -> Path:
    env_dir = os.environ.get("SSPSYGENE_DATA_DIR")
    if env_dir:
        candidate = Path(env_dir) / "homology" / "human_orthos.txt"
        if candidate.is_file():
            return candidate
    if FALLBACK_ZFIN_ORTHOS.is_file():
        return FALLBACK_ZFIN_ORTHOS
    raise FileNotFoundError(
        "Could not locate ZFIN human_orthos.txt in "
        "$SSPSYGENE_DATA_DIR/homology/human_orthos.txt or "
        f"{FALLBACK_ZFIN_ORTHOS}"
    )


def load_zfin_human_orthos(path: Path) -> dict[str, set[str]]:
    """Load zebrafish symbol -> set of human HGNC symbols from ZFIN human_orthos.txt."""
    zf_to_hs: dict[str, set[str]] = defaultdict(set)
    with open(path, encoding="utf-8") as f:
        for row in csv.reader(f, delimiter="\t"):
            if len(row) < 4:
                continue
            zf_sym = row[1].strip()
            hs_sym = row[3].strip()
            if zf_sym and hs_sym:
                zf_to_hs[zf_sym].add(hs_sym)
    return dict(zf_to_hs)


def map_zebrafish_to_human(
    zf_symbol: str,
    zf_to_hs: dict[str, set[str]],
    normalizer: GeneSymbolNormalizer,
) -> tuple[str, str]:
    """Map a zebrafish GeneName to a human HGNC symbol (or '' if unmapped).

    Returns (human_symbol, mapping_kind) where mapping_kind is one of:
    'empty', 'zfin_1to1', 'zfin_1tomany', 'direct_hgnc', 'unmapped'.
    """
    if not zf_symbol:
        return "", "empty"

    cands_set = zf_to_hs.get(zf_symbol)
    if cands_set:
        cands = sorted(cands_set)
        if len(cands) == 1:
            return cands[0], "zfin_1to1"
        upper = zf_symbol.upper()
        if upper in cands:
            return upper, "zfin_1tomany"
        return cands[0], "zfin_1tomany"

    # Ensembl human-projected uppercase symbols (e.g. HTRA2, TANC2)
    if zf_symbol.isupper() and (
        zf_symbol in normalizer.human_symbols
        or zf_symbol in normalizer.human_alias_to_symbol
    ):
        return zf_symbol, "direct_hgnc"

    return "", "unmapped"


def _find_mean_column(
    columns: list[str], candidates: frozenset[str], label: str, path: Path
) -> str:
    matches = [c for c in columns if c in candidates]
    if len(matches) != 1:
        raise ValueError(
            f"{path.name}: expected exactly 1 {label} mean column from "
            f"{sorted(candidates)}, found {matches} in {columns}"
        )
    return matches[0]


def read_deseq_workbook(
    xlsx_path: Path,
    *,
    perturbed_gene: str,
    zebrafish_mutant: str,
    genotype: str,
) -> pd.DataFrame:
    df = pd.read_excel(xlsx_path, sheet_name="Sheet 1", engine="openpyxl")
    cols = list(df.columns)
    mutant_mean_col = _find_mean_column(cols, MUTANT_MEAN_COLS, "mutant", xlsx_path)
    wt_mean_col = _find_mean_column(cols, WT_MEAN_COLS, "WT", xlsx_path)

    sub = pd.DataFrame(
        {
            "perturbed_gene": perturbed_gene,
            "zebrafish_mutant": zebrafish_mutant,
            "genotype": genotype,
            "zebrafish_gene": (
                df["GeneName"].fillna("").astype(str).str.strip()
            ),
            "zebrafish_ensembl_id": (
                df["GeneID"].fillna("").astype(str).str.strip()
            ),
            "gene_type": df["GeneType"].fillna("").astype(str).str.strip(),
            "mean_mutant": df[mutant_mean_col],
            "mean_wt": df[wt_mean_col],
            "log2foldchange": df["log2FoldChange"],
            "lfcse": df["lfcSE"],
            "stat": df["stat"],
            "pvalue": df["pvalue"],
            "padj": df["padj"],
        }
    )
    return sub


def process_yale_zfish(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    raw_dir: Path = RAW_DIR,
    out_path: Path = OUT_FILE,
    zfin_orthos_path: Path | None = None,
) -> pd.DataFrame:
    orthos_path = zfin_orthos_path or resolve_zfin_orthos_path()
    zf_to_hs = load_zfin_human_orthos(orthos_path)

    frames: list[pd.DataFrame] = []
    for folder, (human_perturbed, zf_mutant) in sorted(FOLDER_TO_GENE.items()):
        folder_path = raw_dir / folder
        for genotype in GENOTYPES:
            matches = sorted(
                folder_path.glob(f"*_{genotype}_vs_WT_DESeq2_fulltable.xlsx")
            )
            if len(matches) != 1:
                raise FileNotFoundError(
                    f"Expected 1 {genotype} workbook in {folder_path}, "
                    f"found {matches}"
                )
            xlsx_path = matches[0]
            tracker.note_input(str(xlsx_path.relative_to(raw_dir.parent)))
            frames.append(
                read_deseq_workbook(
                    xlsx_path,
                    perturbed_gene=human_perturbed,
                    zebrafish_mutant=zf_mutant,
                    genotype=genotype,
                )
            )

    combined = cast(pd.DataFrame, pd.concat(frames, ignore_index=True))

    # Map unique zebrafish GeneName -> human_gene via ZFIN orthos + direct HGNC
    unique_zf = sorted(combined["zebrafish_gene"].unique())
    sym_map: dict[str, str] = {}
    kind_map: dict[str, str] = {}
    for zf in unique_zf:
        hs, kind = map_zebrafish_to_human(zf, zf_to_hs, normalizer)
        sym_map[zf] = hs
        kind_map[zf] = kind

    combined["human_gene"] = combined["zebrafish_gene"].map(sym_map)
    combined = combined.sort_values(
        ["perturbed_gene", "genotype", "padj", "pvalue", "zebrafish_ensembl_id"],
        na_position="last",
    ).reset_index(drop=True)

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .from_dataframe(
            combined, label=f"{raw_dir.name} (18 DESeq2 workbooks)"
        )
        # Drop untested zero-expression rows where DESeq2 produced NA pvalue.
        .dropna(["pvalue"])
        .clean_gene("perturbed_gene", species="human")
        .clean_gene(
            "human_gene",
            species="human",
            resolve_via_ensembl_map=False,
            resolve_gencode_clone=False,
            drop_non_symbols=False,
        )
        .reorder(OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )

    # Summary statistics over tested rows
    tested_unique_zf = sorted(out["zebrafish_gene"].unique())
    kind_counts: dict[str, int] = defaultdict(int)
    for zf in tested_unique_zf:
        kind_counts[kind_map[zf]] += 1
    row_kind_counts = out["zebrafish_gene"].map(kind_map).value_counts().to_dict()
    mapped_rows = int((out["human_gene"].fillna("") != "").sum())
    unmapped_rows = int(len(out) - mapped_rows)

    print(f"Wrote {len(out):,} tested rows (from {len(combined):,} total) to {out_path.name}")
    print(f"  Perturbed genes ({out['perturbed_gene'].nunique()}): {sorted(out['perturbed_gene'].unique())}")
    print(f"  Genotypes: {out['genotype'].value_counts().to_dict()}")
    print(
        f"  Human ortholog mapping (rows): {mapped_rows:,} mapped "
        f"({mapped_rows / len(out) * 100:.2f}%), {unmapped_rows:,} unmapped "
        f"({unmapped_rows / len(out) * 100:.2f}%)"
    )
    print(f"  Mapping breakdown (rows): {row_kind_counts}")
    print(f"  Mapping breakdown (unique tested zebrafish symbols): {dict(kind_counts)}")
    print(f"  Unique mapped human target symbols: {out.loc[out['human_gene'] != '', 'human_gene'].nunique():,}")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_yale_zfish(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
