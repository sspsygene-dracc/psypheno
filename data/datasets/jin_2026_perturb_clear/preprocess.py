"""Preprocess Jin Lab Perturb-CLEAR in vivo neuronal morphology screen data.

Unpublished SSPsyGene Level 4 (L4) consortium data (Xin Jin Lab, SING / Scripps
Research; Dec 7, 2026 L4 drop).

Inputs (in this directory, copied from L4 storage):
  - NDD screen raw metrics and test results.xlsx
      * Sheet "NDD screen statistics" (720 rows: 10 perturbations x 2 cell types x 36 metrics)
      * Sheet "Adnp basal dendrites" (19 rows: NDD_screen cohort, L4/5 IT)
  - NDD screen and Adnp validation sample summary.xlsx
      * Sheet "NDD screen metadata" (909 neurons across 26 P14 mouse brains)
  - Adnp validation raw metrics and test results.xlsx
      * Sheet "Adnp basal metrics" (19 rows: Adnp_validation cohort, L4/5 IT)

Outputs:
  - jin_2026_ndd_morph_screen.tsv   (720 rows)
  - jin_2026_adnp_basal_morph.tsv   (38 rows)
"""

from __future__ import annotations

from pathlib import Path
from typing import cast

import pandas as pd
from processing.preprocessing import (
    GeneSymbolNormalizer,
    Pipeline,
    Tracker,
)

DIR = Path(__file__).resolve().parent

NDD_SCREEN_FILE = DIR / "NDD screen raw metrics and test results.xlsx"
SAMPLE_SUMMARY_FILE = DIR / "NDD screen and Adnp validation sample summary.xlsx"
ADNP_VAL_FILE = DIR / "Adnp validation raw metrics and test results.xlsx"

NDD_SCREEN_OUT = DIR / "jin_2026_ndd_morph_screen.tsv"
ADNP_BASAL_OUT = DIR / "jin_2026_adnp_basal_morph.tsv"

VALID_COMPARTMENTS = {"Global", "Basal", "Oblique", "Tuft"}

NDD_SCREEN_COLS = [
    "perturbation",
    "cell_type",
    "compartment",
    "metric",
    "estimate",
    "std_error",
    "df",
    "t_value",
    "pval",
    "padj",
    "n_neurons_perturbed",
    "n_brains_perturbed",
    "n_neurons_control",
    "n_brains_control",
    "perturbation_raw",
    "_perturbation_resolution",
]

ADNP_BASAL_COLS = [
    "perturbation",
    "cohort",
    "cell_type",
    "metric",
    "estimate",
    "std_error",
    "df",
    "t_value",
    "pval",
    "padj",
    "perturbation_raw",
    "_perturbation_resolution",
]


def process_ndd_morph_screen(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    stats_path: Path = NDD_SCREEN_FILE,
    meta_path: Path = SAMPLE_SUMMARY_FILE,
    out_path: Path = NDD_SCREEN_OUT,
) -> pd.DataFrame:
    stats = pd.read_excel(
        stats_path, sheet_name="NDD screen statistics", header=1
    )
    meta = pd.read_excel(
        meta_path, sheet_name="NDD screen metadata", header=1
    )
    tracker.note_input(stats_path.name)
    tracker.note_input(meta_path.name)

    if not stats["Test"].astype(str).str.startswith("Perturbation").all():
        bad = sorted(
            stats.loc[
                ~stats["Test"].astype(str).str.startswith("Perturbation"), "Test"
            ].unique()
        )
        raise ValueError(f"Unexpected Test values without 'Perturbation' prefix: {bad}")

    stats["perturbation"] = stats["Test"].astype(str).str.removeprefix("Perturbation")
    stats["compartment"] = stats["Metric"].astype(str).str.split("_", n=1).str[0]
    unknown_comp = set(stats["compartment"].unique()) - VALID_COMPARTMENTS
    if unknown_comp:
        raise ValueError(f"Unexpected dendritic compartment(s): {sorted(unknown_comp)}")

    # Compute per-(CellType, Perturbation) perturbed counts and per-CellType control counts
    pert_counts = (
        meta[meta["Perturbation"] != "ctrl"]
        .groupby(["CellType", "Perturbation"], as_index=False)
        .agg(
            n_neurons_perturbed=("Neuron", "count"),
            n_brains_perturbed=("Brain", "nunique"),
        )
        .rename(columns={"Perturbation": "perturbation"})
    )
    ctrl_counts = (
        meta[meta["Perturbation"] == "ctrl"]
        .groupby("CellType", as_index=False)
        .agg(
            n_neurons_control=("Neuron", "count"),
            n_brains_control=("Brain", "nunique"),
        )
    )

    merged = stats.merge(
        pert_counts, on=["CellType", "perturbation"], how="left", validate="many_to_one"
    ).merge(ctrl_counts, on="CellType", how="left", validate="many_to_one")

    count_cols = [
        "n_neurons_perturbed",
        "n_brains_perturbed",
        "n_neurons_control",
        "n_brains_control",
    ]
    if merged[count_cols].isna().any().any():
        raise ValueError("Missing sample count join(s) in NDD screen metadata")
    for col in count_cols:
        merged[col] = merged[col].astype(int)

    cleaned = merged.rename(
        columns={
            "CellType": "cell_type",
            "Metric": "metric",
            "Estimate": "estimate",
            "Std..Error": "std_error",
            "t.value": "t_value",
            "Pr...t..": "pval",
        }
    )[
        [
            "perturbation",
            "cell_type",
            "compartment",
            "metric",
            "estimate",
            "std_error",
            "df",
            "t_value",
            "pval",
            "padj",
            "n_neurons_perturbed",
            "n_brains_perturbed",
            "n_neurons_control",
            "n_brains_control",
        ]
    ]
    cleaned = cast(
        pd.DataFrame,
        cleaned.sort_values(
            ["perturbation", "cell_type", "compartment", "metric"]
        ).reset_index(drop=True),
    )

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(cleaned, label=stats_path.name)
        .clean_gene("perturbation", species="mouse")
        .reorder(NDD_SCREEN_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    print(f"  {out['perturbation'].nunique()} mouse genes: {sorted(out['perturbation'].unique())}")
    print(f"  {out['cell_type'].nunique()} cell types, {out['metric'].nunique()} metrics")
    return out


def process_adnp_basal_morph(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    screen_path: Path = NDD_SCREEN_FILE,
    val_path: Path = ADNP_VAL_FILE,
    out_path: Path = ADNP_BASAL_OUT,
) -> pd.DataFrame:
    screen_df = pd.read_excel(
        screen_path, sheet_name="Adnp basal dendrites", header=1
    )
    val_df = pd.read_excel(
        val_path, sheet_name="Adnp basal metrics", header=1
    )
    tracker.note_input(screen_path.name)
    tracker.note_input(val_path.name)

    if set(screen_df["Test"].unique()) != {"GroupAdnp"}:
        raise ValueError(
            f"Unexpected Test values in Adnp basal dendrites: {sorted(screen_df['Test'].unique())}"
        )
    if set(val_df["Test"].unique()) != {"PerturbationAdnp"}:
        raise ValueError(
            f"Unexpected Test values in Adnp basal metrics: {sorted(val_df['Test'].unique())}"
        )

    screen_part = screen_df.rename(
        columns={
            "Metric": "metric",
            "Estimate": "estimate",
            "Std.Error": "std_error",
            "t.value": "t_value",
            "Pr(>|t|)": "pval",
        }
    )[["metric", "estimate", "std_error", "df", "t_value", "pval", "padj"]].copy()
    screen_part["perturbation"] = "Adnp"
    screen_part["cohort"] = "NDD_screen"
    screen_part["cell_type"] = "L4/5 IT"

    val_part = val_df.rename(
        columns={
            "Metric": "metric",
            "Estimate": "estimate",
            "Std..Error": "std_error",
            "t.value": "t_value",
            "Pr...t..": "pval",
        }
    )[["metric", "estimate", "std_error", "df", "t_value", "pval", "padj"]].copy()
    val_part["perturbation"] = "Adnp"
    val_part["cohort"] = "Adnp_validation"
    val_part["cell_type"] = "L4/5 IT"

    combined = cast(
        pd.DataFrame,
        pd.concat([screen_part, val_part], ignore_index=True)[
            [
                "perturbation",
                "cohort",
                "cell_type",
                "metric",
                "estimate",
                "std_error",
                "df",
                "t_value",
                "pval",
                "padj",
            ]
        ]
        .sort_values(["cohort", "metric"])
        .reset_index(drop=True),
    )

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(combined, label=f"{screen_path.name} + {val_path.name}")
        .clean_gene("perturbation", species="mouse")
        .reorder(ADNP_BASAL_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    print(f"  cohorts: {out['cohort'].value_counts().to_dict()}")
    return out


def main() -> None:
    normalizer = GeneSymbolNormalizer.from_env()
    process_ndd_morph_screen(tracker=Tracker(), normalizer=normalizer)
    process_adnp_basal_morph(tracker=Tracker(), normalizer=normalizer)


if __name__ == "__main__":
    main()
