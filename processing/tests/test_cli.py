"""Tests for the `sspsygene` Click CLI (load-db variants).

These exercise `processing.click.main:cli` via Click's CliRunner against
the same mini fixture used by the sq_load integration test. Coverage
focuses on argument plumbing, --dataset filtering, error handling, and
--skip-missing-datasets — not on the loader internals (those have their
own integration test).
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from processing import config as config_mod
from processing.click.main import cli

_FAST_FLAGS = ["--skip-gene-descriptions", "--no-index"]


def _out_db(mini_data_root: Path) -> Path:
    return mini_data_root / "db" / "mini.db"


def test_load_db_full_run(mini_fixture: Path) -> None:
    runner = CliRunner()
    result = runner.invoke(cli, ["load-db", *_FAST_FLAGS])
    assert result.exit_code == 0, result.output
    assert "SSPSYGENE_EXPORTS_DIR" in result.output
    out_db = _out_db(mini_fixture)
    assert out_db.exists()
    assert (out_db.parent / "exports" / "all-tables.zip").is_file()

    # The expected dynamic table is present.
    conn = sqlite3.connect(out_db)
    try:
        names = {
            r[0]
            for r in conn.execute(
                "SELECT table_name FROM data_tables"
            ).fetchall()
        }
    finally:
        conn.close()
    assert names == {"mini_perturb_deg", "mini_embargoed_deg"}


def test_load_db_dataset_filter(mini_fixture: Path) -> None:
    runner = CliRunner()
    result = runner.invoke(
        cli, ["load-db", "--dataset", "mini_perturb", *_FAST_FLAGS]
    )
    assert result.exit_code == 0, result.output
    assert _out_db(mini_fixture).exists()

    conn = sqlite3.connect(_out_db(mini_fixture))
    try:
        (count,) = conn.execute("SELECT COUNT(*) FROM data_tables").fetchone()
    finally:
        conn.close()
    assert count == 1


def test_load_db_unknown_dataset_errors(mini_fixture: Path) -> None:
    runner = CliRunner()
    result = runner.invoke(
        cli, ["load-db", "--dataset", "does-not-exist", *_FAST_FLAGS]
    )
    assert result.exit_code != 0
    # The unknown-dataset path raises FileNotFoundError from
    # TablesConfig.from_yaml_root; Click captures it in `result.exception`.
    assert isinstance(result.exception, FileNotFoundError)
    assert "does-not-exist" in str(result.exception)


def test_load_db_skip_missing_datasets(mini_fixture: Path) -> None:
    """If `--skip-missing-datasets` is passed and a table's input file is
    missing, the run still succeeds and reports the table as skipped."""
    # Move the input file out of the way so the loader sees a missing in_path.
    in_path = mini_fixture / "datasets" / "mini_perturb" / "deg.tsv"
    moved = in_path.with_suffix(".tsv.hidden")
    in_path.rename(moved)
    try:
        runner = CliRunner()
        result = runner.invoke(
            cli, ["load-db", "--skip-missing-datasets", *_FAST_FLAGS]
        )
        assert result.exit_code == 0, result.output
        assert "Skipped (missing)" in result.output
    finally:
        moved.rename(in_path)


def test_load_db_missing_input_without_skip_flag_errors(
    mini_fixture: Path,
) -> None:
    """Without `--skip-missing-datasets`, a missing in_path is fatal."""
    in_path = mini_fixture / "datasets" / "mini_perturb" / "deg.tsv"
    moved = in_path.with_suffix(".tsv.hidden")
    in_path.rename(moved)
    try:
        runner = CliRunner()
        result = runner.invoke(cli, ["load-db", *_FAST_FLAGS])
        assert result.exit_code == 1
        assert "File not found" in result.output
    finally:
        moved.rename(in_path)


def test_load_db_export_only_stages_swaps_and_sets_perms(
    mini_fixture: Path,
) -> None:
    import os
    import stat

    runner = CliRunner()
    res1 = runner.invoke(cli, ["load-db", *_FAST_FLAGS])
    assert res1.exit_code == 0, res1.output

    out_db = _out_db(mini_fixture)
    os.chmod(out_db, 0o600)
    inode_before = out_db.stat().st_ino

    old_umask = os.umask(0o022)
    try:
        res2 = runner.invoke(cli, ["load-db", "--export-only"])
    finally:
        os.umask(old_umask)

    assert res2.exit_code == 0, res2.output
    assert out_db.stat().st_ino != inode_before
    assert stat.S_IMODE(out_db.stat().st_mode) == 0o664
    assert stat.S_IMODE(out_db.parent.stat().st_mode) == 0o2775
    assert not out_db.with_name(out_db.name + ".new").exists()

    exports_dir = out_db.parent / "exports"
    assert exports_dir.is_dir()
    assert stat.S_IMODE(exports_dir.stat().st_mode) == 0o2775
    assert stat.S_IMODE((exports_dir / "tables").stat().st_mode) == 0o2775
    assert stat.S_IMODE((exports_dir / "all-tables.zip").stat().st_mode) == 0o664
    assert not exports_dir.with_name("exports.new").exists()
    assert not exports_dir.with_name("exports.prev").exists()


def test_load_db_export_only_cleans_staging_and_preserves_db_on_failure(
    mini_fixture: Path, monkeypatch
) -> None:
    runner = CliRunner()
    res1 = runner.invoke(cli, ["load-db", *_FAST_FLAGS])
    assert res1.exit_code == 0, res1.output

    out_db = _out_db(mini_fixture)
    exports_dir = out_db.parent / "exports"
    before_bytes = out_db.read_bytes()
    inode_before = out_db.stat().st_ino
    zip_inode_before = (exports_dir / "all-tables.zip").stat().st_ino

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("export error")

    monkeypatch.setattr("processing.exports.write_exports", boom)
    res2 = runner.invoke(cli, ["load-db", "--export-only"])
    assert res2.exit_code != 0
    assert out_db.stat().st_ino == inode_before
    assert out_db.read_bytes() == before_bytes
    assert (exports_dir / "all-tables.zip").stat().st_ino == zip_inode_before
    assert not out_db.with_name(out_db.name + ".new").exists()
    assert not exports_dir.with_name("exports.new").exists()


@pytest.fixture
def cli_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[Path]:
    """Minimal SSPSYGENE_* environment (no homology files required)."""
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    datasets_dir.mkdir(parents=True)
    (data_dir / "db").mkdir(parents=True)
    (datasets_dir / "globals.yaml").write_text(
        "metaAnalysisAssays:\n  - expression\n  - perturbation_deg\n",
        encoding="utf-8",
    )
    cfg = tmp_path / "config.json"
    cfg.write_text(
        json.dumps(
            {
                "table_config_root": "datasets",
                "global_config": "datasets/globals.yaml",
                "gene_map_files": {
                    "hgnc": "homology/hgnc.txt",
                    "mgi": "homology/mgi.rpt",
                    "zfin": "homology/zfin.txt",
                    "alliance_homology_file": "homology/alliance.rpt",
                    "nimh_gene_list": "nimh.csv",
                    "tf_list": "tf.csv",
                },
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(cfg))
    monkeypatch.setenv("SSPSYGENE_DATA_DB", str(data_dir / "db" / "test.db"))
    monkeypatch.delenv("SSPSYGENE_META_DB", raising=False)
    monkeypatch.delenv("SSPSYGENE_OVERVIEW_DB", raising=False)
    monkeypatch.delenv("SSPSYGENE_OVERVIEW_ALL_DB", raising=False)
    config_mod.get_sspsygene_config.cache_clear()
    try:
        yield data_dir
    finally:
        config_mod.get_sspsygene_config.cache_clear()


def test_meta_analysis_cli_forwards_flags_and_assays(
    cli_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.sq_load as sq_load

    seen: dict[str, Any] = {}

    def fake_run_meta_analysis(*args: Any, **kwargs: Any) -> None:
        seen["args"] = args
        seen["kwargs"] = kwargs

    monkeypatch.setattr(sq_load, "run_meta_analysis", fake_run_meta_analysis)

    result = CliRunner().invoke(
        cli, ["meta-analysis", "--no-index", "--no-r-cache"]
    )
    assert result.exit_code == 0, result.output
    assert seen["args"][0] == cli_env / "db" / "test.db"
    assert seen["args"][1] == cli_env / "db" / "test-meta.db"
    assert seen["kwargs"]["no_index"] is True
    assert seen["kwargs"]["use_r_cache"] is False
    assert seen["kwargs"]["force"] is True
    assert seen["kwargs"]["deg_assays"] == {"expression", "perturbation_deg"}


def test_overview_matrix_cli_selects_prod_or_all_db(
    cli_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.sq_load as sq_load

    calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []

    def fake_run_overview(*args: Any, **kwargs: Any) -> None:
        calls.append((args, kwargs))

    monkeypatch.setattr(sq_load, "run_overview_matrix", fake_run_overview)

    res1 = CliRunner().invoke(
        cli, ["overview-matrix", "--no-index", "--min-sig-groups", "4"]
    )
    assert res1.exit_code == 0, res1.output
    assert calls[-1][0][1] == cli_env / "db" / "test-overview.db"
    assert calls[-1][1]["no_index"] is True
    assert calls[-1][1]["min_groups"] == 4
    assert calls[-1][1]["all_destinations"] is False

    res2 = CliRunner().invoke(cli, ["overview-matrix", "--all-destinations"])
    assert res2.exit_code == 0, res2.output
    assert calls[-1][0][1] == cli_env / "db" / "test-overview-all.db"
    assert calls[-1][1]["all_destinations"] is True


def test_subset_db_cli_plumbing_and_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.subset_db as subset_mod

    src_db = tmp_path / "dev.db"
    src_db.write_bytes(b"")
    out_db = tmp_path / "prod.db"
    cfg_root = tmp_path / "datasets"
    cfg_root.mkdir()

    seen: dict[str, Any] = {}

    def fake_subset_db(*args: Any, **kwargs: Any) -> None:
        seen["args"] = args
        seen["kwargs"] = kwargs

    monkeypatch.setattr(subset_mod, "subset_db", fake_subset_db)

    res = CliRunner().invoke(
        cli,
        [
            "subset-db",
            "--destination",
            "prod",
            "--from",
            str(src_db),
            "--to",
            str(out_db),
            "--config-root",
            str(cfg_root),
            "--no-verify",
        ],
    )
    assert res.exit_code == 0, res.output
    assert seen["args"] == (src_db, out_db, "prod")
    assert seen["kwargs"]["verify"] is False
    assert seen["kwargs"]["config_root"] == cfg_root

    def fail_subset(*_args: Any, **_kwargs: Any) -> None:
        raise subset_mod.SubsetError("subset boom")

    monkeypatch.setattr(subset_mod, "subset_db", fail_subset)
    res_err = CliRunner().invoke(
        cli,
        [
            "subset-db",
            "--destination",
            "int",
            "--from",
            str(src_db),
            "--to",
            str(out_db),
            "--config-root",
            str(cfg_root),
        ],
    )
    assert res_err.exit_code == 1
    assert "subset boom" in res_err.output


def test_verify_destination_cli_plumbing_and_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.destination_guard as guard_mod

    db_file = tmp_path / "prod.db"
    db_file.write_bytes(b"")
    cfg_root = tmp_path / "datasets"
    cfg_root.mkdir()

    seen: dict[str, Any] = {}

    def fake_verify(*args: Any, **kwargs: Any) -> None:
        seen["args"] = args
        seen["kwargs"] = kwargs

    monkeypatch.setattr(guard_mod, "verify_destination", fake_verify)
    res = CliRunner().invoke(
        cli,
        [
            "verify-destination",
            str(db_file),
            "--destination",
            "prod",
            "--config-root",
            str(cfg_root),
        ],
    )
    assert res.exit_code == 0, res.output
    assert seen["args"] == (db_file, "prod")
    assert seen["kwargs"]["config_root"] == cfg_root

    def fail_verify(*_args: Any, **_kwargs: Any) -> None:
        raise guard_mod.DestinationGuardError("embargo leak")

    monkeypatch.setattr(guard_mod, "verify_destination", fail_verify)
    res_err = CliRunner().invoke(
        cli,
        [
            "verify-destination",
            str(db_file),
            "--destination",
            "prod",
            "--config-root",
            str(cfg_root),
        ],
    )
    assert res_err.exit_code == 1
    assert "embargo leak" in res_err.output


def test_load_gene_descriptions_cli(
    cli_env: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.gene_descriptions as gd_mod

    called: list[Path] = []
    monkeypatch.setattr(
        gd_mod,
        "build_descriptions_db",
        lambda data_dir: called.append(data_dir) or (data_dir / "db" / "gene_descriptions.db"),
    )
    res = CliRunner().invoke(cli, ["load-gene-descriptions"])
    assert res.exit_code == 0, res.output
    assert called == [cli_env]


def test_preprocess_cli_forwards_options(monkeypatch: pytest.MonkeyPatch) -> None:
    import processing.preprocess_local as pp_mod

    seen: dict[str, Any] = {}
    monkeypatch.setattr(
        pp_mod, "run_local_preprocess", lambda **kw: seen.update(kw)
    )
    res = CliRunner().invoke(
        cli,
        ["preprocess", "--dataset", "ds1", "--max-workers", "3", "--dry-run"],
    )
    assert res.exit_code == 0, res.output
    assert seen == {
        "dataset": "ds1",
        "run_all": False,
        "dry_run": True,
        "max_workers": 3,
    }


def test_pull_data_and_push_data_cli_forward_options(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import processing.pull_data as pull_mod
    import processing.push_data as push_mod

    pull_seen: dict[str, Any] = {}
    push_seen: dict[str, Any] = {}
    monkeypatch.setattr(pull_mod, "run_pull_data", lambda **kw: pull_seen.update(kw))
    monkeypatch.setattr(push_mod, "run_push_data", lambda **kw: push_seen.update(kw))

    res_pull = CliRunner().invoke(
        cli,
        [
            "pull-data",
            "--dataset",
            "ds1",
            "--instance",
            "INT",
            "--host",
            "psygene",
            "--overwrite",
            "--no-shared",
            "--dry-run",
        ],
    )
    assert res_pull.exit_code == 0, res_pull.output
    assert pull_seen == {
        "dataset": "ds1",
        "instance": "int",
        "host": "psygene",
        "overwrite": True,
        "dry_run": True,
        "shared": False,
    }

    res_push = CliRunner().invoke(
        cli,
        ["push-data", "ds1", "ds2", "--instance", "dev", "--host", "hgwdev", "--dry-run"],
    )
    assert res_push.exit_code == 0, res_push.output
    assert push_seen == {
        "datasets": ("ds1", "ds2"),
        "instance": "dev",
        "host": "hgwdev",
        "dry_run": True,
    }


def test_restart_cli_orders_instances_and_requires_args(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import processing.deploy as deploy_mod

    seen: list[list[str]] = []
    monkeypatch.setattr(deploy_mod, "run_restart", lambda insts: seen.append(insts))

    res_empty = CliRunner().invoke(cli, ["restart"])
    assert res_empty.exit_code == 2

    res = CliRunner().invoke(cli, ["restart", "prod", "dev"])
    assert res.exit_code == 0, res.output
    assert seen == [["dev", "prod"]]


def test_e2e_deployed_cli_sets_base_url_and_propagates_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import processing.deploy as deploy_mod

    calls: list[tuple[list[str], dict[str, str]]] = []

    def fake_run(
        cmd: list[str], *, env: dict[str, str], **_kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        calls.append((cmd, env))
        return subprocess.CompletedProcess(cmd, 0)

    monkeypatch.setattr(subprocess, "run", fake_run)

    res = CliRunner().invoke(cli, ["e2e-deployed", "dev"])
    assert res.exit_code == 0, res.output
    assert len(calls) == 1
    cmd, env = calls[0]
    assert cmd[0].endswith("scripts/test.sh")
    assert cmd[1] == "e2e"
    assert env["E2E_BASE_URL"] == deploy_mod.INSTANCE_E2E_URLS["dev"]

    monkeypatch.setattr(
        subprocess,
        "run",
        lambda cmd, **_kw: subprocess.CompletedProcess(cmd, 3),
    )
    res_fail = CliRunner().invoke(cli, ["e2e-deployed", "prod"])
    assert res_fail.exit_code == 3


def test_cli_registers_all_subcommands_without_importing_run_llm_search(
    tmp_path: Path,
) -> None:
    expected_commands = {
        "load-db",
        "meta-analysis",
        "overview-matrix",
        "subset-db",
        "verify-destination",
        "load-gene-descriptions",
        "run-llm-search",
        "deploy",
        "deploy-meta-analysis",
        "deploy-overview",
        "promote-dev-to-prod",
        "promote-dev-to-int",
        "restart",
        "e2e-deployed",
        "preprocess",
        "pull-data",
        "push-data",
    }
    assert set(cli.commands.keys()) == expected_commands

    script = (
        "import sys; "
        "from click.testing import CliRunner; "
        "from processing.click.main import cli; "
        "r1 = CliRunner().invoke(cli, ['--help']); "
        "assert r1.exit_code == 0, r1.output; "
        "assert 'processing.run_llm_search' not in sys.modules; "
        "r2 = CliRunner().invoke(cli, ['run-llm-search', '--help']); "
        "assert r2.exit_code == 0, r2.output; "
        "assert 'processing.run_llm_search' not in sys.modules; "
        "assert '[default: 20]' in r2.output; "
        "assert '[default: sonnet]' in r2.output; "
        "assert '[default: 2.00]' in r2.output; "
        "assert '[default: 360]' in r2.output; "
    )
    proc = subprocess.run(
        [sys.executable, "-c", script],
        cwd=tmp_path,
        capture_output=True,
        text=True,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout


def test_run_llm_search_cli_lazy_import_and_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.run_llm_search as llm_mod

    job_yaml = tmp_path / "jobs.yaml"
    job_yaml.write_text("jobs: []\n", encoding="utf-8")

    bad_res = CliRunner().invoke(
        cli, ["run-llm-search", str(job_yaml), "--model", "invalid"]
    )
    assert bad_res.exit_code != 0
    assert "Invalid model 'invalid'" in bad_res.output

    seen: dict[str, Any] = {}

    def fake_run_pipeline(**kwargs: Any) -> int:
        seen.update(kwargs)
        return 0

    monkeypatch.setattr(llm_mod, "run_pipeline", fake_run_pipeline)
    ok_res = CliRunner().invoke(
        cli,
        [
            "run-llm-search",
            str(job_yaml),
            "--model",
            "opus",
            "--max-workers",
            "4",
            "--dry-run",
        ],
    )
    assert ok_res.exit_code == 0, ok_res.output
    assert seen == {
        "yaml_file": str(job_yaml),
        "model": "opus",
        "max_workers": 4,
        "max_budget": "2.00",
        "timeout": 360,
        "dry_run": True,
    }


def test_study_kind_and_not_perturbed_reason_validation_and_persistence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from processing import dataset_tags
    from processing.central_gene_table import CentralGeneTable
    from processing.config import TablesConfig
    from processing.loaders.data_tables import load_data_tables
    from processing.types.table_to_process_config import TableToProcessConfig

    def _base_table(table_name: str, **overrides: Any) -> dict[str, Any]:
        cfg: dict[str, Any] = {
            "table": table_name,
            "description": "test table",
            "in_path": "data.tsv",
            "separator": "\t",
            "_dataset": "ds1",
            "_deploy_to": ["dev"],
            "model_system": "postmortem",
            "anatomy": ["UBERON:0000955"],
            "experiment_type": "observational",
            "gene_mappings": [
                {
                    "column_name": "gene",
                    "link_table_name": "gene",
                    "species": "human",
                    "perturbed_or_target": "target",
                }
            ],
        }
        cfg.update(overrides)
        return cfg

    for kind in dataset_tags.STUDY_KINDS:
        parsed = TableToProcessConfig.from_json(
            _base_table("t_ok", study_kind=kind), tmp_path
        )
        assert parsed.study_kind == kind

    with pytest.raises(ValueError, match="study_kind"):
        TableToProcessConfig.from_json(
            _base_table("t_bad", study_kind="bogus_kind"), tmp_path
        )

    with pytest.raises(ValueError, match="not_perturbed_reason"):
        TableToProcessConfig.from_json(
            _base_table("t_empty_reason", not_perturbed_reason="   "), tmp_path
        )

    # Persistence into SQLite data_tables
    tsv = tmp_path / "data.tsv"
    tsv.write_text("gene\tpval\nBRCA1\t0.01\n", encoding="utf-8")

    tbl_tagged = TableToProcessConfig.from_json(
        _base_table(
            "t_tagged",
            study_kind="cell_type_reference",
            not_perturbed_reason="inferred TF edge, not perturbed",
        ),
        tmp_path,
    )
    tbl_plain = TableToProcessConfig.from_json(_base_table("t_plain"), tmp_path)

    cgt = CentralGeneTable()
    monkeypatch.setattr(
        "processing.types.gene_mapping.get_central_gene_table", lambda: cgt
    )

    conn = sqlite3.connect(":memory:")
    try:
        load_data_tables(conn, [tbl_tagged, tbl_plain], no_index=True)
        rows = {
            name: (sk, npr)
            for name, sk, npr in conn.execute(
                "SELECT table_name, study_kind, not_perturbed_reason FROM data_tables"
            ).fetchall()
        }
        assert rows == {
            "t_tagged": ("cell_type_reference", "inferred TF edge, not perturbed"),
            "t_plain": (None, None),
        }
    finally:
        conn.close()

    # Verify real dataset config.yaml files carry the expected metadata.
    repo_data = Path(__file__).resolve().parents[2] / "data"
    monkeypatch.setattr(dataset_tags, "REQUIRE_DATASET_TAGS", True)
    by_table: dict[str, TableToProcessConfig] = {}
    for ds_name in ("wamsley-postmortem-autism", "psychscreen", "fleck-organoid-grn"):
        tc = TablesConfig.from_yaml_root(repo_data, Path("datasets"), dataset=ds_name)
        for tbl in tc.tables:
            by_table[tbl.table] = tbl

    assert by_table["wamsley_2024_cluster_markers"].study_kind == "cell_type_reference"
    assert by_table["psychscreen_age_deg"].study_kind == "age_association"
    assert by_table["psychscreen_asd_deg"].study_kind is None
    assert (
        by_table["fleck_2023_organoid_grn"].not_perturbed_reason
        == "an inferred transcription-factor regulator in a gene-regulatory network "
        "from unperturbed organoids (Fleck 2023), not a perturbation"
    )
