"""Compatibility wrappers around :mod:`processing.atomic_publish`.

All DB locking, unique ``<db>.new.<pid>`` staging, WAL checkpointing,
group-writable chmod, and atomic ``os.replace`` live in
:mod:`processing.atomic_publish`.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from processing.atomic_publish import (
    BuildLockError,
    acquire_db_lock,
    atomic_publish,
    checkpoint_and_swap,
    cleanup_orphaned_stagings,
    cleanup_staging,
    lock_path_for,
    staging_path_for,
)

logger = logging.getLogger(__name__)

__all__ = [
    "BuildLockError",
    "acquire_db_lock",
    "atomic_publish",
    "build_context",
    "checkpoint_and_swap",
    "cleanup_orphaned_stagings",
    "cleanup_staging",
    "lock_path_for",
    "staging_path",
    "staging_path_for",
]


def staging_path(db_name: Path) -> Path:
    """Return this process's ``<db>.new.<pid>`` staging sibling after cleaning its own sidecars."""
    staging = staging_path_for(db_name)
    cleanup_staging(staging)
    return staging


@contextmanager
def build_context(db_name: Path) -> Iterator[None]:
    """Acquire ``<db>.lock`` and clean orphaned prior staging files around a DB build."""
    logger.debug("Entering DB build context for %s", db_name)
    with acquire_db_lock(db_name):
        cleanup_orphaned_stagings(db_name, keep=staging_path_for(db_name))
        yield
