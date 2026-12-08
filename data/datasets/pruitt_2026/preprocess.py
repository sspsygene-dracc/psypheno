"""Preprocess Pruitt et al. 2026 zebrafish behavioral phenotype and E2 rescue data.

Source:
  Supplementary Tables 10, 11, and 12 from pruitt_suppl_tables.xlsx.
  Table 10: signed -log10(LMM p-value) for each mutant x behavioral parameter.
    Sign indicates direction of phenotype difference (mutant vs. wild-type).
  Table 11: scaled LMM beta coefficients (effect sizes).
  Table 12: acute and chronic 17β-estradiol (E2) behavioral rescue values
    (dmso, drug, and drug_effect LMM betas/p-values and rescue group) across
    4 homozygous mutants (ash1l, kmt5b, nrxn1ab, scn1lab) x 2 regimens
    (AcuteE2, ChronicE2) x 24 behavioral parameters.
  Pruitt et al. 2026, bioRxiv, doi:10.64898/2026.02.18.706588

  Baseline: 31 zebrafish mutants x 24 behavioral parameters (12 sleep-wake + 12 VSR).
  Linear mixed models (LMM) comparing homozygous mutant vs. wild-type or
  F0 crispant vs. scramble-injected larvae at 5-7 dpf.

Outputs:
    pruitt_2026_zf_behavior.tsv
    pruitt_2026_zf_estradiol_rescue.tsv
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
SOURCE_FILE = DIR / "pruitt_suppl_tables.xlsx"
OUT_FILE = DIR / "pruitt_2026_zf_behavior.tsv"
RESCUE_OUT_FILE = DIR / "pruitt_2026_zf_estradiol_rescue.tsv"

# Full mutant_id -> human HGNC ortholog
MUTANT_TO_HUMAN = {
    "arid1b hom":      "ARID1B",
    "ash1l hom":       "ASH1L",
    "bcl11aab":        "BCL11A",
    "chd8 hom":        "CHD8",
    "kdm5b hom:hom":   "KDM5B",
    "kdm6bab":         "KDM6B",
    "kmt2cab hom:hom": "KMT2C",
    "mbd5":            "MBD5",
    "pogz hom:hom":    "POGZ",
    "ppp2rd5":         "PPP2R5D",
    "setd5":           "SETD5",
    "shank3ab hom:hom":"SHANK3",
    "skiab":           "SKI",
    "slc6a1ab":        "SLC6A1",
    "smarcc2":         "SMARCC2",
    "wacab":           "WAC",
    "ank2ab":          "ANK2",
    "cacna1g hom":     "CACNA1G",
    "cul3 hom:hom":    "CUL3",
    "dyrk1a hom:hom":  "DYRK1A",
    "gria3ab":         "GRIA3",
    "grin2aab hom:hom":"GRIN2A",
    "kmt5b hom":       "KMT5B",
    "nrxn1ab hom:hom": "NRXN1",
    "pten hom:het":    "PTEN",
    "scn1lab hom":     "SCN1A",   # scn1lab is the zebrafish ortholog of human SCN1A
    "chd2":            "CHD2",
    "crebbpab":        "CREBBP",
    "phf12ab":         "PHF12",
    "phf21aab":        "PHF21A",
    "sin3ab":          "SIN3A",
}

# Column header -> human-readable behavioral parameter label
BEHAVIOR_LABELS = {
    "RW:avgAct_d":       "Sleep-Wake: Average Daytime Activity",
    "RW:avgAct_n":       "Sleep-Wake: Average Nighttime Activity",
    "RW:avgWak_d":       "Sleep-Wake: Average Daytime Waking Activity",
    "RW:avgWak_n":       "Sleep-Wake: Average Nighttime Waking Activity",
    "RW:slpBout_d":      "Sleep-Wake: Sleep Bouts Day",
    "RW:slpBout_n":      "Sleep-Wake: Sleep Bouts Night",
    "RW:slpLtcy_d":      "Sleep-Wake: Sleep Latency Day",
    "RW:slpLtcy_n":      "Sleep-Wake: Sleep Latency Night",
    "RW:slpLen_d":       "Sleep-Wake: Sleep Length Day",
    "RW:slpLen_n":       "Sleep-Wake: Sleep Length Night",
    "RW:slp_d":          "Sleep-Wake: Daytime Sleep",
    "RW:slp_n":          "Sleep-Wake: Nighttime Sleep",
    "On:mean:STIM":      "VSR-On: Average Response to All Stimuli",
    "On:mean:POST":      "VSR-On: Average Activity after All Stimuli",
    "On:mean:STIM1":     "VSR-On: Average Response to Stimulus #1",
    "On:mean:POST1":     "VSR-On: Average Activity after Stimulus #1",
    "On:mean:STIM-POST": "VSR-On: Stimulus vs. Post-Stimulus Difference",
    "On:mean:STIM5":     "VSR-On: Average Response to Stimulus #5",
    "Off:mean:STIM":     "VSR-Off: Average Response to All Stimuli",
    "Off:mean:POST":     "VSR-Off: Average Activity after All Stimuli",
    "Off:mean:STIM1":    "VSR-Off: Average Response to Stimulus #1",
    "Off:mean:POST1":    "VSR-Off: Average Activity after Stimulus #1",
    "Off:mean:STIM-POST":"VSR-Off: Stimulus vs. Post-Stimulus Difference",
    "Off:mean:STIM5":    "VSR-Off: Average Response to Stimulus #5",
}

OUTPUT_COLS = [
    "human_gene",
    "zebrafish_gene",
    "mutant_id",
    "behavioral_parameter",
    "pval",
    "beta",
    "human_gene_raw",
    "_human_gene_resolution",
]

# Zebrafish mutant token in Table 12 ("mutant_drug" prefix) -> human HGNC ortholog
RESCUE_GENE_TO_HUMAN = {
    "ash1l": "ASH1L",
    "kmt5b": "KMT5B",
    "nrxn1ab": "NRXN1",
    "scn1lab": "SCN1A",
}

# Table 12 "features" column -> identical human-readable behavioral parameter labels
RESCUE_BEHAVIOR_LABELS = {
    "averageActivity_day2": "Sleep-Wake: Average Daytime Activity",
    "averageActivity_night2": "Sleep-Wake: Average Nighttime Activity",
    "averageWaking_day2": "Sleep-Wake: Average Daytime Waking Activity",
    "averageWaking_night2": "Sleep-Wake: Average Nighttime Waking Activity",
    "sleepBout_day2": "Sleep-Wake: Sleep Bouts Day",
    "sleepBout_night2": "Sleep-Wake: Sleep Bouts Night",
    "sleepLatency_day2": "Sleep-Wake: Sleep Latency Day",
    "sleepLatency_night2": "Sleep-Wake: Sleep Latency Night",
    "sleepLength_day2": "Sleep-Wake: Sleep Length Day",
    "sleepLength_night2": "Sleep-Wake: Sleep Length Night",
    "sleep_day2": "Sleep-Wake: Daytime Sleep",
    "sleep_night2": "Sleep-Wake: Nighttime Sleep",
    "on.mean.STIM": "VSR-On: Average Response to All Stimuli",
    "on.mean.POST": "VSR-On: Average Activity after All Stimuli",
    "on.mean.STIM1": "VSR-On: Average Response to Stimulus #1",
    "on.mean.POST1": "VSR-On: Average Activity after Stimulus #1",
    "on.mean.STIM.POST": "VSR-On: Stimulus vs. Post-Stimulus Difference",
    "on.mean.STIM5": "VSR-On: Average Response to Stimulus #5",
    "off.mean.STIM": "VSR-Off: Average Response to All Stimuli",
    "off.mean.POST": "VSR-Off: Average Activity after All Stimuli",
    "off.mean.STIM1": "VSR-Off: Average Response to Stimulus #1",
    "off.mean.POST1": "VSR-Off: Average Activity after Stimulus #1",
    "off.mean.STIM.POST": "VSR-Off: Stimulus vs. Post-Stimulus Difference",
    "off.mean.STIM5": "VSR-Off: Average Response to Stimulus #5",
}

VALID_REGIMENS = {"AcuteE2", "ChronicE2"}
VALID_RESCUE_GROUPS = {"Rescued", "Partial rescued", "Exacerbated", "Unchanged"}

RESCUE_OUTPUT_COLS = [
    "human_gene",
    "zebrafish_gene",
    "regimen",
    "behavioral_parameter",
    "dmso_beta",
    "dmso_pval",
    "drug_beta",
    "drug_pval",
    "drug_effect_beta",
    "drug_effect_pval",
    "rescue_group",
    "human_gene_raw",
    "_human_gene_resolution",
]


def read_wide(sheet_name: str, *, in_path: Path = SOURCE_FILE) -> pd.DataFrame:
    df = pd.read_excel(in_path, sheet_name=sheet_name, index_col=0, header=0)
    df.index.name = "mutant_id"
    return df


def process_pruitt(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE_FILE,
    out_path: Path = OUT_FILE,
) -> pd.DataFrame:
    score_df = read_wide("Table 10_zf_baseline_pval", in_path=in_path)
    beta_df = read_wide("Table 11_zf_baseline_betas", in_path=in_path)
    tracker.note_input(in_path.name)

    score_long = score_df.reset_index().melt(
        id_vars="mutant_id", var_name="param_key", value_name="signed_log10_pval"
    )
    beta_long = beta_df.reset_index().melt(
        id_vars="mutant_id", var_name="param_key", value_name="beta"
    )

    merged = score_long.merge(beta_long, on=["mutant_id", "param_key"])
    merged["behavioral_parameter"] = merged["param_key"].map(BEHAVIOR_LABELS.get)
    merged["zebrafish_gene"] = merged["mutant_id"].astype(str).str.split().str[0]
    merged["human_gene"] = merged["mutant_id"].map(MUTANT_TO_HUMAN.get)
    merged["pval"] = merged["signed_log10_pval"].abs().apply(lambda x: 10 ** (-x))

    merged = cast(
        pd.DataFrame,
        merged[
            [
                "human_gene",
                "zebrafish_gene",
                "mutant_id",
                "behavioral_parameter",
                "pval",
                "beta",
            ]
        ],
    )
    merged = merged.sort_values(["human_gene", "behavioral_parameter"]).reset_index(
        drop=True
    )

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .from_dataframe(merged, label=in_path.name)
        .clean_gene("human_gene", species="human")
        .reorder(OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    print(f"  {out['human_gene'].nunique()} human genes")
    print(f"  {out['behavioral_parameter'].nunique()} behavioral parameters")
    return out


def process_estradiol_rescue(
    *,
    tracker: Tracker,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper | None = None,
    gencode_clone_index: GencodeCloneIndex | None = None,
    in_path: Path = SOURCE_FILE,
    out_path: Path = RESCUE_OUT_FILE,
) -> pd.DataFrame:
    raw = pd.read_excel(in_path, sheet_name="Table 12_zfE2_acu_chron_values")
    tracker.note_input(in_path.name)

    parts = raw["mutant_drug"].astype(str).str.split("+", n=1, expand=True)
    if parts.shape[1] != 2 or parts[0].isna().any() or parts[1].isna().any():
        raise ValueError("Unexpected mutant_drug format in Table 12 (expected '<gene>+<regimen>')")

    zebrafish_gene = parts[0].str.strip()
    regimen = parts[1].str.strip()

    unknown_genes = sorted(set(zebrafish_gene) - set(RESCUE_GENE_TO_HUMAN))
    if unknown_genes:
        raise ValueError(f"Unmapped zebrafish genes in Table 12: {unknown_genes}")
    unknown_regimens = sorted(set(regimen) - VALID_REGIMENS)
    if unknown_regimens:
        raise ValueError(f"Unexpected regimens in Table 12: {unknown_regimens}")

    behavioral_parameter = raw["features"].map(RESCUE_BEHAVIOR_LABELS.get)
    if behavioral_parameter.isna().any():
        missing = sorted(raw.loc[behavioral_parameter.isna(), "features"].unique())
        raise ValueError(f"Unmapped behavioral features in Table 12: {missing}")

    rescue_group = (
        raw["group"]
        .fillna("")
        .astype(str)
        .str.strip()
        .replace({"NA": ""})
    )
    bad_groups = sorted(set(rescue_group) - VALID_RESCUE_GROUPS - {""})
    if bad_groups:
        raise ValueError(f"Unexpected rescue_group values in Table 12: {bad_groups}")

    tidy = pd.DataFrame(
        {
            "human_gene": zebrafish_gene.map(RESCUE_GENE_TO_HUMAN),
            "zebrafish_gene": zebrafish_gene,
            "regimen": regimen,
            "behavioral_parameter": behavioral_parameter,
            "dmso_beta": raw["dmso.beta"],
            "dmso_pval": raw["dmso.pval"],
            "drug_beta": raw["drug.beta"],
            "drug_pval": raw["drug.pval"],
            "drug_effect_beta": raw["drug_effect.beta"],
            "drug_effect_pval": raw["drug_effect.pval"],
            "rescue_group": rescue_group,
        }
    )
    tidy = tidy.sort_values(
        ["human_gene", "regimen", "behavioral_parameter"]
    ).reset_index(drop=True)

    out = (
        Pipeline(
            out_path.name,
            tracker=tracker,
            normalizer=normalizer,
            ensembl_mapper=ensembl_mapper,
            gencode_clone_index=gencode_clone_index,
        )
        .from_dataframe(tidy, label=f"{in_path.name}:Table 12_zfE2_acu_chron_values")
        .clean_gene("human_gene", species="human")
        .reorder(RESCUE_OUTPUT_COLS)
        .write_tsv(out_path)
        .run()
    )
    print(f"Wrote {len(out)} rows to {out_path.name}")
    print(f"  {out['human_gene'].nunique()} human genes")
    print(f"  {out['regimen'].nunique()} regimens: {sorted(out['regimen'].unique())}")
    print(f"  {out['behavioral_parameter'].nunique()} behavioral parameters")
    return out


def main() -> None:
    tracker = Tracker()
    normalizer = GeneSymbolNormalizer.from_env()
    process_pruitt(tracker=tracker, normalizer=normalizer)
    process_estradiol_rescue(tracker=tracker, normalizer=normalizer)


if __name__ == "__main__":
    main()
