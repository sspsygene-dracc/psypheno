"""Unit tests for processing.preprocess_local.run_local_preprocess."""

from __future__ import annotations

import subprocess
from pathlib import Path

import click
import pytest

from processing import preprocess_local


def _make_dataset(
    datasets_dir: Path,
    name: str,
    *,
    in_path: str | None = "cleaned.tsv",
    create_in_path: bool = False,
    with_script: bool = True,
) -> Path:
    ds_dir = datasets_dir / name
    ds_dir.mkdir(parents=True, exist_ok=True)
    if with_script:
        (ds_dir / "preprocess.py").write_text("print('ok')\n", encoding="utf-8")
    if in_path is not None:
        (ds_dir / "config.yaml").write_text(
            f"deployTo: [dev]\ntables:\n  - table: {name}_tbl\n    in_path: {in_path}\n",
            encoding="utf-8",
        )
        if create_in_path:
            (ds_dir / in_path).write_text("gene\nTP53\n", encoding="utf-8")
    return ds_dir


def test_default_selects_only_datasets_missing_in_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    _make_dataset(datasets_dir, "ds_present", create_in_path=True)
    _make_dataset(datasets_dir, "ds_missing", create_in_path=False)
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    ran: list[str] = []

    def fake_run(
        cmd: list[str], *, cwd: Path, **_kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        ran.append(cwd.name)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(preprocess_local.subprocess, "run", fake_run)

    preprocess_local.run_local_preprocess(
        dataset=None, run_all=False, dry_run=False, max_workers=2
    )

    assert ran == ["ds_missing"]
    out = capsys.readouterr().out
    assert "OK   ds_missing" in out
    assert "1 dataset(s) preprocessed successfully" in out


def test_run_all_runs_every_dataset_with_preprocess_py(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    _make_dataset(datasets_dir, "ds_present", create_in_path=True)
    _make_dataset(datasets_dir, "ds_missing", create_in_path=False)
    _make_dataset(datasets_dir, "ds_noscript", create_in_path=False, with_script=False)
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    ran: list[str] = []
    monkeypatch.setattr(
        preprocess_local.subprocess,
        "run",
        lambda cmd, *, cwd, **_k: ran.append(cwd.name)
        or subprocess.CompletedProcess(cmd, 0, stdout="", stderr=""),
    )

    preprocess_local.run_local_preprocess(
        dataset=None, run_all=True, dry_run=False, max_workers=4
    )

    assert sorted(ran) == ["ds_missing", "ds_present"]


def test_dataset_filter_and_validation_errors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    _make_dataset(datasets_dir, "ds_a", create_in_path=True)
    _make_dataset(datasets_dir, "ds_b", create_in_path=False)
    _make_dataset(datasets_dir, "ds_noscript", with_script=False)
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    ran: list[str] = []
    monkeypatch.setattr(
        preprocess_local.subprocess,
        "run",
        lambda cmd, *, cwd, **_k: ran.append(cwd.name)
        or subprocess.CompletedProcess(cmd, 0, stdout="", stderr=""),
    )

    preprocess_local.run_local_preprocess(
        dataset="ds_a", run_all=False, dry_run=False, max_workers=1
    )
    assert ran == ["ds_a"]

    with pytest.raises(click.ClickException, match="No local dataset directory"):
        preprocess_local.run_local_preprocess(
            dataset="unknown_ds", run_all=False, dry_run=False, max_workers=1
        )

    with pytest.raises(click.ClickException, match="has no preprocess.py"):
        preprocess_local.run_local_preprocess(
            dataset="ds_noscript", run_all=False, dry_run=False, max_workers=1
        )


def test_dry_run_skips_execution(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    _make_dataset(datasets_dir, "ds_missing", create_in_path=False)
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    monkeypatch.setattr(
        preprocess_local.subprocess,
        "run",
        lambda *_a, **_k: pytest.fail("subprocess.run must not be called on dry_run"),
    )

    preprocess_local.run_local_preprocess(
        dataset=None, run_all=False, dry_run=True, max_workers=2
    )

    out = capsys.readouterr().out
    assert "[DRY RUN]" in out
    assert "ds_missing" in out
    assert "missing: cleaned.tsv" in out
    assert "Dry run — nothing executed." in out


def test_failure_reporting_includes_missing_input_pull_hint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    _make_dataset(datasets_dir, "ds_raw_missing", create_in_path=False)
    _make_dataset(datasets_dir, "ds_other_err", create_in_path=False)
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    def fake_run(
        cmd: list[str], *, cwd: Path, **_kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        if cwd.name == "ds_raw_missing":
            return subprocess.CompletedProcess(
                cmd,
                1,
                stdout="",
                stderr="FileNotFoundError: [Errno 2] No such file or directory: '/tmp/supp_table.xlsx'\n",
            )
        return subprocess.CompletedProcess(
            cmd, 1, stdout="", stderr="ValueError: bad column\n"
        )

    monkeypatch.setattr(preprocess_local.subprocess, "run", fake_run)

    with pytest.raises(click.ClickException) as exc:
        preprocess_local.run_local_preprocess(
            dataset=None, run_all=False, dry_run=False, max_workers=2
        )

    msg = str(exc.value)
    assert "2 of 2 preprocess run(s) failed" in msg
    assert "sspsygene pull-data --dataset ds_raw_missing" in msg
    assert "supp_table.xlsx" in msg
    assert "No automatic diagnosis for: ds_other_err" in msg


def test_nothing_to_do_when_all_in_paths_present(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    _make_dataset(datasets_dir, "ds_ok", create_in_path=True)
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    preprocess_local.run_local_preprocess(
        dataset=None, run_all=False, dry_run=False, max_workers=1
    )
    out = capsys.readouterr().out
    assert "Nothing to do" in out
