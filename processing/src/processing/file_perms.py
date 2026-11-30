"""Ownership-gated group-writable file and directory permission helpers.

Server deployments (psygene / hgwdev) share checkouts across members of the
``protein`` group. Every created or owned file must be ``0o664`` (preserving
executable bits where ``preserve_exec=True``) and every created or owned
directory ``0o2775`` regardless of process ``umask``.

All non-staging ``chmod`` calls are gated on ``st_uid == os.geteuid()`` so
shared parent directories or existing files owned by another user never fail
with ``PermissionError``.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path


def chmod_if_owned(
    path: Path, mode: int, *, preserve_exec: bool = False
) -> None:
    """Set ``mode`` on ``path`` if it exists (not a symlink) and is owned by us."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISLNK(st.st_mode) or st.st_uid != os.geteuid():
        return
    target_mode = mode
    if preserve_exec and not stat.S_ISDIR(st.st_mode):
        if st.st_mode & 0o100:
            target_mode |= 0o111
        elif st.st_mode & 0o111:
            target_mode |= st.st_mode & 0o111
    os.chmod(path, target_mode)


def mkdir_group_writable(path: Path, mode: int = 0o2775) -> None:
    """Create ``path`` (and missing parents) and ensure owned dirs are ``0o2775``."""
    missing: list[Path] = []
    cur = path
    while not cur.exists():
        missing.append(cur)
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    path.mkdir(parents=True, exist_ok=True)
    for directory in reversed(missing):
        chmod_if_owned(directory, mode)
    chmod_if_owned(path, mode)


def ensure_tree_group_writable(root: Path) -> None:
    """Recursively ensure owned dirs are ``0o2775`` and files are ``0o664`` (+x kept)."""
    if not root.exists():
        return
    if root.is_dir() and not root.is_symlink():
        chmod_if_owned(root, 0o2775)
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        for d in dirnames:
            chmod_if_owned(base / d, 0o2775)
        for f in filenames:
            chmod_if_owned(base / f, 0o664, preserve_exec=True)
