"""Tests for `sspsygene push-data` (issue #203).

Network-free: exercises the gitignored-file selection, config.yaml in_path
parsing, and the argument-validation error paths that fire *before* any SSH /
rsync touches the network. The actual transfer (rsync over ssh to /hive) isn't
unit-tested — it needs a live server — but the file-list and validation logic
that decides *what* gets pushed is the part most likely to regress.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from click.testing import CliRunner

from processing.click.main import cli
from processing.push_data import (
    _config_in_paths,
    _gitignored_files,
    run_push_data,
)


def _git(args: list[str], cwd: Path) -> None:
    subprocess.run(["git", *args], cwd=str(cwd), check=True, capture_output=True)


@pytest.fixture
def repo_with_dataset(tmp_path: Path) -> Path:
    """A throwaway git repo with one dataset dir: tracked config + ignored data.

    Mirrors the real layout — config.yaml / preprocess.py are tracked, the raw
    + cleaned data files are gitignored — so _gitignored_files sees exactly the
    payloads push-data should push.
    """
    repo = tmp_path / "repo"
    ds = repo / "data" / "datasets" / "foo"
    ds.mkdir(parents=True)
    (repo / ".gitignore").write_text("*.csv\n*.tsv\n")
    (ds / "config.yaml").write_text(
        # deployTo is mandatory since #225, and push-data refuses an instance
        # it doesn't name — so the fixture declares dev and int but not prod.
        "deployTo:\n  - dev\n  - int\n"
        "tables:\n  - table: foo_t\n    in_path: foo_cleaned.tsv\n"
    )
    (ds / "preprocess.py").write_text("# noop\n")
    (ds / "foo_raw.csv").write_text("a,b\n1,2\n")
    (ds / "foo_cleaned.tsv").write_text("a\tb\n1\t2\n")

    _git(["init", "-q"], repo)
    _git(["config", "user.email", "t@t"], repo)
    _git(["config", "user.name", "t"], repo)
    _git(["add", "-A"], repo)
    _git(["commit", "-qm", "init"], repo)
    return repo


def test_gitignored_files_excludes_tracked(repo_with_dataset: Path) -> None:
    ds = repo_with_dataset / "data" / "datasets" / "foo"
    files = set(_gitignored_files(ds))
    # Only the gitignored data payloads — never the tracked config/preprocess.
    assert files == {"foo_raw.csv", "foo_cleaned.tsv"}
    assert "config.yaml" not in files
    assert "preprocess.py" not in files


def test_gitignored_files_empty_when_all_tracked(tmp_path: Path) -> None:
    repo = tmp_path / "r"
    ds = repo / "data" / "datasets" / "bar"
    ds.mkdir(parents=True)
    (ds / "config.yaml").write_text("tables: []\n")
    _git(["init", "-q"], repo)
    _git(["config", "user.email", "t@t"], repo)
    _git(["config", "user.name", "t"], repo)
    _git(["add", "-A"], repo)
    _git(["commit", "-qm", "init"], repo)
    assert _gitignored_files(ds) == []


def test_config_in_paths_parses_in_path(repo_with_dataset: Path) -> None:
    ds = repo_with_dataset / "data" / "datasets" / "foo"
    assert _config_in_paths(ds) == ["foo_cleaned.tsv"]


def test_config_in_paths_no_config(tmp_path: Path) -> None:
    assert _config_in_paths(tmp_path) == []


def test_push_data_requires_a_name() -> None:
    with pytest.raises(Exception) as exc:
        run_push_data(datasets=(), instance="dev", host="hgwdev", dry_run=True)
    assert "at least one dataset" in str(exc.value)


def test_push_data_rejects_bad_instance(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(
        "SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data")
    )
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    with pytest.raises(Exception) as exc:
        run_push_data(
            datasets=("foo",), instance="staging", host="hgwdev", dry_run=True
        )
    assert "--instance" in str(exc.value)


def test_push_data_unknown_dataset_errors(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data"))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    with pytest.raises(Exception) as exc:
        run_push_data(
            datasets=("does-not-exist",),
            instance="dev",
            host="hgwdev",
            dry_run=True,
        )
    assert "does-not-exist" in str(exc.value)


def test_push_refuses_an_instance_not_in_deploy_to(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Shipping a dataset's *inputs* to an instance it isn't cleared for is a
    disclosure even if that instance's load-db would never read them (#225)."""
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data"))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    with pytest.raises(Exception) as exc:
        run_push_data(
            datasets=("foo",), instance="prod", host="hgwdev", dry_run=True
        )
    message = str(exc.value)
    assert "does not include 'prod'" in message
    # The message tells the operator exactly how to fix it.
    assert "data/datasets/foo/config.yaml" in message


def test_push_allows_a_declared_instance(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The fixture declares int, so an int push gets past the guard (dry-run,
    with rsync and remote file listing mocked so nothing touches the network)."""
    import processing.push_data as push_data_mod

    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data"))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    rsync_calls: list[tuple[list[str], str]] = []

    def fake_rsync_one(cmd: list[str], name: str, *, bar=None) -> int:
        rsync_calls.append((cmd, name))
        return 1

    monkeypatch.setattr(push_data_mod, "_rsync_one", fake_rsync_one)
    monkeypatch.setattr(push_data_mod, "_remote_files", lambda host, remote_dir: set())

    run_push_data(datasets=("foo",), instance="int", host="hgwdev", dry_run=True)

    assert len(rsync_calls) == 1
    cmd, name = rsync_calls[0]
    assert name == "foo"
    assert "-n" in cmd


def test_push_warns_missing_in_path_offline(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Missing local in_path checks _remote_files offline without hitting SSH."""
    import processing.push_data as push_data_mod

    ds = repo_with_dataset / "data" / "datasets" / "foo"
    ds.joinpath("foo_cleaned.tsv").unlink()
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data"))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    monkeypatch.setattr(push_data_mod, "_rsync_one", lambda cmd, name, *, bar=None: 0)
    monkeypatch.setattr(push_data_mod, "_remote_files", lambda host, remote_dir: set())

    run_push_data(datasets=("foo",), instance="int", host="hgwdev", dry_run=True)

    captured = capsys.readouterr()
    assert "foo_cleaned.tsv" in captured.out or "foo_cleaned.tsv" in captured.err


def test_push_refuses_a_dataset_with_no_deploy_to(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ds = repo_with_dataset / "data" / "datasets" / "foo"
    ds.joinpath("config.yaml").write_text(
        "tables:\n  - table: foo_t\n    in_path: foo_cleaned.tsv\n"
    )
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data"))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    with pytest.raises(Exception) as exc:
        run_push_data(
            datasets=("foo",), instance="dev", host="hgwdev", dry_run=True
        )
    assert "no readable `deployTo`" in str(exc.value)


def test_cli_push_data_requires_arg() -> None:
    """The Click command itself rejects a missing dataset name."""
    result = CliRunner().invoke(cli, ["push-data"])
    assert result.exit_code != 0
    assert "Missing argument" in result.output or "DATASETS" in result.output


def test_push_non_dry_run_gates_chmod_preserves_subdirs_and_repairs_perms(
    repo_with_dataset: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Non-dry-run push: ownership-gates dir chmod, preserves nested subdirs,
    uses Dg+rws,Fg+rw,Fo+r, and runs the -user $(id -un) repair sweep."""
    import processing.push_data as push_data_mod

    ds = repo_with_dataset / "data" / "datasets" / "foo"
    nested = ds / "behavior"
    nested.mkdir()
    (nested / "nested_pvals.csv").write_text("gene,p\nA,0.01\n")

    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(repo_with_dataset / "data"))
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)

    real_subprocess_run = subprocess.run
    ssh_calls: list[list[str]] = []
    rsync_calls: list[tuple[list[str], list[str]]] = []

    def fake_subprocess_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        if cmd and cmd[0] == "git":
            return real_subprocess_run(cmd, **kwargs)  # type: ignore[call-overload]
        ssh_calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    def fake_rsync_one(cmd: list[str], name: str, *, bar=None) -> int:
        files_from_arg = next(a for a in cmd if a.startswith("--files-from="))
        files_from_path = Path(files_from_arg.split("=", 1)[1])
        listed = files_from_path.read_text().splitlines()
        rsync_calls.append((cmd, listed))
        return len(listed)

    monkeypatch.setattr(push_data_mod.subprocess, "run", fake_subprocess_run)
    monkeypatch.setattr(push_data_mod, "_rsync_one", fake_rsync_one)
    monkeypatch.setattr(push_data_mod, "_remote_files", lambda host, remote_dir: set())

    run_push_data(datasets=("foo",), instance="int", host="hgwdev", dry_run=False)

    # 1. _ensure_remote_dir uses [ -O ... ] ownership gate (never fails on foreign-owned dir).
    ensure_cmd = ssh_calls[0][-1]
    assert "mkdir -p" in ensure_cmd
    assert "[ -O " in ensure_cmd
    assert "chmod 2775" in ensure_cmd

    # 2. rsync preserves nested subdirs (no --no-relative) and uses Dg+rws,Fg+rw,Fo+r.
    assert len(rsync_calls) == 1
    rsync_cmd, listed_files = rsync_calls[0]
    assert "--chmod=Dg+rws,Fg+rw,Fo+r" in rsync_cmd
    assert "--no-relative" not in rsync_cmd
    assert "behavior/nested_pvals.csv" in listed_files

    # 3. Post-transfer repair sweep scopes to -user "$(id -un)".
    repair_cmd = ssh_calls[-1][-1]
    assert '-user "$(id -un)"' in repair_cmd
    assert "! -perm -2775" in repair_cmd
    assert "! -perm -0664" in repair_cmd
    assert "chmod g+rws,o+rx" in repair_cmd
    assert "chmod g+rw,o+r" in repair_cmd
