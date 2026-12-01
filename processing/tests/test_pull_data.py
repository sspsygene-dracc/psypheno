"""Unit tests for processing.pull_data.run_pull_data (network-free)."""

from __future__ import annotations

import json
from pathlib import Path

import click
import pytest

import processing.pull_data as pull_data


def _setup_local_env(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    datasets: tuple[str, ...] = ("ds_a", "ds_b"),
    gene_map_files: dict[str, object] | None = None,
) -> Path:
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    for name in datasets:
        (datasets_dir / name).mkdir(parents=True)
    cfg = tmp_path / "config.json"
    cfg.write_text(
        json.dumps(
            {
                "table_config_root": "datasets",
                "gene_map_files": gene_map_files
                if gene_map_files is not None
                else {"hgnc": "homology/hgnc_complete_set.txt"},
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(cfg))
    return data_dir


def test_run_pull_data_full_with_shared_inputs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data_dir = _setup_local_env(
        tmp_path,
        monkeypatch,
        datasets=("ds_a", "ds_b"),
        gene_map_files={
            "hgnc": "homology/hgnc_complete_set.txt",
            "mgi": "homology/MGI_EntrezGene.rpt",
        },
    )
    # Mark mgi as already present locally so it is skipped when overwrite=False.
    mgi_local = data_dir / "homology" / "MGI_EntrezGene.rpt"
    mgi_local.parent.mkdir(parents=True, exist_ok=True)
    mgi_local.write_text("existing\n", encoding="utf-8")

    dev_root = pull_data.INSTANCE_PATHS["dev"]
    rsync_calls: list[tuple[list[str], str]] = []

    monkeypatch.setattr(pull_data, "_rsync_supports_progress", lambda: False)
    monkeypatch.setattr(
        pull_data,
        "_list_remote_files",
        lambda _host, paths: set(paths),
    )
    monkeypatch.setattr(
        pull_data,
        "_remote_sizes_of",
        lambda _host, paths: {p: 1024 for p in paths},
    )
    monkeypatch.setattr(
        pull_data,
        "_list_remote_dirs",
        lambda _host, _remote_datasets: {"ds_a", "ds_b"},
    )
    monkeypatch.setattr(
        pull_data,
        "_remote_file_sizes",
        lambda _host, _remote_dir: {"ds_a/data.tsv": 100, "ds_b/data.tsv": 200},
    )

    def fake_rsync_one(cmd: list[str], name: str, *, bar: object = None) -> int:
        rsync_calls.append((cmd, name))
        return 1

    monkeypatch.setattr(pull_data, "_rsync_one", fake_rsync_one)

    pull_data.run_pull_data(
        dataset=None,
        instance="dev",
        host="hgwdev",
        overwrite=False,
        dry_run=False,
        shared=True,
    )

    names = [name for _cmd, name in rsync_calls]
    assert names == ["homology/hgnc_complete_set.txt", "ds_a", "ds_b"]
    for cmd, _name in rsync_calls:
        assert "--ignore-existing" in cmd
        assert "-n" not in cmd
    assert f"hgwdev:{dev_root}/data/homology/hgnc_complete_set.txt" in rsync_calls[0][0]
    out = capsys.readouterr().out
    assert "2 dataset file(s) across 2 dataset(s)" in out
    assert "plus 1 shared-input file(s) across 1 input(s)" in out


def test_run_pull_data_no_shared(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _setup_local_env(tmp_path, monkeypatch, datasets=("ds_a",))
    shared_called = False

    def fail_shared(*_a: object, **_k: object) -> set[str]:
        nonlocal shared_called
        shared_called = True
        return set()

    monkeypatch.setattr(pull_data, "_rsync_supports_progress", lambda: False)
    monkeypatch.setattr(pull_data, "_list_remote_files", fail_shared)
    monkeypatch.setattr(
        pull_data, "_list_remote_dirs", lambda _h, _d: {"ds_a"}
    )
    monkeypatch.setattr(pull_data, "_remote_file_sizes", lambda _h, _d: {})

    rsync_names: list[str] = []
    monkeypatch.setattr(
        pull_data,
        "_rsync_one",
        lambda _cmd, name, *, bar=None: rsync_names.append(name) or 1,
    )

    pull_data.run_pull_data(
        dataset=None,
        instance="dev",
        host="hgwdev",
        overwrite=False,
        dry_run=False,
        shared=False,
    )

    assert not shared_called
    assert rsync_names == ["ds_a"]
    out = capsys.readouterr().out
    assert "shared-input" not in out


def test_run_pull_data_dataset_filter_and_missing_remote(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    _setup_local_env(tmp_path, monkeypatch, datasets=("ds_a", "ds_b"))
    monkeypatch.setattr(pull_data, "_rsync_supports_progress", lambda: False)
    monkeypatch.setattr(
        pull_data, "_list_remote_dirs", lambda _h, _d: {"ds_a"}
    )
    monkeypatch.setattr(pull_data, "_remote_file_sizes", lambda _h, _d: {})

    rsync_names: list[str] = []
    monkeypatch.setattr(
        pull_data,
        "_rsync_one",
        lambda _cmd, name, *, bar=None: rsync_names.append(name) or 2,
    )

    # Filter to ds_a only
    pull_data.run_pull_data(
        dataset="ds_a",
        instance="dev",
        host="hgwdev",
        overwrite=False,
        dry_run=False,
        shared=False,
    )
    assert rsync_names == ["ds_a"]

    # Missing remote dataset is skipped gracefully
    rsync_names.clear()
    pull_data.run_pull_data(
        dataset="ds_b",
        instance="dev",
        host="hgwdev",
        overwrite=False,
        dry_run=False,
        shared=False,
    )
    assert rsync_names == []
    out = capsys.readouterr().out
    assert "not on dev, skipping" in out
    assert "1 dataset(s) not on dev" in out


def test_run_pull_data_overwrite_and_dry_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    data_dir = _setup_local_env(tmp_path, monkeypatch, datasets=("ds_a",))
    hgnc_local = data_dir / "homology" / "hgnc_complete_set.txt"
    hgnc_local.parent.mkdir(parents=True, exist_ok=True)
    hgnc_local.write_text("existing\n", encoding="utf-8")

    monkeypatch.setattr(pull_data, "_rsync_supports_progress", lambda: False)
    monkeypatch.setattr(
        pull_data, "_list_remote_files", lambda _h, paths: set(paths)
    )
    monkeypatch.setattr(
        pull_data, "_list_remote_dirs", lambda _h, _d: {"ds_a"}
    )
    monkeypatch.setattr(
        pull_data,
        "_remote_sizes_of",
        lambda *_a: pytest.fail("_remote_sizes_of must not run on dry_run"),
    )
    monkeypatch.setattr(
        pull_data,
        "_remote_file_sizes",
        lambda *_a: pytest.fail("_remote_file_sizes must not run on dry_run"),
    )

    cmds: list[list[str]] = []
    monkeypatch.setattr(
        pull_data,
        "_rsync_one",
        lambda cmd, _name, *, bar=None: cmds.append(cmd) or 1,
    )

    pull_data.run_pull_data(
        dataset=None,
        instance="int",
        host="hgwdev",
        overwrite=True,
        dry_run=True,
        shared=True,
    )

    assert len(cmds) == 2
    for cmd in cmds:
        assert "-n" in cmd
        assert "--ignore-existing" not in cmd
    out = capsys.readouterr().out
    assert "[DRY RUN]" in out
    assert "would sync" in out
    assert "dry run — nothing written" in out


def test_run_pull_data_errors_on_invalid_instance_and_missing_local_dataset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup_local_env(tmp_path, monkeypatch, datasets=("ds_a",))

    with pytest.raises(click.ClickException, match="--instance must be one of"):
        pull_data.run_pull_data(
            dataset=None,
            instance="staging",
            host="hgwdev",
            overwrite=False,
            dry_run=False,
            shared=False,
        )

    with pytest.raises(click.ClickException, match="No local dataset directory"):
        pull_data.run_pull_data(
            dataset="does_not_exist",
            instance="dev",
            host="hgwdev",
            overwrite=False,
            dry_run=False,
            shared=False,
        )
