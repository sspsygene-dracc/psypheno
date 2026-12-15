"""Tests for the 7 migrated dataset preprocess.py scripts."""

from __future__ import annotations

import importlib.util
from pathlib import Path
from types import ModuleType

import pandas as pd
import pytest
import yaml

from processing.preprocessing import (
    EnsemblToSymbolMapper,
    GencodeCloneIndex,
    GeneSymbolNormalizer,
    Tracker,
)
from processing.types.table_to_process_config import normalize_column_name

REPO_ROOT = Path(__file__).resolve().parents[2]
DATASETS_DIR = REPO_ROOT / "data" / "datasets"
FIXTURES = Path(__file__).parent / "preprocessing" / "fixtures"


def _load_preprocess(dataset_name: str) -> ModuleType:
    script = DATASETS_DIR / dataset_name / "preprocess.py"
    spec = importlib.util.spec_from_file_location(
        f"preprocess_{dataset_name}", script
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _load_table_config(dataset_name: str, table_name: str) -> dict:
    cfg_path = DATASETS_DIR / dataset_name / "config.yaml"
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
    for table in cfg["tables"]:
        if table["table"] == table_name:
            return table
    raise AssertionError(f"Table {table_name!r} not found in {cfg_path}")


def _assert_matches_config(
    dataset_name: str,
    table_name: str,
    out_path: Path,
    df: pd.DataFrame,
) -> None:
    tbl = _load_table_config(dataset_name, table_name)
    assert out_path.name == tbl["in_path"]
    assert tbl.get("separator", "\t") == "\t"

    cols = list(df.columns)
    for gm in tbl.get("gene_mappings", []):
        col = gm["column_name"]
        assert col in cols
        assert f"{col}_raw" in cols
        assert f"_{col}_resolution" in cols

    for meta_key in ("pvalue_column", "fdr_column", "effect_column"):
        col_name = tbl.get(meta_key)
        if col_name:
            assert col_name in cols

    norm_cols = {normalize_column_name(c) for c in cols}
    for label_key in tbl.get("fieldLabels", {}):
        assert normalize_column_name(label_key) in norm_cols


@pytest.fixture(scope="module")
def normalizer() -> GeneSymbolNormalizer:
    return GeneSymbolNormalizer.from_paths(
        hgnc_file=FIXTURES / "hgnc_stub.txt",
        mgi_file=FIXTURES / "mgi_stub.rpt",
    )


@pytest.fixture(scope="module")
def ensembl_mapper() -> EnsemblToSymbolMapper:
    return EnsemblToSymbolMapper.from_paths(
        hgnc_file=FIXTURES / "hgnc_stub.txt",
        alliance_homology_file=FIXTURES / "alliance_homology_stub.rpt",
    )


@pytest.fixture(scope="module")
def gencode_clone_index() -> GencodeCloneIndex:
    return GencodeCloneIndex.from_paths(
        tsv_path=FIXTURES / "gencode_clone_map_stub.tsv",
    )


def test_boggess_2026_screen_and_cropseq(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("boggess_2026")
    tracker = Tracker()

    # Build synthetic S5 Excel for make_screen
    s5_data: dict[str, list[object]] = {
        "gene": ["BRCA1", "9-Sep"],
        "extra_s5_col": ["drop1", "drop2"],
    }
    for cond_key in mod.CONDITIONS:
        s5_data[f"{cond_key}.log_fold_change"] = [1.2, -0.5]
        s5_data[f"{cond_key}.pvalue"] = [0.001, 0.05]
        s5_data[f"{cond_key}.fdr"] = [0.01, 0.1]
        s5_data[f"{cond_key}.phenotype_score"] = [3.6, -0.65]

    s5_path = tmp_path / "boggess_s5.xlsx"
    pd.DataFrame(s5_data).to_excel(s5_path, index=False)
    screen_out = tmp_path / "boggess_2026_screen.tsv"

    mod.make_screen(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=s5_path,
        out_path=screen_out,
    )

    screen_df = pd.read_csv(screen_out, sep="\t", dtype=str)
    assert screen_df.columns.tolist() == [
        "gene",
        "condition",
        "log2FC",
        "pvalue",
        "fdr",
        "phenotype_score",
        "gene_raw",
        "_gene_resolution",
    ]
    assert "extra_s5_col" not in screen_df.columns
    assert set(screen_df["gene"]) == {"BRCA1", "SEPTIN9"}
    assert len(screen_df) == 2 * len(mod.CONDITIONS)
    _assert_matches_config("boggess_2026", "boggess_2026_screen", screen_out, screen_df)

    screen_sidecar = yaml.safe_load(
        (tmp_path / "boggess_2026_screen.tsv.preprocessing.yaml").read_text()
    )
    assert screen_sidecar["output"] == "boggess_2026_screen.tsv"
    assert screen_sidecar["inputs"] == ["boggess_s5.xlsx"]
    assert "clean_gene_column" in [a["step"] for a in screen_sidecar["actions"]]

    # Build synthetic Source Data Excel for make_cropseq_deg
    fig6c = pd.DataFrame(
        {
            "knockdown": ["BRCA1", "BRCA1", "BRCA1"],
            "gene": ["9-Sep", "nan-42", "BRCA1"],
            "log2FoldChange": [1.5, 0.2, -2.0],
            "pvalue": [1e-4, 0.5, 1e-10],
            "padj": [1e-3, 0.8, 1e-9],
            "lfcSE": [0.3, 0.4, 0.2],
            "stat": [5.0, 0.5, -10.0],
            "baseMean": [100.0, 50.0, 200.0],
            "extra_raw_col": ["junk1", "junk2", "junk3"],
        }
    )
    fig6f = pd.DataFrame(
        {
            "knockdown": ["SEPT9"],
            "gene": ["MARCH1"],
            "log2FoldChange": [-0.8],
            "pvalue": [0.002],
            "padj": [0.02],
            "lfcSE": [0.25],
            "stat": [-3.2],
            "baseMean": [150.0],
            "another_extra": ["x"],
        }
    )
    src_data_path = tmp_path / "boggess_source_data.xlsx"
    with pd.ExcelWriter(src_data_path) as writer:
        fig6c.to_excel(writer, sheet_name="Figure6c", index=False)
        fig6f.to_excel(writer, sheet_name="Figure6f", index=False)

    cropseq_out = tmp_path / "boggess_2026_cropseq_deg.tsv"
    mod.make_cropseq_deg(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=src_data_path,
        out_path=cropseq_out,
    )

    cropseq_df = pd.read_csv(cropseq_out, sep="\t", dtype=str)
    assert cropseq_df.columns.tolist() == [
        "knockdown",
        "gene",
        "log2FC",
        "pvalue",
        "padj",
        "log2FC_SE",
        "stat",
        "baseMean",
        "knockdown_raw",
        "_knockdown_resolution",
        "gene_raw",
        "_gene_resolution",
    ]
    assert "extra_raw_col" not in cropseq_df.columns
    assert "another_extra" not in cropseq_df.columns
    # nan-42 and self-referential BRCA1==BRCA1 dropped -> 2 rows left
    assert len(cropseq_df) == 2
    assert cropseq_df["knockdown"].tolist() == ["BRCA1", "SEPTIN9"]
    assert cropseq_df["gene"].tolist() == ["SEPTIN9", "MARCHF1"]
    _assert_matches_config(
        "boggess_2026", "boggess_2026_cropseq_deg", cropseq_out, cropseq_df
    )

    cropseq_sidecar = yaml.safe_load(
        (tmp_path / "boggess_2026_cropseq_deg.tsv.preprocessing.yaml").read_text()
    )
    assert cropseq_sidecar["inputs"] == ["boggess_source_data.xlsx"]
    steps = [a["step"] for a in cropseq_sidecar["actions"]]
    assert "rename" in steps
    assert "drop_columns" in steps
    assert "filter_rows" in steps
    assert "clean_gene_column" in steps
    assert "reorder" in steps


def test_cui_2026_preserves_unmapped_and_resolves_ensembl_and_clone(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("cui_2026")
    tracker = Tracker()

    data: dict[str, list[object]] = {
        "Ensembl ID": [
            "ENSG00000012048",  # maps to BRCA1
            "ENSG00000145416.12",  # versioned -> MARCHF1
            "ENSG00000999999",  # unmapped -> must NOT be dropped!
            "RP11-100A1.1",  # clone -> BRCA1
        ]
    }
    for wk in mod.TIMEPOINTS:
        for geno in mod.GENOTYPES:
            data[f"{wk}_{geno}_Log2FC_shrink"] = [0.5, -0.3, 0.1, 0.8]
            data[f"{wk}_{geno}_stat"] = [2.1, -1.5, 0.4, 3.0]
            data[f"{wk}_{geno}_P_adj"] = [0.01, 0.04, 0.9, 0.002]

    in_path = tmp_path / "cui_suppl_table_1.xlsx"
    with pd.ExcelWriter(in_path) as writer:
        pd.DataFrame(data).to_excel(writer, sheet_name=mod.SHEET, index=False)

    out_path = tmp_path / "cui_2026_deg.tsv"
    mod.process_cui(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_path,
        out_path=out_path,
    )

    df = pd.read_csv(out_path, sep="\t", dtype=str)
    assert df.columns.tolist() == mod.OUTPUT_COLS
    # 4 input genes * 3 timepoints * 2 genotypes = 24 rows (none dropped!)
    assert len(df) == 24
    _assert_matches_config("cui_2026", "cui_2026_deg", out_path, df)

    by_ens = df.groupby("gene_ensembl").first()
    assert by_ens.loc["ENSG00000012048", "gene"] == "BRCA1"
    assert by_ens.loc["ENSG00000012048", "_gene_resolution"] == "rescued_ensembl_map"
    assert by_ens.loc["ENSG00000145416.12", "gene"] == "MARCHF1"
    assert by_ens.loc["ENSG00000145416.12", "_gene_resolution"] == "rescued_ensembl_map"
    assert by_ens.loc["ENSG00000999999", "gene"] == "ENSG00000999999"
    assert by_ens.loc["ENSG00000999999", "gene_raw"] == "ENSG00000999999"
    assert (
        by_ens.loc["ENSG00000999999", "_gene_resolution"] == "non_symbol_ensembl_human"
    )
    assert by_ens.loc["RP11-100A1.1", "gene"] == "BRCA1"
    assert (
        by_ens.loc["RP11-100A1.1", "_gene_resolution"]
        == "rescued_gencode_clone_hgnc_symbol"
    )

    sidecar = yaml.safe_load(
        (tmp_path / "cui_2026_deg.tsv.preprocessing.yaml").read_text()
    )
    assert sidecar["inputs"] == ["cui_suppl_table_1.xlsx"]
    assert [a["step"] for a in sidecar["actions"]].count("clean_gene_column") == 2


def test_geschwind_2026_preserves_unmapped_and_resolves_ensembl_and_clone(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("geschwind_2026")
    tracker = Tracker()

    in_path = tmp_path / "DGE_allContrasts_allGenes.csv"
    pd.DataFrame(
        {
            "Gene": ["ENSG00000012048", "ENSG00000999999", "RP11-200B2.2"],
            "SEPT9_vs_Control_logFC": [1.1, -0.2, 0.6],
            "SEPT9_vs_Control_AveExpr": [5.0, 2.0, 4.0],
            "SEPT9_vs_Control_t": [4.0, -0.5, 2.2],
            "SEPT9_vs_Control_P.Value": [1e-4, 0.6, 0.03],
            "SEPT9_vs_Control_adj.P.Val": [1e-3, 0.9, 0.08],
            "SEPT9_vs_Control_B": [2.5, -3.1, 0.1],
        }
    ).to_csv(in_path, index=False)

    out_path = tmp_path / "geschwind_2026_deg.tsv"
    mod.process_geschwind(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_path,
        out_path=out_path,
    )

    df = pd.read_csv(out_path, sep="\t", dtype=str)
    assert df.columns.tolist() == mod.OUTPUT_COLS
    assert len(df) == 3
    assert df["perturbed_gene"].unique().tolist() == ["SEPTIN9"]
    _assert_matches_config("geschwind_2026", "geschwind_2026_deg", out_path, df)

    by_ens = df.set_index("gene_ensembl")
    assert by_ens.loc["ENSG00000012048", "gene"] == "BRCA1"
    assert by_ens.loc["ENSG00000012048", "_gene_resolution"] == "rescued_ensembl_map"
    assert by_ens.loc["ENSG00000999999", "gene"] == "ENSG00000999999"
    assert (
        by_ens.loc["ENSG00000999999", "_gene_resolution"] == "non_symbol_ensembl_human"
    )
    assert by_ens.loc["RP11-200B2.2", "gene"] == "MATR3"
    assert (
        by_ens.loc["RP11-200B2.2", "_gene_resolution"]
        == "rescued_gencode_clone_hgnc_symbol"
    )

    sidecar = yaml.safe_load(
        (tmp_path / "geschwind_2026_deg.tsv.preprocessing.yaml").read_text()
    )
    assert sidecar["inputs"] == ["DGE_allContrasts_allGenes.csv"]
    assert [a["step"] for a in sidecar["actions"]].count("clean_gene_column") == 2


def test_li_2023_projection_and_gene_cleaning(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("li_2023")
    tracker = Tracker()

    in_path = tmp_path / "li_suppl_data2.txt"
    pd.DataFrame(
        {
            "gRNA": ["SEPT9", "BRCA1", "BRCA1", "BRCA1"],
            "feature": [
                "9-Sep",
                "MARCH1",
                "iCrop-Chong.Guides.and.BC.masked.FIX",
                "After-flox.Flag.NLS.Cas9.dTom.WPRE.HAL.SV40",
            ],
            "lineage": ["excitatory", "inhibitory", "excitatory", "inhibitory"],
            "avg_log2FC": ["0.75", "-0.60", "1.10", "-0.90"],
            "p_val": ["0.001", "0.005", "0.01", "0.02"],
            "p_val_adj": ["0.01", "0.03", "0.05", "0.06"],
            "pct.1": ["0.45", "0.30", "0.80", "0.75"],
            "pct.2": ["0.20", "0.50", "0.85", "0.70"],
            "extra_cluster_col": ["c1", "c2", "c3", "c4"],
        }
    ).to_csv(in_path, sep="\t", index=False)

    out_path = tmp_path / "li_2023_deg.tsv"
    mod.process_li(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_path,
        out_path=out_path,
    )

    df = pd.read_csv(out_path, sep="\t", dtype=str)
    assert df.columns.tolist() == mod.OUTPUT_COLS
    assert "extra_cluster_col" not in df.columns
    assert df["perturbed_gene"].tolist() == ["SEPTIN9", "BRCA1"]
    assert df["gene"].tolist() == ["SEPTIN9", "MARCHF1"]
    _assert_matches_config("li_2023", "li_2023_deg", out_path, df)

    sidecar = yaml.safe_load(
        (tmp_path / "li_2023_deg.tsv.preprocessing.yaml").read_text()
    )
    assert sidecar["inputs"] == ["li_suppl_data2.txt"]
    steps = [a["step"] for a in sidecar["actions"]]
    assert "drop_columns" in steps
    assert "filter_rows" in steps
    fr = next(a for a in sidecar["actions"] if a["step"] == "filter_rows")
    assert fr["dropped"] == 2


def test_liang_2026_concat_sheets_and_projection(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("liang_2026")
    tracker = Tracker()

    src_dir = tmp_path / "Data_for_Brittney"
    src_dir.mkdir()
    pd.DataFrame(
        {
            "p_val": [0.001],
            "avg_log2FC": [1.2],
            "pct.1": [0.5],
            "pct.2": [0.2],
            "p_val_adj": [0.01],
            "extra_seurat_col": ["drop_me"],
        },
        index=pd.Index(["9-Sep"]),
    ).to_csv(src_dir / "GABA_0hr_BRCA1.csv")
    pd.DataFrame(
        {
            "p_val": [0.004],
            "avg_log2FC": [-0.9],
            "pct.1": [0.3],
            "pct.2": [0.6],
            "p_val_adj": [0.04],
            "extra_seurat_col": ["drop_me_too"],
        },
        index=pd.Index(["MARCH1"]),
    ).to_csv(src_dir / "glut_6hr_SEPT9.csv")

    out_path = tmp_path / "liang_2026_ko_deg.tsv"
    mod.process_liang(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        src_dir=src_dir,
        out_path=out_path,
    )

    df = pd.read_csv(out_path, sep="\t", dtype=str)
    assert df.columns.tolist() == mod.OUTPUT_COLS
    assert "extra_seurat_col" not in df.columns
    assert df["perturbed_gene"].tolist() == ["BRCA1", "SEPTIN9"]
    assert df["gene"].tolist() == ["SEPTIN9", "MARCHF1"]
    assert df["cell_type"].tolist() == ["GABAergic", "Glutamatergic"]
    assert df["time_point"].tolist() == ["0hr", "6hr"]
    _assert_matches_config("liang_2026", "liang_2026_ko_deg", out_path, df)

    sidecar = yaml.safe_load(
        (tmp_path / "liang_2026_ko_deg.tsv.preprocessing.yaml").read_text()
    )
    assert sidecar["inputs"] == ["GABA_0hr_BRCA1.csv", "glut_6hr_SEPT9.csv"]
    steps = [a["step"] for a in sidecar["actions"]]
    assert "drop_columns" in steps
    assert "clean_gene_column" in steps
    assert "reorder" in steps


def test_pruitt_2026_behavior_pipeline(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("pruitt_2026")
    tracker = Tracker()

    pvals = pd.DataFrame(
        {"RW:avgAct_d": [2.0, -3.0]},
        index=pd.Index(["arid1b hom", "scn1lab hom"], name="mutant_id"),
    )
    betas = pd.DataFrame(
        {"RW:avgAct_d": [0.45, -0.80]},
        index=pd.Index(["arid1b hom", "scn1lab hom"], name="mutant_id"),
    )
    in_path = tmp_path / "pruitt_suppl_tables.xlsx"
    with pd.ExcelWriter(in_path) as writer:
        pvals.to_excel(writer, sheet_name="Table 10_zf_baseline_pval")
        betas.to_excel(writer, sheet_name="Table 11_zf_baseline_betas")

    out_path = tmp_path / "pruitt_2026_zf_behavior.tsv"
    mod.process_pruitt(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_path,
        out_path=out_path,
    )

    df = pd.read_csv(out_path, sep="\t", dtype=str)
    assert df.columns.tolist() == mod.OUTPUT_COLS
    assert df["human_gene"].tolist() == ["ARID1B", "SCN1A"]
    assert df["zebrafish_gene"].tolist() == ["arid1b", "scn1lab"]
    assert df["behavioral_parameter"].tolist() == [
        "Sleep-Wake: Average Daytime Activity",
        "Sleep-Wake: Average Daytime Activity",
    ]
    assert pytest.approx(float(df.loc[0, "pval"])) == 0.01
    assert pytest.approx(float(df.loc[1, "pval"])) == 0.001
    _assert_matches_config("pruitt_2026", "pruitt_2026_zf_behavior", out_path, df)

    sidecar = yaml.safe_load(
        (tmp_path / "pruitt_2026_zf_behavior.tsv.preprocessing.yaml").read_text()
    )
    assert sidecar["inputs"] == ["pruitt_suppl_tables.xlsx"]
    assert [a["step"] for a in sidecar["actions"]].count("clean_gene_column") == 1


def test_zheng_2026_controls_dropped_and_mouse_genes_cleaned(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("zheng_2026")
    tracker = Tracker()

    raw_df = pd.DataFrame(
        {
            "Perturbation": ["conditionp53_g2", "conditionST2_g1", "conditionNT1_g2"],
            "Gene": ["p53", "Mtap", "Slc30a3"],
            "logFC": ["1.4", "0.2", "-0.5"],
            "logCPM": ["5.1", "4.0", "3.8"],
            "LR": ["12.3", "1.1", "2.4"],
            "PValue": ["1e-4", "0.3", "0.1"],
            "padj": ["0.005", "0.04", "0.02"],
            "CT": ["L4-5.IT", "L5.ET", "Sst"],
            "extra_raw_col": ["x", "y", "z"],
        }
    )
    in_path = tmp_path / "zheng_2026_results.DE.EdgeR.tsv"
    raw_df.to_csv(in_path, sep="\t", index=False)

    out_path = tmp_path / "zheng_2026_deg.tsv"
    mod.process_zheng(
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_path,
        out_path=out_path,
    )

    df = pd.read_csv(out_path, sep="\t", dtype=str)
    assert df.columns.tolist() == mod.OUTPUT_COLS
    assert "extra_raw_col" not in df.columns
    assert len(df) == 1
    assert df.loc[0, "perturbation"] == "Trp53"
    assert df.loc[0, "perturbation_raw"] == "p53"
    assert df.loc[0, "Gene"] == "Trp53"
    assert df.loc[0, "Gene_raw"] == "p53"
    assert df.loc[0, "cell_type"] == "Layer 4-5 IT"
    _assert_matches_config("zheng_2026", "zheng_2026_deg", out_path, df)

    sidecar = yaml.safe_load(
        (tmp_path / "zheng_2026_deg.tsv.preprocessing.yaml").read_text()
    )
    assert sidecar["inputs"] == ["zheng_2026_results.DE.EdgeR.tsv"]
    steps = [a["step"] for a in sidecar["actions"]]
    assert "filter_rows" in steps
    assert "drop_columns" in steps
    assert steps.count("clean_gene_column") == 2


def test_polygenic_risk_20_drops_rna_family_and_rescues_hsa_mir_6723(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    mod = _load_preprocess("polygenic-risk-20")
    tracker = Tracker()

    in_path = tmp_path / "Supp_1_all.csv"
    pd.DataFrame(
        {
            "perturbed_gene": ["BRCA1"] * 8,
            "target_gene": [
                "BRCA1",
                "SNORA1",
                "hsa-mir-6723",
                "snoU13",
                "snoU109",
                "snoU2-30",
                "snoU2_19",
                "Y_RNA",
            ],
            "logFC": [0.5, 0.2, -0.4, 0.1, 0.2, 0.3, 0.4, 0.5],
            "P.Value": [0.01] * 8,
            "adj.P.Val": [0.05] * 8,
        }
    ).to_csv(in_path, index=False)

    out_path = tmp_path / "Supp_1_all_cleaned.csv"
    mod.process_table(
        in_path=in_path,
        out_path=out_path,
        tracker=tracker,
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
    )

    df = pd.read_csv(out_path, dtype=str)
    # All 5 unresolved RNA-family rows dropped; approved SNORA1 & rescued MTCO1P12 kept.
    assert df["target_gene"].tolist() == ["BRCA1", "SNORA1", "MTCO1P12"]
    assert df["_target_gene_resolution"].tolist() == [
        "passed_through",
        "passed_through",
        "rescued_manual_alias",
    ]
    sidecar = yaml.safe_load(
        (tmp_path / "Supp_1_all_cleaned.csv.preprocessing.yaml").read_text()
    )
    fr = next(a for a in sidecar["actions"] if a["step"] == "filter_rows")
    assert fr["dropped"] == 5


def test_gandal_2018_and_2022_drop_rna_family_and_rescue_hsa_mir_6723(
    tmp_path: Path,
    normalizer: GeneSymbolNormalizer,
    ensembl_mapper: EnsemblToSymbolMapper,
    gencode_clone_index: GencodeCloneIndex,
) -> None:
    # Gandal 2018 bulk DE
    mod18 = _load_preprocess("gandal-2018-postmortem-cortex")
    in_18 = tmp_path / "aat8127_table_s1.xlsx"
    df_18_in = pd.DataFrame(
        {
            "ensembl_gene_id": [
                "ENSG00000012048",
                "ENSG00000201105",
                "ENSG00000237973",
                "ENSG00000243321",
                "ENSG00000200001",
            ],
            "gene_name": ["BRCA1", "SNORA1", "hsa-mir-6723", "snoU13", "Y_RNA"],
            "ASD.log2FC": [0.1, 0.2, 0.3, 0.4, 0.5],
            "ASD.Std.Error": [0.05] * 5,
            "ASD.DF": [10] * 5,
            "ASD.t.value": [2.0] * 5,
            "ASD.p.value": [0.01] * 5,
            "ASD.fdr": [0.05] * 5,
            "SCZ.log2FC": [0.1] * 5,
            "SCZ.Std.Error": [0.05] * 5,
            "SCZ.DF": [10] * 5,
            "SCZ.t.value": [2.0] * 5,
            "SCZ.p.value": [0.01] * 5,
            "SCZ.fdr": [0.05] * 5,
            "BD.log2FC": [0.1] * 5,
            "BD.Std.Error": [0.05] * 5,
            "BD.DF": [10] * 5,
            "BD.t.value": [2.0] * 5,
            "BD.p.value": [0.01] * 5,
            "BD.fdr": [0.05] * 5,
        }
    )
    with pd.ExcelWriter(in_18) as writer:
        df_18_in.to_excel(writer, sheet_name="DGE", index=False)

    out_18 = tmp_path / "gandal_2018_bulk_de.tsv"
    mod18.process_gandal_2018(
        tracker=Tracker(),
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_18,
        out_path=out_18,
    )
    res_18 = pd.read_csv(out_18, sep="\t", dtype=str)
    assert res_18["gene_symbol"].tolist() == ["BRCA1", "SNORA1", "MTCO1P12"]
    assert res_18["_gene_symbol_resolution"].tolist() == [
        "passed_through",
        "passed_through",
        "rescued_id_ensembl_id",
    ]

    # Gandal 2022 bulk DE
    mod22 = _load_preprocess("gandal-2022-autism-cortex")
    in_22 = tmp_path / "41586_2022_5377_MOESM5_ESM.xlsx"
    df_22_in = pd.DataFrame(
        {
            "ensembl_gene_id": [
                "ENSG00000012048",
                "ENSG00000201105",
                "ENSG00000237973",
                "ENSG00000243321",
                "ENSG00000200002",
            ],
            "external_gene_name": [
                "BRCA1",
                "SNORA1",
                "hsa-mir-6723",
                "snoU13",
                "Metazoa_SRP",
            ],
            "WholeCortex_ASD_logFC": [0.1, 0.2, 0.3, 0.4, 0.5],
            "WholeCortex_ASD_FDR": [0.05] * 5,
        }
    )
    with pd.ExcelWriter(in_22) as writer:
        df_22_in.to_excel(writer, sheet_name="DEGene_Statistics", index=False)

    out_22 = tmp_path / "gandal_2022_bulk_de_per_region.tsv"
    mod22.process_bulk(
        tracker=Tracker(),
        normalizer=normalizer,
        ensembl_mapper=ensembl_mapper,
        gencode_clone_index=gencode_clone_index,
        in_path=in_22,
        out_path=out_22,
    )
    res_22 = pd.read_csv(out_22, sep="\t", dtype=str)
    assert res_22["gene_symbol"].tolist() == ["BRCA1", "SNORA1", "MTCO1P12"]
    assert res_22["_gene_symbol_resolution"].tolist() == [
        "passed_through",
        "passed_through",
        "rescued_id_ensembl_id",
    ]
