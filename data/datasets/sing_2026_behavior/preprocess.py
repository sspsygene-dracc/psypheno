"""Preprocess SING (Kumar Lab, JAX) mouse behavioral L4 summary statistics.

Unpublished SSPsyGene Level 4 consortium internal data (received 2026-12-09
from Tuan Nguyen, Vivek Kumar Lab, The Jackson Laboratory / SING).

Inputs (in this directory):
  - SING_261014_behavior_summary.zip (or extracted summary_metrics/ directory):
      * summary_metrics/feature_effects_home_cage.csv    (1,800 rows: 20 lines x 90 features)
      * summary_metrics/feature_dictionary_home_cage.csv (90 rows)
      * summary_metrics/feature_effects_open_field.csv   (9,160 rows: 20 lines x 458 features)
      * summary_metrics/feature_dictionary_open_field.csv (458 rows)

Outputs:
  - sing_2026_behavior_home_cage.tsv   (1,800 rows)
  - sing_2026_behavior_open_field.tsv  (9,160 rows)
"""

from __future__ import annotations

import zipfile
from pathlib import Path
from typing import cast

import pandas as pd
from processing.preprocessing import (
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent
ZIP_FILE = DIR / "SING_261014_behavior_summary.zip"
EXTRACTED_DIR = DIR / "summary_metrics"

HOME_CAGE_OUT = DIR / "sing_2026_behavior_home_cage.tsv"
OPEN_FIELD_OUT = DIR / "sing_2026_behavior_open_field.tsv"

HOME_CAGE_COLS = [
    "perturbed_gene",
    "strain_label",
    "zygosity",
    "feature",
    "feature_group",
    "feature_description",
    "effect",
    "std_effect",
    "se",
    "p",
    "q_bh",
    "study_var",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
]

OPEN_FIELD_COLS = [
    "perturbed_gene",
    "strain_label",
    "zygosity",
    "feature",
    "feature_group",
    "feature_description",
    "effect",
    "std_effect",
    "se",
    "p",
    "q_bh",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
]


def _read_source_csv(member_name: str) -> tuple[pd.DataFrame, str]:
    extracted = EXTRACTED_DIR / member_name
    if extracted.is_file():
        return pd.read_csv(extracted), f"summary_metrics/{member_name}"
    if ZIP_FILE.is_file():
        arc_path = f"summary_metrics/{member_name}"
        with zipfile.ZipFile(ZIP_FILE) as zf, zf.open(arc_path) as fh:
            return pd.read_csv(fh), f"{ZIP_FILE.name}:{arc_path}"
    raise FileNotFoundError(
        f"Could not find {extracted} or {ZIP_FILE} containing summary_metrics/{member_name}"
    )


def _parse_strain_line(line: str) -> tuple[str, str]:
    """Split strain label (e.g. 'Shank3-Het') into (MGI gene symbol, zygosity)."""
    s = str(line).strip()
    if "-" in s:
        gene, suffix = s.rsplit("-", 1)
        if suffix not in {"Het", "Hom"}:
            raise ValueError(f"Unexpected hyphenated strain label: {s!r}")
        return gene, suffix
    return s, ""


def _build_table(
    *,
    effects_csv: str,
    dict_csv: str,
    out_path: Path,
    output_cols: list[str],
    include_study_var: bool,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
) -> pd.DataFrame:
    effects_df, effects_label = _read_source_csv(effects_csv)
    dict_df, dict_label = _read_source_csv(dict_csv)
    tracker.note_input(effects_label)
    tracker.note_input(dict_label)

    missing_features = set(effects_df["feature"]) - set(dict_df["feature"])
    if missing_features:
        raise ValueError(
            f"{effects_csv}: features missing from {dict_csv}: {sorted(missing_features)[:10]}"
        )

    merged = effects_df.merge(
        dict_df[["feature", "group", "description"]],
        on="feature",
        how="left",
        validate="many_to_one",
    ).rename(
        columns={
            "line": "strain_label",
            "group": "feature_group",
            "description": "feature_description",
        }
    )

    parsed = merged["strain_label"].map(_parse_strain_line)
    merged["perturbed_gene"] = parsed.map(lambda t: t[0])
    merged["zygosity"] = parsed.map(lambda t: t[1])

    keep_cols = [
        "perturbed_gene",
        "strain_label",
        "zygosity",
        "feature",
        "feature_group",
        "feature_description",
        "effect",
        "std_effect",
        "se",
        "p",
        "q_bh",
    ]
    if include_study_var:
        keep_cols.append("study_var")

    cleaned = cast(
        pd.DataFrame,
        merged[keep_cols]
        .sort_values(["perturbed_gene", "strain_label", "feature_group", "feature"])
        .reset_index(drop=True),
    )

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(cleaned, label=effects_label)
        .clean_gene("perturbed_gene", species="mouse")
        .reorder(output_cols)
        .write_tsv(out_path)
        .run()
    )
    n_sig = int((out["q_bh"] < 0.05).sum())
    print(
        f"Wrote {len(out):,} rows to {out_path.name} "
        f"({out['perturbed_gene'].nunique()} genes / {out['strain_label'].nunique()} lines x "
        f"{out['feature'].nunique()} features; {n_sig:,} rows with q_bh < 0.05)"
    )
    return out


def main() -> None:
    normalizer = GeneSymbolNormalizer.from_env()
    _build_table(
        effects_csv="feature_effects_home_cage.csv",
        dict_csv="feature_dictionary_home_cage.csv",
        out_path=HOME_CAGE_OUT,
        output_cols=HOME_CAGE_COLS,
        include_study_var=True,
        tracker=Tracker(),
        normalizer=normalizer,
    )
    _build_table(
        effects_csv="feature_effects_open_field.csv",
        dict_csv="feature_dictionary_open_field.csv",
        out_path=OPEN_FIELD_OUT,
        output_cols=OPEN_FIELD_COLS,
        include_study_var=False,
        tracker=Tracker(),
        normalizer=normalizer,
    )


if __name__ == "__main__":
    main()
