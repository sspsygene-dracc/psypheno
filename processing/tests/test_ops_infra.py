"""Unit tests for Milestone M5.1 shared ops/ infrastructure and LinkSpec parser."""

from __future__ import annotations

import io
import json
import os
import shlex
import sqlite3
import stat
import subprocess
from pathlib import Path
from typing import Any

import click
import pytest

from processing.ops import dataset_paths, db_swap, rsync, ssh
from processing.types.link_spec import (
    LinkSpec,
    all_link_table_names,
    parse_link_specs,
    parse_link_tables_for_direction,
    target_link_for,
)

# ===================================================================
# 1. ops/ssh.py
# ===================================================================


def test_ssh_constants_present() -> None:
    assert ssh.PSYGENE == "psygene"
    assert ssh.PSYGENE_SSH_HOST == "psygene"
    assert ssh.PSYGENE_PROXY_JUMP == "hgwdev"
    assert ssh.CONDA_ENV == "sspsygene"
    assert "conda.sh" in ssh.CONDA_INIT
    assert ssh.LOCAL_TIMEOUT == 120
    assert ssh.SSH_TIMEOUT == 600
    assert ssh.BUILD_TIMEOUT == 900
    assert ssh.LOAD_DB_TIMEOUT == 1800
    assert ssh.PREPROCESS_TIMEOUT == 1800
    assert ssh.TEST_TIMEOUT == 1800


def test_ssh_command_other_host_plain_by_default() -> None:
    assert ssh.ssh_command("hgwdev") == ["ssh", "hgwdev"]
    assert ssh.ssh_command("hgwdev", tty=True) == ["ssh", "-t", "hgwdev"]


def test_ssh_command_other_host_accept_new_and_forward_agent() -> None:
    assert ssh.ssh_command("hgwdev", accept_new_host_key=True) == [
        "ssh",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "hgwdev",
    ]
    assert ssh.ssh_command("hgwdev", forward_agent=True) == [
        "ssh",
        "-A",
        "hgwdev",
    ]


def test_ssh_command_psygene_defaults_and_overrides() -> None:
    argv = ssh.ssh_command("psygene")
    assert argv == [
        "ssh",
        "-A",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-J",
        "hgwdev",
        "psygene",
    ]
    assert "-t" in ssh.ssh_command("psygene", tty=True)
    no_agent = ssh.ssh_command(
        "psygene", forward_agent=False, accept_new_host_key=True
    )
    assert "-A" not in no_agent
    assert "-J" in no_agent and "hgwdev" in no_agent
    assert no_agent[-1] == "psygene"


def test_format_env_prefix_quotes_and_validates() -> None:
    assert ssh.format_env_prefix(None) == ""
    assert ssh.format_env_prefix({}) == ""
    tricky = "/tmp/my dir/Rscript; echo pwned"
    prefix = ssh.format_env_prefix({"FOO": "bar", "RS": tricky})
    assert prefix == f"FOO=bar RS={shlex.quote(tricky)} "
    with pytest.raises(ValueError, match="Invalid environment variable"):
        ssh.format_env_prefix({"1BAD": "x"})
    with pytest.raises(ValueError, match="Invalid environment variable"):
        ssh.format_env_prefix({"A;B": "x"})


def test_conda_command_formats_path_env_and_cmd() -> None:
    cmd = ssh.conda_command(
        "/hive/my site",
        "sspsygene load-db",
        env_vars={"SSPSYGENE_RSCRIPT": "/opt/my R/Rscript"},
    )
    assert "cd '/hive/my site'" in cmd
    assert ssh.CONDA_INIT in cmd
    assert "SSPSYGENE_RSCRIPT='/opt/my R/Rscript' " in cmd
    assert f"conda run --no-capture-output -n {ssh.CONDA_ENV} sspsygene load-db" in cmd


def test_run_local_success_failure_and_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(["echo"], 0, stdout="ok", stderr=""),
    )
    res = ssh.run_local(["echo", "ok"], desc="echo test")
    assert res.stdout == "ok"

    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(["false"], 2, stdout="", stderr="bad"),
    )
    res_unchecked = ssh.run_local(["false"], desc="unchecked", check=False)
    assert res_unchecked.returncode == 2

    with pytest.raises(ssh.DeployError) as exc:
        ssh.run_local(["false"], desc="failing local")
    assert "failing local" in exc.value.format_message()
    assert "bad" in exc.value.format_message()

    def raise_timeout(*a: object, **k: object) -> None:
        raise subprocess.TimeoutExpired(cmd="sleep", timeout=5)

    monkeypatch.setattr(subprocess, "run", raise_timeout)
    with pytest.raises(ssh.DeployError, match="Timed out after 5s: slow cmd"):
        ssh.run_local(["sleep", "10"], desc="slow cmd", timeout=5)


@pytest.mark.parametrize("stream", [False, True])
def test_run_ssh_success_failure_and_timeout(
    monkeypatch: pytest.MonkeyPatch, stream: bool
) -> None:
    seen_argv: list[list[str]] = []

    def ok_run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        seen_argv.append(argv)
        return subprocess.CompletedProcess(argv, 0, stdout="hi", stderr="")

    monkeypatch.setattr(subprocess, "run", ok_run)
    res = ssh.run_ssh(
        "hgwdev",
        "ls",
        desc="list",
        stream=stream,
        accept_new_host_key=True,
    )
    assert res.returncode == 0
    assert seen_argv[0][-1] == "ls"
    assert ("-t" in seen_argv[0]) is stream
    assert "StrictHostKeyChecking=accept-new" in seen_argv[0]

    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(["ssh"], 1, stdout="", stderr="err"),
    )
    with pytest.raises(ssh.DeployError, match="Failed on psygene: boom"):
        ssh.run_ssh("psygene", "false", desc="boom", stream=stream)

    def raise_timeout(*a: object, **k: object) -> None:
        raise subprocess.TimeoutExpired(cmd="ssh", timeout=10)

    monkeypatch.setattr(subprocess, "run", raise_timeout)
    with pytest.raises(ssh.DeployError, match="Timed out after 10s on hgwdev: hang"):
        ssh.run_ssh("hgwdev", "sleep", desc="hang", timeout=10, stream=stream)


def test_heartbeat_emits_and_stops(capsys: pytest.CaptureFixture[str]) -> None:
    import time

    assert ssh._Heartbeat is ssh.Heartbeat
    with ssh.Heartbeat("long step", interval=0.02):
        time.sleep(0.06)
    out = capsys.readouterr().out
    assert "still running" in out
    assert "long step" in out


# ===================================================================
# 2. ops/rsync.py
# ===================================================================


def test_rsync_aliases_and_constants() -> None:
    assert rsync._TransferBar is rsync.TransferBar
    assert rsync._rsync_one is rsync.rsync_one
    assert rsync._rsync_supports_progress is rsync.rsync_supports_progress
    assert rsync._rsync_transport is rsync.rsync_transport
    assert rsync._transfer_bar is rsync.transfer_bar
    assert rsync._progress_total is rsync.progress_total
    assert rsync._PROGRESS_RE is rsync.PROGRESS_RE
    assert "expected_drops.yaml*" in rsync.EXCLUDES
    assert rsync.PROGRESS_MIN_FILE_BYTES == 50 * 1024 * 1024


def test_rsync_transport_direct_and_proxy() -> None:
    transport_h, host_h = rsync.rsync_transport("hgwdev")
    assert host_h == "hgwdev"
    assert "-J" not in transport_h
    assert "StrictHostKeyChecking=accept-new" in transport_h

    transport_p, host_p = rsync.rsync_transport("psygene")
    assert host_p == "psygene"
    assert "-J hgwdev" in transport_p


def test_build_rsync_cmd_group_writable_flags() -> None:
    cmd = rsync.build_rsync_cmd(
        "ssh",
        "/src/",
        "hgwdev:/dst/",
        chmod="Dg+rws,Fg+rw,Fo+r",
        ignore_existing=True,
        dry_run=True,
        files_from="/tmp/list.txt",
    )
    assert "--perms" in cmd
    assert "--chmod=Dg+rws,Fg+rw,Fo+r" in cmd
    assert "--ignore-existing" in cmd
    assert "-n" in cmd
    assert "--files-from=/tmp/list.txt" in cmd
    for pat in rsync.EXCLUDES:
        assert pat in cmd
    assert cmd[-2:] == ["/src/", "hgwdev:/dst/"]


def test_rsync_supports_progress_and_missing_binary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    rsync.rsync_supports_progress.cache_clear()
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(a[0], 0, "--progress\n", ""),
    )
    assert rsync.rsync_supports_progress() is True

    rsync.rsync_supports_progress.cache_clear()

    def no_rsync(*a: object, **k: object) -> None:
        raise FileNotFoundError("rsync not installed")

    monkeypatch.setattr(subprocess, "run", no_rsync)
    assert rsync.rsync_supports_progress() is False
    rsync.rsync_supports_progress.cache_clear()


def test_transfer_bar_context_and_accumulation() -> None:
    big = rsync.PROGRESS_MIN_FILE_BYTES
    assert rsync.progress_total({"a": 100}, ["a"]) is None
    assert rsync.progress_total({"a": 100, "b": big}, ["a", "b"]) == 100 + big

    with rsync.transfer_bar(
        {"a": 100}, ["a"], "small", supports_progress=lambda: True
    ) as bar_none:
        assert bar_none is None

    with rsync.transfer_bar(
        {"b": big}, ["b"], "no-prog", supports_progress=lambda: False
    ) as bar_unsupported:
        assert bar_unsupported is None

    with rsync.transfer_bar(
        {"b": big}, ["b"], "big", supports_progress=lambda: True
    ) as bar:
        assert bar is not None
        bar._bar.disable = True
        bar.start_file()
        bar.note_bytes(1000)
        assert bar._bar.n == 1000
        bar.start_file()
        bar.note_bytes(500)
        assert bar._bar.n == 1500
    assert bar._bar.n == big


def test_rsync_one_streams_progress_and_handles_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured_cmds: list[list[str]] = []

    class FakeProc:
        def __init__(self, lines: list[str], rc: int) -> None:
            self.stdout = io.StringIO("".join(lines))
            self._rc = rc

        def wait(self) -> int:
            return self._rc

    def fake_popen(cmd: list[str], **kwargs: object) -> FakeProc:
        captured_cmds.append(cmd)
        return FakeProc(
            [
                "subdir/\n",
                "file1.tsv\n",
                "     1024  50%  1.00MB/s    0:00:01\n",
                "file2.tsv\n",
                "     2048 100%  2.00MB/s    0:00:00 (xfer#2, to-check=0/2)\n",
                "rsync: notice\n",
            ],
            rc=0,
        )

    monkeypatch.setattr(subprocess, "Popen", fake_popen)
    bar = rsync.TransferBar(total=4096, desc="test")
    bar._bar.disable = True
    count = rsync.rsync_one(["rsync", "-a", "src", "dst"], "ds", bar=bar)
    bar.close()
    assert count == 2
    assert "--progress" in captured_cmds[0]

    monkeypatch.setattr(
        subprocess,
        "Popen",
        lambda *a, **k: FakeProc(["rsync error: unexplained\n"], rc=23),
    )
    with pytest.raises(click.ClickException, match="rsync failed for 'ds'"):
        rsync.rsync_one(["rsync", "-a", "src", "dst"], "ds")


# ===================================================================
# 3. ops/db_swap.py
# ===================================================================


def test_staging_path_and_cleanup_remove_stale_sidecars(tmp_path: Path) -> None:
    db = tmp_path / "test.db"
    stale = tmp_path / f"test.db.new.{os.getpid()}"
    stale_wal = tmp_path / f"test.db.new.{os.getpid()}-wal"
    stale_shm = tmp_path / f"test.db.new.{os.getpid()}-shm"
    other_live = tmp_path / "test.db.new.999999"
    for p in (stale, stale_wal, stale_shm, other_live):
        p.write_text("stale")

    got = db_swap.staging_path(db)
    assert got == stale
    assert not stale.exists()
    assert not stale_wal.exists()
    assert not stale_shm.exists()
    # staging_path NEVER unlinks another process's PID-unique staging file
    assert other_live.exists()

    # cleanup_staging is idempotent when files do not exist
    db_swap.cleanup_staging(got)


def test_checkpoint_and_swap_wal_chmod_0664_and_sidecar_cleanup(
    tmp_path: Path,
) -> None:
    db = tmp_path / "prod.db"
    db.write_text("old-db")
    old_wal = tmp_path / "prod.db-wal"
    old_shm = tmp_path / "prod.db-shm"
    old_wal.write_text("old-wal")
    old_shm.write_text("old-shm")

    staging = db_swap.staging_path(db)

    old_umask = os.umask(0o022)
    try:
        conn = sqlite3.connect(staging)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE t (x INTEGER)")
        conn.execute("INSERT INTO t VALUES (42)")
        conn.commit()
        conn.close()

        with db_swap.build_context(db):
            db_swap.checkpoint_and_swap(staging, db)
    finally:
        os.umask(old_umask)

    assert db.exists()
    assert stat.S_IMODE(db.stat().st_mode) == 0o664
    assert not staging.exists()
    assert not Path(f"{staging}-wal").exists()
    assert not Path(f"{staging}-shm").exists()
    assert not old_wal.exists()
    assert not old_shm.exists()

    check = sqlite3.connect(db)
    try:
        mode = check.execute("PRAGMA journal_mode").fetchone()[0]
        rows = check.execute("SELECT x FROM t").fetchall()
    finally:
        check.close()
    assert mode == "delete"
    assert rows == [(42,)]


# ===================================================================
# 4. ops/dataset_paths.py
# ===================================================================


def test_local_datasets_dir_requires_env_and_reads_config_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("SSPSYGENE_DATA_DIR", raising=False)
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    with pytest.raises(click.ClickException, match="SSPSYGENE_DATA_DIR"):
        dataset_paths.local_datasets_dir()

    data_dir = tmp_path / "data"
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(data_dir))
    assert dataset_paths.local_datasets_dir() == data_dir / "datasets"

    cfg_json = tmp_path / "config.json"
    cfg_json.write_text(json.dumps({"table_config_root": "custom_ds"}))
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(cfg_json))
    assert dataset_paths.local_datasets_dir() == data_dir / "custom_ds"

    cfg_json.write_text("{not valid json")
    assert dataset_paths.local_datasets_dir() == data_dir / "datasets"


def test_read_dataset_yaml_deploy_to_and_in_paths(tmp_path: Path) -> None:
    ds = tmp_path / "ds1"
    ds.mkdir()
    assert dataset_paths.read_dataset_yaml(ds) is None
    assert dataset_paths.config_deploy_to(ds) is None
    assert dataset_paths.config_in_paths(ds) == []

    (ds / "config.yaml").write_text(
        "deployTo:\n  - dev\n  - prod\n"
        "tables:\n"
        "  - table: t1\n    in_path: clean/t1.tsv\n"
        "  - table: t2\n"
    )
    parsed = dataset_paths.read_dataset_yaml(ds)
    assert isinstance(parsed, dict)
    assert dataset_paths.config_deploy_to(ds) == ["dev", "prod"]
    assert dataset_paths.config_in_paths(ds) == ["clean/t1.tsv"]

    (ds / "config.yaml").write_text("- not a mapping\n")
    assert dataset_paths.read_dataset_yaml(ds) is None
    assert dataset_paths.config_deploy_to(ds) is None
    assert dataset_paths.config_in_paths(ds) == []

    (ds / "config.yaml").write_text(":::bad yaml:::\n  [\n")
    assert dataset_paths.read_dataset_yaml(ds) is None

    (ds / "config.yaml").write_text("deployTo: dev\ntables: []\n")
    assert dataset_paths.config_deploy_to(ds) is None


# ===================================================================
# 5. types/link_spec.py
# ===================================================================


def test_parse_link_specs_basics_and_malformed_skipping() -> None:
    assert parse_link_specs(None) == []
    assert parse_link_specs("") == []
    assert parse_link_specs(" , ") == []

    raw = " gene : tbl__target : target , bad_entry , pert:tbl__pert:perturbed , "
    assert parse_link_specs(raw) == [
        LinkSpec(column="gene", link_table="tbl__target", direction="target"),
        LinkSpec(column="pert", link_table="tbl__pert", direction="perturbed"),
    ]


def test_parse_link_tables_for_direction_and_validation() -> None:
    raw = " gene:tbl__target:target , pert:tbl__pert:perturbed "
    assert parse_link_tables_for_direction(raw, "target") == ["tbl__target"]
    assert parse_link_tables_for_direction(raw, "perturbed") == ["tbl__pert"]
    assert parse_link_tables_for_direction(None, "target") == []
    assert parse_link_tables_for_direction("", "perturbed") == []
    assert parse_link_tables_for_direction("gene:tbl", "target") == []

    with pytest.raises(ValueError, match="direction"):
        parse_link_tables_for_direction("gene:tbl:target", "global")
    with pytest.raises(ValueError, match="direction"):
        parse_link_tables_for_direction("", "invalid")
    with pytest.raises(ValueError, match="Invalid SQL identifier"):
        parse_link_tables_for_direction("gene:bad;tbl:target", "target")


def test_all_link_table_names_and_target_link_for() -> None:
    raw = "g1:lt_one:target,g2:lt_two:perturbed,g3:lt_three:target"
    assert all_link_table_names(raw) == ["lt_one", "lt_two", "lt_three"]
    assert all_link_table_names(None) == []
    assert target_link_for(raw) == "lt_one"
    assert target_link_for("g2:lt_two:perturbed") is None
    assert target_link_for(None) is None
    with pytest.raises(ValueError, match="Invalid SQL identifier"):
        all_link_table_names("g:bad-name:target")


def test_ops_modules_do_not_import_my_logger(monkeypatch: pytest.MonkeyPatch) -> None:
    """Confirm none of the new modules import the deprecated my_logger."""
    import sys

    for mod_name in (
        "processing.ops.ssh",
        "processing.ops.rsync",
        "processing.ops.db_swap",
        "processing.ops.dataset_paths",
        "processing.types.link_spec",
    ):
        mod: Any = sys.modules[mod_name]
        assert mod is not None
        src = Path(mod.__file__).read_text(encoding="utf-8")
        assert "my_logger" not in src
