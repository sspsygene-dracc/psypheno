"""Staging, WAL-checkpoint, group-writable chmod, and atomic swap for SQLite DBs.

Shared by ``sq_load``, ``subset_db``, and ``gene_descriptions``.
"""

from __future__ import annotations

import logging
import os
import sqlite3
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

logger = logging.getLogger(__name__)


def cleanup_staging(staging: Path) -> None:
    """Remove *staging* and any ``-wal`` / ``-shm`` sidecar siblings."""
    for leftover in (
        staging,
        staging.with_name(staging.name + "-wal"),
        staging.with_name(staging.name + "-shm"),
    ):
        leftover.unlink(missing_ok=True)


def staging_path(db_name: Path) -> Path:
    """Return the ``<db>.new`` staging sibling after unlinking stale leftovers."""
    staging = db_name.with_name(db_name.name + ".new")
    cleanup_staging(staging)
    return staging


def checkpoint_and_swap(staging: Path, db_name: Path) -> None:
    """Checkpoint WAL into *staging*, set ``0o664``, and atomically replace *db_name*."""
    with closing(sqlite3.connect(staging)) as swap_conn:
        swap_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        swap_conn.execute("PRAGMA journal_mode=DELETE")
    for sidecar in (
        staging.with_name(staging.name + "-wal"),
        staging.with_name(staging.name + "-shm"),
    ):
        sidecar.unlink(missing_ok=True)

    # Set group-writable (0o664) BEFORE replace() so the permissions travel
    # atomically with the inode regardless of process umask.
    os.chmod(staging, 0o664)
    staging.replace(db_name)

    for old_sidecar in (
        db_name.with_name(db_name.name + "-wal"),
        db_name.with_name(db_name.name + "-shm"),
    ):
        old_sidecar.unlink(missing_ok=True)
    logger.debug("Swapped %s into %s", staging, db_name)


@contextmanager
def build_context(db_name: Path) -> Iterator[None]:
    """Context-manager hook around a DB build/swap for future lock orchestration."""
    logger.debug("Entering DB build context for %s", db_name)
    yield
