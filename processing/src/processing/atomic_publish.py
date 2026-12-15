"""Atomic SQLite DB publishing with exclusive file locking and unique staging.

Every DB writer in ``processing`` routes through :func:`atomic_publish` (or the
compatibility wrappers in :mod:`processing.ops.db_swap`):

1. Acquires a non-blocking ``fcntl.flock(LOCK_EX | LOCK_NB)`` on
   ``<target>.lock`` (created group-writable ``0o664``; safe when owned by
   another user in the shared group).
2. Records lock owner metadata (user, PID, hostname, UTC start timestamp) so a
   concurrent invocation fails fast with an informative :class:`BuildLockError`.
3. Stages into a PID-unique path ``<target>.new.<pid>`` and opportunistically
   cleans up orphaned ``<target>.new.<old_pid>`` (plus ``-wal`` / ``-shm``)
   left behind by crashed prior runs once the lock is held.
4. On publish, checkpoints any SQLite WAL, sets mode ``0o664`` regardless of
   process ``umask``, and atomically replaces ``<target>`` via ``os.replace``.
5. On any error before publish, removes its own staging file and WAL/SHM
   sidecars cleanly.
"""

from __future__ import annotations

import datetime
import fcntl
import getpass
import json
import logging
import os
import re
import socket
import sqlite3
import time
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any

from processing.file_perms import mkdir_group_writable

logger = logging.getLogger(__name__)

LOCK_FILE_MODE = 0o664
DB_FILE_MODE = 0o664
_SQLITE_MAGIC = b"SQLite format 3\x00"


class BuildLockError(RuntimeError):
    """Raised when another process already holds the target DB build lock."""

    def __init__(
        self,
        target: Path,
        lock_path: Path,
        owner: dict[str, Any] | None = None,
    ) -> None:
        self.target = target
        self.lock_path = lock_path
        self.owner = owner
        super().__init__(_format_lock_error(target, lock_path, owner))


def _format_lock_error(
    target: Path,
    lock_path: Path,
    owner: dict[str, Any] | None,
) -> str:
    if owner:
        user = owner.get("user", "unknown")
        pid = owner.get("pid", "?")
        started = owner.get("started", "unknown time")
        return (
            f"Another build of {target} is already running "
            f"(started by {user} pid={pid} at {started})"
        )
    return (
        f"Another build of {target} is already running "
        f"(lock held on {lock_path})"
    )


def lock_path_for(target: Path) -> Path:
    """Return the ``<target>.lock`` sibling path for *target*."""
    return target.with_name(target.name + ".lock")


def staging_path_for(target: Path, pid: int | None = None) -> Path:
    """Return the PID-unique ``<target>.new.<pid>`` staging sibling path."""
    resolved_pid = os.getpid() if pid is None else pid
    return target.with_name(f"{target.name}.new.{resolved_pid}")


def cleanup_staging(staging: Path) -> None:
    """Remove *staging* and any ``-wal`` / ``-shm`` sidecar siblings."""
    for leftover in (
        staging,
        staging.with_name(staging.name + "-wal"),
        staging.with_name(staging.name + "-shm"),
    ):
        leftover.unlink(missing_ok=True)


def cleanup_orphaned_stagings(
    target: Path, *, keep: Path | None = None
) -> list[Path]:
    """Remove orphaned ``<target>.new.<pid>`` (and ``-wal`` / ``-shm``) files.

    Must only be called while holding the exclusive lock on ``<target>.lock``.
    Unlink permission errors are logged and skipped so a file owned by another
    user in a sticky directory never aborts a build.
    """
    parent = target.parent
    if not parent.is_dir():
        return []
    pattern = re.compile(
        rf"^{re.escape(target.name)}\.new\.\d+(?:-wal|-shm)?$"
    )
    keep_names: set[str] = set()
    if keep is not None:
        keep_names = {
            keep.name,
            f"{keep.name}-wal",
            f"{keep.name}-shm",
        }
    removed: list[Path] = []
    try:
        entries = list(parent.iterdir())
    except OSError as exc:
        logger.warning("Could not scan %s for orphaned staging files: %s", parent, exc)
        return []
    for entry in entries:
        if entry.name in keep_names or not pattern.match(entry.name):
            continue
        try:
            if entry.is_symlink() or entry.is_file():
                entry.unlink(missing_ok=True)
                removed.append(entry)
        except OSError as exc:
            logger.warning("Could not remove orphaned staging file %s: %s", entry, exc)
    return removed


def _read_lock_owner(
    lock_path: Path, *, retries: int = 5, delay: float = 0.01
) -> dict[str, Any] | None:
    """Best-effort read of JSON lock-owner metadata from *lock_path*."""
    for attempt in range(retries):
        try:
            raw = lock_path.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if raw:
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                return parsed
        if attempt + 1 < retries:
            time.sleep(delay)
    return None


def _open_lock_fd(lock_path: Path) -> tuple[int, bool]:
    """Open or create *lock_path* in a multi-user-safe way.

    Returns ``(fd, writable)``. Sets mode ``0o664`` when owned by the current
    effective UID, silently skipping ``chmod`` if owned by another user.
    """
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, LOCK_FILE_MODE)
        writable = True
    except PermissionError:
        fd = os.open(lock_path, os.O_RDONLY)
        writable = False

    if writable:
        try:
            st = os.fstat(fd)
            if st.st_uid == os.geteuid():
                os.fchmod(fd, LOCK_FILE_MODE)
        except PermissionError:
            pass
    return fd, writable


@contextmanager
def acquire_db_lock(target: Path) -> Iterator[Path]:
    """Acquire an exclusive non-blocking ``flock`` on ``<target>.lock``."""
    mkdir_group_writable(target.parent)
    lock_path = lock_path_for(target)
    fd, writable = _open_lock_fd(lock_path)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            os.close(fd)
            fd = -1
            owner = _read_lock_owner(lock_path)
            raise BuildLockError(target, lock_path, owner) from exc

        if writable:
            payload = (
                json.dumps(
                    {
                        "user": getpass.getuser(),
                        "pid": os.getpid(),
                        "hostname": socket.gethostname(),
                        "started": datetime.datetime.now(
                            datetime.timezone.utc
                        ).isoformat(),
                        "target": str(target),
                    }
                )
                + "\n"
            ).encode("utf-8")
            try:
                os.ftruncate(fd, 0)
                os.lseek(fd, 0, os.SEEK_SET)
                os.write(fd, payload)
            except OSError as exc:
                logger.debug("Could not write lock metadata to %s: %s", lock_path, exc)

        yield lock_path
    finally:
        if fd >= 0:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(fd)


def _is_sqlite_file(path: Path) -> bool:
    """Return True if *path* starts with the SQLite 3 file format header."""
    try:
        with open(path, "rb") as fh:
            return fh.read(len(_SQLITE_MAGIC)) == _SQLITE_MAGIC
    except OSError:
        return False


def checkpoint_and_swap(staging: Path, target: Path) -> None:
    """Checkpoint WAL into *staging*, set ``0o664``, and atomically replace *target*."""
    if staging.is_file() and _is_sqlite_file(staging):
        with closing(sqlite3.connect(staging)) as swap_conn:
            swap_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            swap_conn.execute("PRAGMA journal_mode=DELETE")
    for sidecar in (
        staging.with_name(staging.name + "-wal"),
        staging.with_name(staging.name + "-shm"),
    ):
        sidecar.unlink(missing_ok=True)

    # Set group-writable (0o664) BEFORE os.replace() so permissions travel
    # atomically with the inode regardless of process umask.
    os.chmod(staging, DB_FILE_MODE)
    os.replace(staging, target)

    for old_sidecar in (
        target.with_name(target.name + "-wal"),
        target.with_name(target.name + "-shm"),
    ):
        try:
            old_sidecar.unlink(missing_ok=True)
        except OSError:
            pass
    logger.debug("Published %s -> %s", staging, target)


class AtomicPublish:
    """Handle yielded by :func:`atomic_publish`."""

    def __init__(self, target: Path, staging: Path, lock_path: Path) -> None:
        self.target = target
        self.staging = staging
        self.lock_path = lock_path
        self._published = False
        self._aborted = False

    def __fspath__(self) -> str:
        return os.fspath(self.staging)

    @property
    def published(self) -> bool:
        return self._published

    @property
    def aborted(self) -> bool:
        return self._aborted

    def publish(
        self, *, swap_fn: Callable[[Path, Path], None] | None = None
    ) -> None:
        """Finalize and atomically publish ``staging`` onto ``target``."""
        if self._aborted:
            raise RuntimeError(f"Cannot publish aborted staging for {self.target}")
        if self._published:
            return
        fn = checkpoint_and_swap if swap_fn is None else swap_fn
        fn(self.staging, self.target)
        self._published = True

    def abort(self) -> None:
        """Cancel publishing and remove our staging file + WAL/SHM sidecars."""
        self._aborted = True
        if not self._published:
            cleanup_staging(self.staging)


@contextmanager
def atomic_publish(
    target: Path,
    *,
    swap_fn: Callable[[Path, Path], None] | None = None,
) -> Iterator[AtomicPublish]:
    """Lock *target*, stage to ``<target>.new.<pid>``, and atomically publish.

    Callers may either call ``handle.publish()`` explicitly inside the ``with``
    block (e.g. to coordinate paired directory swaps with rollback) or let clean
    exit publish automatically. Calling ``handle.abort()`` skips publishing and
    removes staging cleanly (e.g. for an up-to-date no-op fast path).
    """
    mkdir_group_writable(target.parent)
    with acquire_db_lock(target) as lock_path:
        staging = staging_path_for(target)
        cleanup_orphaned_stagings(target, keep=staging)
        cleanup_staging(staging)
        handle = AtomicPublish(target=target, staging=staging, lock_path=lock_path)
        try:
            yield handle
        except BaseException:
            if not handle.published:
                cleanup_staging(staging)
            raise
        else:
            if not handle.published and not handle.aborted:
                try:
                    handle.publish(swap_fn=swap_fn)
                except BaseException:
                    cleanup_staging(staging)
                    raise
