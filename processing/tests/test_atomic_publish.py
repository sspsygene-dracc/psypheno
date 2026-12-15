"""Tests for atomic DB publishing, file locking, unique staging, and static guard."""

from __future__ import annotations

import ast
import json
import os
import sqlite3
import stat
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from processing.atomic_publish import (
    BuildLockError,
    acquire_db_lock,
    atomic_publish,
    cleanup_orphaned_stagings,
    lock_path_for,
    staging_path_for,
)

# ---------------------------------------------------------------------------
# 1. Real multi-process concurrency test
# ---------------------------------------------------------------------------


def test_multiprocess_concurrency_second_fails_fast_and_first_publishes_0664(
    tmp_path: Path,
) -> None:
    """Two real processes racing to publish the same DB:
    - Process 1 holds `<target>.lock`, writes a valid SQLite DB, and publishes it
      with mode `0o664` even under `umask(0o022)`.
    - Process 2 fails fast with an informative `BuildLockError` naming the
      running owner's user, pid, and start timestamp, and leaves no staging file.
    """
    target = tmp_path / "sspsygene.db"
    locked_marker = tmp_path / "p1.locked"
    release_marker = tmp_path / "p1.release"

    p1_script = f"""
import os, sqlite3, time
from pathlib import Path
from processing.atomic_publish import atomic_publish

os.umask(0o022)
target = Path({str(target)!r})
with atomic_publish(target) as pub:
    conn = sqlite3.connect(pub.staging)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE items (k TEXT, v INTEGER)")
    conn.execute("INSERT INTO items VALUES ('winner', 1)")
    conn.commit()
    conn.close()
    Path({str(locked_marker)!r}).write_text(str(os.getpid()), encoding="utf-8")
    deadline = time.monotonic() + 15.0
    while not Path({str(release_marker)!r}).exists():
        if time.monotonic() > deadline:
            raise TimeoutError("release marker never appeared")
        time.sleep(0.02)
"""

    p2_script = f"""
import sys
from pathlib import Path
from processing.atomic_publish import BuildLockError, atomic_publish

target = Path({str(target)!r})
try:
    with atomic_publish(target) as pub:
        pub.staging.write_bytes(b"should-never-run")
except BuildLockError as exc:
    print(str(exc))
    sys.exit(42)
sys.exit(0)
"""

    env = {
        **os.environ,
        "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
    }
    p1 = subprocess.Popen(
        [sys.executable, "-c", p1_script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    try:
        deadline = time.monotonic() + 10.0
        while not locked_marker.exists():
            assert p1.poll() is None, (
                f"p1 exited early: {p1.stderr.read() if p1.stderr else ''}"
            )
            if time.monotonic() > deadline:
                raise AssertionError("Timed out waiting for p1 to acquire lock")
            time.sleep(0.02)

        p1_pid = int(locked_marker.read_text(encoding="utf-8").strip())

        # Launch p2 while p1 holds the lock.
        p2 = subprocess.run(
            [sys.executable, "-c", p2_script],
            capture_output=True,
            text=True,
            timeout=10,
            env=env,
        )
        assert p2.returncode == 42, f"Expected lock contention exit 42, got {p2.returncode}: {p2.stdout} {p2.stderr}"
        assert f"Another build of {target} is already running" in p2.stdout
        assert f"pid={p1_pid}" in p2.stdout
        assert "started by " in p2.stdout
        assert " at " in p2.stdout

        # p1's staging file is still intact and p2 left no staging behind.
        assert (tmp_path / f"sspsygene.db.new.{p1_pid}").exists()
        assert not target.exists()

        # Let p1 finish and publish.
        release_marker.write_text("go", encoding="utf-8")
        out1, err1 = p1.communicate(timeout=10)
        assert p1.returncode == 0, f"p1 failed: {out1} {err1}"
    finally:
        if p1.poll() is None:
            p1.kill()
            p1.wait()

    assert target.exists()
    assert stat.S_IMODE(target.stat().st_mode) == 0o664
    lock_file = lock_path_for(target)
    assert lock_file.exists()
    assert stat.S_IMODE(lock_file.stat().st_mode) == 0o664
    assert not list(tmp_path.glob("sspsygene.db.new.*"))

    conn = sqlite3.connect(target)
    try:
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
        assert conn.execute("SELECT k, v FROM items").fetchall() == [("winner", 1)]
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# 2. Orphaned staging cleanup + exception cleanup + multi-user safety
# ---------------------------------------------------------------------------


def test_orphaned_staging_cleanup_and_scoping(tmp_path: Path) -> None:
    target = tmp_path / "sspsygene.db"
    orphan = tmp_path / "sspsygene.db.new.99991"
    orphan_wal = tmp_path / "sspsygene.db.new.99991-wal"
    orphan_shm = tmp_path / "sspsygene.db.new.99991-shm"
    unrelated_other = tmp_path / "sspsygene-meta.db.new.99992"
    unrelated_promote_new = tmp_path / "sspsygene.db.new"
    for p in (orphan, orphan_wal, orphan_shm, unrelated_other, unrelated_promote_new):
        p.write_text("leftover", encoding="utf-8")

    with atomic_publish(target) as pub:
        assert pub.staging == staging_path_for(target)
        # Orphaned PID stagings for this target were cleaned up on lock acquire.
        assert not orphan.exists()
        assert not orphan_wal.exists()
        assert not orphan_shm.exists()
        # Other DBs' stagings and non-PID `.new` are untouched.
        assert unrelated_other.exists()
        assert unrelated_promote_new.exists()

        conn = sqlite3.connect(pub.staging)
        conn.execute("CREATE TABLE t (x INTEGER)")
        conn.execute("INSERT INTO t VALUES (7)")
        conn.commit()
        conn.close()

    assert target.exists()
    assert not pub.staging.exists()


def test_exception_cleans_up_staging_and_preserves_existing_target(
    tmp_path: Path,
) -> None:
    target = tmp_path / "sspsygene.db"
    conn = sqlite3.connect(target)
    conn.execute("CREATE TABLE keep (v TEXT)")
    conn.execute("INSERT INTO keep VALUES ('original')")
    conn.commit()
    conn.close()
    orig_ino = target.stat().st_ino

    staging_seen: Path | None = None
    with pytest.raises(RuntimeError, match="build exploded"):
        with atomic_publish(target) as pub:
            staging_seen = pub.staging
            c = sqlite3.connect(pub.staging)
            c.execute("PRAGMA journal_mode=WAL")
            c.execute("CREATE TABLE partial (x INTEGER)")
            c.execute("INSERT INTO partial VALUES (1)")
            c.commit()
            c.close()
            # Ensure WAL sidecar exists to verify cleanup removes it too.
            pub.staging.with_name(pub.staging.name + "-wal").write_bytes(b"wal")
            pub.staging.with_name(pub.staging.name + "-shm").write_bytes(b"shm")
            raise RuntimeError("build exploded")

    assert staging_seen is not None
    assert not staging_seen.exists()
    assert not staging_seen.with_name(staging_seen.name + "-wal").exists()
    assert not staging_seen.with_name(staging_seen.name + "-shm").exists()
    assert target.stat().st_ino == orig_ino
    c2 = sqlite3.connect(target)
    try:
        assert c2.execute("SELECT v FROM keep").fetchall() == [("original",)]
    finally:
        c2.close()


def test_lock_file_multi_user_permission_safety(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Lock acquisition tolerates a pre-existing lock owned by another user
    (skipping fchmod and even falling back to O_RDONLY if not group-writable)."""
    target = tmp_path / "shared.db"
    lock_file = lock_path_for(target)
    lock_file.write_text(json.dumps({"user": "other", "pid": 1}) + "\n", encoding="utf-8")

    # 1. Another user owns lock_file with 0o664 -> fchmod must not be called / fail.
    real_fstat = os.fstat

    class _OtherUidStat:
        def __init__(self, st: os.stat_result) -> None:
            self._st = st
            self.st_uid = os.geteuid() + 1

        def __getattr__(self, name: str) -> Any:
            return getattr(self._st, name)

    monkeypatch.setattr(os, "fstat", lambda fd: _OtherUidStat(real_fstat(fd)))
    monkeypatch.setattr(
        os,
        "fchmod",
        lambda *_a, **_k: (_ for _ in ()).throw(PermissionError("not owner")),
    )

    with atomic_publish(target) as pub:
        conn = sqlite3.connect(pub.staging)
        conn.execute("CREATE TABLE ok (x INTEGER)")
        conn.commit()
        conn.close()
    assert target.exists()

    # 2. Existing lock file is read-only (0o444): falls back to O_RDONLY flock.
    monkeypatch.undo()
    os.chmod(lock_file, 0o444)
    try:
        with atomic_publish(target) as pub:
            conn = sqlite3.connect(pub.staging)
            conn.execute("CREATE TABLE ok2 (x INTEGER)")
            conn.commit()
            conn.close()
        assert target.exists()
    finally:
        os.chmod(lock_file, 0o664)


def test_cleanup_orphaned_stagings_ignores_permission_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "x.db"
    orphan = tmp_path / "x.db.new.12345"
    orphan.write_text("stuck", encoding="utf-8")

    real_unlink = Path.unlink

    def fail_unlink(self: Path, *args: Any, **kwargs: Any) -> None:
        if self == orphan:
            raise PermissionError("owned by another user")
        real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", fail_unlink)
    assert cleanup_orphaned_stagings(target) == []
    assert orphan.exists()


# ---------------------------------------------------------------------------
# 3. All four DB writers enforce the shared lock
# ---------------------------------------------------------------------------


def test_all_four_db_writers_respect_shared_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """load_db, run_meta_analysis (full + restamp), run_overview_matrix
    (prod + -all), and subset_db all fail fast with BuildLockError when the
    target lock is held."""
    from processing.central_gene_table import CentralGeneTable
    from processing.combined_pvalues.reuse import restamp_meta_db
    from processing.combined_pvalues.runner import run_meta_analysis
    from processing.overview.runner import run_overview_matrix
    from processing.sq_load import load_db
    from processing.subset_db import subset_db

    # 1. load_db
    main_db = tmp_path / "sspsygene.db"
    table = CentralGeneTable()
    monkeypatch.setattr("processing.central_gene_table._CENTRAL_GENE_TABLE", None)
    monkeypatch.setattr("processing.sq_load.get_central_gene_table", lambda: table)
    monkeypatch.setattr(
        "processing.ensembl_symbol_table.get_central_gene_table", lambda: table
    )

    with acquire_db_lock(main_db):
        with pytest.raises(BuildLockError, match="Another build of"):
            load_db(main_db, table_configs=[], skip_gene_descriptions=True, no_index=True)

    # Now actually build main_db cleanly so derived builders can read it.
    load_db(main_db, table_configs=[], skip_gene_descriptions=True, no_index=True)
    assert stat.S_IMODE(main_db.stat().st_mode) == 0o664

    # 2. run_meta_analysis (full build) + restamp_meta_db (fast path)
    meta_db = tmp_path / "sspsygene-meta.db"
    with acquire_db_lock(meta_db):
        with pytest.raises(BuildLockError, match="Another build of"):
            run_meta_analysis(main_db, meta_db, no_index=True, use_r_cache=False)

    run_meta_analysis(main_db, meta_db, no_index=True, use_r_cache=False)
    assert stat.S_IMODE(meta_db.stat().st_mode) == 0o664

    with acquire_db_lock(meta_db):
        with pytest.raises(BuildLockError, match="Another build of"):
            restamp_meta_db(meta_db, "new-uuid-123")

    assert restamp_meta_db(meta_db, "new-uuid-123") is True
    assert restamp_meta_db(meta_db, "new-uuid-123") is False

    # 3. run_overview_matrix (both prod and -all variants)
    panel = tmp_path / "panel.txt"
    panel.write_text("TP53\n", encoding="utf-8")
    for ov_db, all_dest in (
        (tmp_path / "sspsygene-overview.db", False),
        (tmp_path / "sspsygene-overview-all.db", True),
    ):
        with acquire_db_lock(ov_db):
            with pytest.raises(BuildLockError, match="Another build of"):
                run_overview_matrix(
                    main_db,
                    ov_db,
                    no_index=True,
                    panel_gene_list=panel,
                    all_destinations=all_dest,
                )
        run_overview_matrix(
            main_db,
            ov_db,
            no_index=True,
            panel_gene_list=panel,
            all_destinations=all_dest,
        )
        assert stat.S_IMODE(ov_db.stat().st_mode) == 0o664

    # 4. subset_db
    dst_db = tmp_path / "sspsygene-prod.db"
    with acquire_db_lock(dst_db):
        with pytest.raises(BuildLockError, match="Another build of"):
            subset_db(main_db, dst_db, "prod", verify=False)


# ---------------------------------------------------------------------------
# 4. Static AST check: no direct DB replace/rename outside atomic_publish.py
# ---------------------------------------------------------------------------


def test_no_direct_db_replace_or_rename_outside_atomic_publish() -> None:
    """Every `os.replace` / `os.rename` / `Path.replace` of a SQLite DB under
    `processing/src/processing/` must live exclusively in `atomic_publish.py`."""
    pkg_root = Path(__file__).resolve().parents[1] / "src" / "processing"
    # Only non-DB filesystem replace helpers are permitted outside atomic_publish.py.
    allowed_non_db_modules = {
        "exports.py",  # swaps static exports/ directory
        "combined_pvalues/r_cache.py",  # swaps JSON cache entry files
    }

    offenders: list[str] = []
    for py_file in sorted(pkg_root.rglob("*.py")):
        rel = py_file.relative_to(pkg_root).as_posix()
        if rel == "atomic_publish.py":
            continue
        source = py_file.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(py_file))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            if not isinstance(func, ast.Attribute):
                continue

            is_os_replace_or_rename = (
                isinstance(func.value, ast.Name)
                and func.value.id == "os"
                and func.attr in ("replace", "rename")
            )
            # Path.replace(target) takes 1 positional arg; str.replace(old, new) takes 2+.
            is_path_replace = (
                func.attr == "replace"
                and len(node.args) == 1
                and not node.keywords
            )
            is_path_rename = (
                func.attr == "rename"
                and len(node.args) == 1
                and not node.keywords
            )

            if is_os_replace_or_rename or is_path_replace or is_path_rename:
                snippet = ast.get_source_segment(source, node) or func.attr
                if rel in allowed_non_db_modules:
                    assert ".db" not in snippet.lower(), (
                        f"{rel}:{node.lineno} replaces a DB file: {snippet}"
                    )
                    continue
                offenders.append(f"{rel}:{node.lineno}: {snippet}")

    assert not offenders, (
        "Direct filesystem replace/rename found outside atomic_publish.py:\n"
        + "\n".join(offenders)
    )
