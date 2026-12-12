"""Preprocess SING LSFM (Yongsoo Kim Lab, Penn State) regional cytoarchitecture L4 stats.

Unpublished SSPsyGene Level 4 consortium internal data (received 2026-12-10
from Ingvild Elise Bjerke, Yongsoo Kim Lab, Penn State / SING; staged at
/hive/groups/SSPsyGene/level4/SING_LSFM/adjusted_effects.csv).

Inputs (in this directory):
  - adjusted_effects.csv (44,160 rows x 38 cols; 20,726 effect_supported == True)

Outputs:
  - sing_2026_lsfm_neun.tsv  (8,312 supported rows — NeuN+ neurons, ch1_neun)
  - sing_2026_lsfm_iba1.tsv  (12,414 supported rows — Iba1+ microglia, ch2_iba1)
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
RAW_CSV = DIR / "adjusted_effects.csv"
NEUN_OUT = DIR / "sing_2026_lsfm_neun.tsv"
IBA1_OUT = DIR / "sing_2026_lsfm_iba1.tsv"

METRIC_UNITS: dict[str, str] = {
    "object_count": "objects",
    "median_object_area_um2": "um2",
}

OUTPUT_COLS = [
    "perturbed_gene",
    "strain_label",
    "zygosity",
    "assigned_control_line",
    "age_group",
    "metric_name",
    "metric_units",
    "region_id",
    "region_name",
    "region_category",
    "region_metric",
    "comparison_n",
    "control_n",
    "comparison_raw_mean",
    "control_raw_mean",
    "comparison_raw_sd",
    "control_raw_sd",
    "adjusted_difference",
    "adjusted_difference_se",
    "adjusted_difference_ci_low",
    "adjusted_difference_ci_high",
    "t_statistic",
    "residual_df",
    "p_value",
    "residual_sd",
    "hedges_correction",
    "hedges_g",
    "hedges_g_ci_low",
    "hedges_g_ci_high",
    "fdr_within_line",
    "fdr_within_line_family_n",
    "fdr_across_lines",
    "fdr_across_lines_family_n",
    "perturbed_gene_raw",
    "_perturbed_gene_resolution",
]


def _parse_strain_line(line: str) -> tuple[str, str]:
    s = str(line).strip()
    if "-" in s:
        gene, suffix = s.rsplit("-", 1)
        if suffix not in {"Het", "Hom"}:
            raise ValueError(f"Unexpected hyphenated comparison_line: {s!r}")
        return gene, suffix
    return s, ""


def _build_channel_table(
    df: pd.DataFrame,
    *,
    channel: str,
    out_path: Path,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
) -> pd.DataFrame:
    tracker.note_input(RAW_CSV.name)
    sub = df[df["channel"] == channel].copy()
    if sub.empty:
        raise ValueError(f"No supported rows found for channel {channel!r}")

    parsed = sub["comparison_line"].map(_parse_strain_line)
    sub["perturbed_gene"] = parsed.map(lambda t: t[0])
    sub["strain_label"] = sub["comparison_line"].astype(str).str.strip()
    sub["zygosity"] = parsed.map(lambda t: t[1])
    sub["metric_units"] = sub["metric"].map(METRIC_UNITS)
    if sub["metric_units"].isna().any():
        unknown = sorted(sub.loc[sub["metric_units"].isna(), "metric"].unique())
        raise ValueError(f"Unknown metric value(s): {unknown}")
    sub["region_category"] = sub["category"]
    sub["region_metric"] = (
        sub["region_name"].astype(str) + " (" + sub["metric_name"].astype(str) + ")"
    )

    for int_col in (
        "comparison_n",
        "control_n",
        "fdr_within_line_family_n",
        "fdr_across_lines_family_n",
    ):
        sub[int_col] = sub[int_col].astype(int)

    keep_cols = [
        c
        for c in OUTPUT_COLS
        if c not in {"perturbed_gene_raw", "_perturbed_gene_resolution"}
    ]
    cleaned = cast(
        pd.DataFrame,
        sub[keep_cols]
        .sort_values(
            ["perturbed_gene", "strain_label", "age_group", "metric_name", "region_id"]
        )
        .reset_index(drop=True),
    )

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
        )
        .from_dataframe(cleaned, label=f"{RAW_CSV.name} (channel={channel}, effect_supported=True)")
        .clean_gene("perturbed_gene", species="mouse")
        .reorder(OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    n_sig_within = int((out["fdr_within_line"] < 0.05).sum())
    n_sig_across = int((out["fdr_across_lines"] < 0.05).sum())
    print(
        f"Wrote {len(out):,} rows to {out_path.name} "
        f"({out['perturbed_gene'].nunique()} genes / {out['strain_label'].nunique()} lines, "
        f"{out['region_id'].nunique()} regions; "
        f"fdr_within_line<0.05: {n_sig_within:,}, fdr_across_lines<0.05: {n_sig_across:,})"
    )
    return out


def main() -> None:
    if not RAW_CSV.is_file():
        raise FileNotFoundError(
            f"Missing raw input {RAW_CSV}. Copy from /hive/groups/SSPsyGene/level4/SING_LSFM/adjusted_effects.csv"
        )
    df = pd.read_csv(RAW_CSV)
    n_total = len(df)
    supported = df[df["effect_supported"] == True].copy()
    print(
        f"Loaded {n_total:,} total rows from {RAW_CSV.name}; "
        f"retaining {len(supported):,} effect_supported==True rows "
        f"(dropped {n_total - len(supported):,} unsupported rows with n<4 per group)."
    )

    normalizer = GeneSymbolNormalizer.from_env()
    _build_channel_table(
        supported,
        channel="ch1_neun",
        out_path=NEUN_OUT,
        tracker=Tracker(),
        normalizer=normalizer,
    )
    _build_channel_table(
        supported,
        channel="ch2_iba1",
        out_path=IBA1_OUT,
        tracker=Tracker(),
        normalizer=normalizer,
    )


if __name__ == "__main__":
    main()
