"""Tests for ownership-gated group-writable permission helpers."""

from __future__ import annotations

import os
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from processing.file_perms import (
    chmod_if_owned,
    ensure_tree_group_writable,
    mkdir_group_writable,
)


def test_chmod_if_owned_sets_0664_under_restrictive_umask(tmp_path: Path) -> None:
    old_umask = os.umask(0o022)
    try:
        f = tmp_path / "data.tsv"
        f.write_text("a\tb\n")
        os.chmod(f, 0o600)
        chmod_if_owned(f, 0o664)
        assert stat.S_IMODE(f.stat().st_mode) == 0o664
    finally:
        os.umask(old_umask)


def test_chmod_if_owned_preserves_exec_bits_when_requested(tmp_path: Path) -> None:
    old_umask = os.umask(0o022)
    try:
        script = tmp_path / "tool.sh"
        script.write_text("#!/bin/sh\n")
        os.chmod(script, 0o700)
        chmod_if_owned(script, 0o664, preserve_exec=True)
        assert stat.S_IMODE(script.stat().st_mode) == 0o775

        data = tmp_path / "plain.txt"
        data.write_text("hello\n")
        os.chmod(data, 0o644)
        chmod_if_owned(data, 0o664, preserve_exec=True)
        assert stat.S_IMODE(data.stat().st_mode) == 0o664
    finally:
        os.umask(old_umask)


def test_chmod_if_owned_skips_foreign_owner_without_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    f = tmp_path / "foreign.txt"
    f.write_text("x\n")
    foreign_uid = os.geteuid() + 1

    monkeypatch.setattr(
        os,
        "lstat",
        lambda _p: SimpleNamespace(st_mode=stat.S_IFREG | 0o644, st_uid=foreign_uid),
    )
    called: list[tuple[Path, int]] = []
    monkeypatch.setattr(os, "chmod", lambda p, m: called.append((Path(p), m)))

    chmod_if_owned(f, 0o664)
    assert called == []


def test_chmod_if_owned_skips_symlinks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "target.txt"
    target.write_text("x\n")
    link = tmp_path / "link.txt"
    link.symlink_to(target)

    called: list[tuple[Path, int]] = []
    monkeypatch.setattr(os, "chmod", lambda p, m: called.append((Path(p), m)))

    chmod_if_owned(link, 0o664)
    assert called == []


def test_mkdir_group_writable_sets_2775_under_umask_022(tmp_path: Path) -> None:
    old_umask = os.umask(0o022)
    try:
        nested = tmp_path / "a" / "b" / "c"
        mkdir_group_writable(nested)
        for p in (tmp_path / "a", tmp_path / "a" / "b", nested):
            mode = stat.S_IMODE(p.stat().st_mode)
            assert mode == 0o2775, f"{p}: expected 0o2775, got {oct(mode)}"

        # Also heals an existing owned 0o755 directory.
        existing = tmp_path / "existing"
        existing.mkdir(mode=0o755)
        os.chmod(existing, 0o755)
        mkdir_group_writable(existing)
        assert stat.S_IMODE(existing.stat().st_mode) == 0o2775
    finally:
        os.umask(old_umask)


def test_ensure_tree_group_writable_repairs_tree_preserving_exec(
    tmp_path: Path,
) -> None:
    old_umask = os.umask(0o022)
    try:
        root = tmp_path / "rlib"
        sub = root / "pkg" / "libs"
        sub.mkdir(parents=True)
        os.chmod(root, 0o755)
        os.chmod(root / "pkg", 0o755)
        os.chmod(sub, 0o755)
        so_file = sub / "pkg.so"
        so_file.write_bytes(b"\x7fELF")
        os.chmod(so_file, 0o755)
        desc = root / "pkg" / "DESCRIPTION"
        desc.write_text("Package: pkg\n")
        os.chmod(desc, 0o644)

        ensure_tree_group_writable(root)

        assert stat.S_IMODE(root.stat().st_mode) == 0o2775
        assert stat.S_IMODE((root / "pkg").stat().st_mode) == 0o2775
        assert stat.S_IMODE(sub.stat().st_mode) == 0o2775
        assert stat.S_IMODE(so_file.stat().st_mode) == 0o775
        assert stat.S_IMODE(desc.stat().st_mode) == 0o664
    finally:
        os.umask(old_umask)
