"""Sync missing dataset data files from a reference instance down to localhost.

Per-dataset *data* files — raw downloads (``*.xlsx`` / ``*.csv`` / ``*.tsv`` /
``*.txt``) and the cleaned ``<table>.tsv`` outputs that ``in_path`` points at —
are gitignored, so they never travel through ``git pull``. A fresh checkout, or
any dataset whose data was only ever built on the server, is therefore missing
the inputs ``load-db`` needs (you see ``FileNotFoundError`` on ``in_path``).

``sspsygene pull-data`` rsyncs those missing files down from a reference
instance — **dev by default**, which is effectively a superset of int and prod
— *without overwriting anything that already exists locally*. Tracked files
(``config.yaml``, ``preprocess.py``, …) come from git and are always present, so
in practice only the gitignored data files get pulled.

All three instance trees live under ``/hive`` and are readable from ``hgwdev``,
so we read straight off ``/hive`` over a single ``hgwdev`` SSH connection rather
than proxying through psygene.
"""

from __future__ import annotations

import json
import os
import shlex
import subprocess
from collections.abc import Iterator
from pathlib import Path

import click

from processing.file_perms import mkdir_group_writable
from processing.instances import INSTANCE_PATHS  # noqa: F401  (re-exported)
from processing.ops.dataset_paths import local_datasets_dir
from processing.ops.rsync import (  # noqa: F401  (re-exported for tests)
    EXCLUDES,
    PROGRESS_MIN_FILE_BYTES,
    build_rsync_cmd,
)
from processing.ops.rsync import PROGRESS_RE as _PROGRESS_RE  # noqa: F401
from processing.ops.rsync import TransferBar as _TransferBar  # noqa: F401
from processing.ops.rsync import progress_total as _progress_total  # noqa: F401
from processing.ops.rsync import rsync_one as _rsync_one  # noqa: F401
from processing.ops.rsync import (  # noqa: F401
    rsync_supports_progress as _rsync_supports_progress,
)
from processing.ops.rsync import rsync_transport as _rsync_transport  # noqa: F401
from processing.ops.rsync import transfer_bar as _transfer_bar  # noqa: F401
from processing.ops.ssh import ssh_command

# hgwdev is directly reachable and shares /hive with psygene, so it can read
# every instance's tree without a ProxyJump. It's the right default reference
# host for a read-only data pull.
DEFAULT_HOST = "hgwdev"


def _ssh_prefix(host: str) -> list[str]:
    """SSH argv prefix for *host* (proxy-jumping for psygene, direct otherwise)."""
    return ssh_command(host, forward_agent=False, accept_new_host_key=True)


def _local_datasets_dir() -> tuple[Path, str]:
    """Resolve the local ``data/datasets`` directory + its root name from env."""
    datasets_dir = local_datasets_dir()
    data_dir = Path(os.environ["SSPSYGENE_DATA_DIR"])
    root = datasets_dir.relative_to(data_dir).as_posix()
    return datasets_dir, root


def _list_remote_dirs(host: str, remote_datasets: str) -> set[str]:
    cmd = [*_ssh_prefix(host), f"ls -1 {shlex.quote(remote_datasets)}"]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        raise click.ClickException(
            f"Could not list remote datasets at {host}:{remote_datasets}\n"
            f"{(result.stderr or result.stdout).strip()}"
        )
    return set(result.stdout.split())


def _iter_relpaths(value: object) -> Iterator[str]:
    if value is None:
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            yield from _iter_relpaths(item)
    elif value:
        rel = str(value)
        if rel:
            yield rel


def _shared_input_relpaths() -> list[str]:
    """Relative-to-data-dir paths of the shared/global inputs ``load-db`` needs."""
    cfg_json = os.environ.get("SSPSYGENE_CONFIG_JSON")
    if not cfg_json or not Path(cfg_json).exists():
        return []
    try:
        with open(cfg_json) as f:
            cfg = json.load(f)
    except (json.JSONDecodeError, OSError):
        return []
    gene_map = cfg.get("gene_map_files", {})
    seen: set[str] = set()
    relpaths: list[str] = []
    for value in gene_map.values():
        for rel in _iter_relpaths(value):
            if rel not in seen:
                seen.add(rel)
                relpaths.append(rel)
    return relpaths


def _sync_shared_inputs(
    *,
    host: str,
    remote_root: str,
    instance: str,
    overwrite: bool,
    dry_run: bool,
) -> tuple[int, int]:
    """Pull the shared/global gene-reference inputs ``load-db`` depends on."""
    relpaths = _shared_input_relpaths()
    if not relpaths:
        click.echo(
            "\nNo shared inputs configured (gene_map_files empty / config "
            "unreadable); skipping shared-input sync."
        )
        return 0, 0

    data_dir = Path(os.environ["SSPSYGENE_DATA_DIR"])
    transport, rsync_host = _rsync_transport(host)
    click.echo(
        "\nSyncing shared/global inputs (homology + gene-reference tables) "
        f"from {instance}" + ("  [DRY RUN]" if dry_run else "")
    )

    wanted = [rel for rel in relpaths if overwrite or not (data_dir / rel).exists()]
    for rel in relpaths:
        if rel not in wanted:
            click.echo(f"  {rel}: present, skipping")

    remote_paths = {rel: f"{remote_root}/data/{rel}" for rel in wanted}
    remote_present = _list_remote_files(host, list(remote_paths.values()))

    sizes: dict[str, int] = {}
    if not dry_run:
        remote_sizes = _remote_sizes_of(host, sorted(remote_present))
        sizes = {
            rel: remote_sizes[remote_paths[rel]]
            for rel in wanted
            if remote_paths[rel] in remote_sizes
        }

    total_files = 0
    synced = 0
    with _transfer_bar(
        sizes,
        list(sizes),
        desc=f"        shared inputs from {instance}",
        supports_progress=_rsync_supports_progress,
    ) as bar:
        for rel in wanted:
            if remote_paths[rel] not in remote_present:
                click.echo(f"  {rel}: not present on {instance}, skipping")
                continue
            local_path = data_dir / rel
            mkdir_group_writable(local_path.parent)
            cmd = build_rsync_cmd(
                transport,
                f"{rsync_host}:{remote_paths[rel]}",
                str(local_path),
                chmod="Dg+rws,Fg+rw",
                excludes=EXCLUDES,
                ignore_existing=not overwrite,
                dry_run=dry_run,
            )
            click.echo(f"  {rel}: {'checking' if dry_run else 'syncing'}…")
            count = _rsync_one(cmd, rel, bar=bar)
            if count:
                synced += 1
                total_files += count
                verb = "would sync" if dry_run else "synced"
                click.echo(f"        → {verb} {count} file(s)")
            else:
                click.echo("        → already up to date")
    return total_files, synced


def _remote_file_sizes(host: str, remote_dir: str) -> dict[str, int]:
    """``{path relative to remote_dir: size in bytes}`` for files under it."""
    cmd = [
        *_ssh_prefix(host),
        f"find {shlex.quote(remote_dir)} -type f -printf '%s\\t%P\\n' "
        f"2>/dev/null || true",
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError):
        return {}
    sizes: dict[str, int] = {}
    for line in result.stdout.splitlines():
        size, tab, rel = line.partition("\t")
        if not tab or not rel:
            continue
        try:
            sizes[rel] = int(size)
        except ValueError:
            continue
    return sizes


def _remote_sizes_of(host: str, paths: list[str]) -> dict[str, int]:
    """``{path: size in bytes}`` for an explicit list of remote *paths*."""
    if not paths:
        return {}
    script = "; ".join(
        f"stat -c '%s\t%n' {shlex.quote(path)} 2>/dev/null" for path in paths
    )
    try:
        result = subprocess.run(
            [*_ssh_prefix(host), script], capture_output=True, text=True, timeout=60
        )
    except (OSError, subprocess.SubprocessError):
        return {}
    sizes: dict[str, int] = {}
    for line in result.stdout.splitlines():
        size, tab, path = line.partition("\t")
        if not tab or not path:
            continue
        try:
            sizes[path] = int(size)
        except ValueError:
            continue
    return sizes


def _list_remote_files(host: str, paths: list[str]) -> set[str]:
    """Return the subset of *paths* that exist on *host* (single SSH round-trip)."""
    if not paths:
        return set()
    script = "; ".join(
        f"test -e {shlex.quote(p)} && echo {shlex.quote(p)}" for p in paths
    )
    cmd = [*_ssh_prefix(host), script]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    return {line for line in result.stdout.split("\n") if line}


def run_pull_data(
    *,
    dataset: str | None,
    instance: str,
    host: str,
    overwrite: bool,
    dry_run: bool,
    shared: bool = True,
) -> None:
    """Pull missing (or, with *overwrite*, also stale) data files from *instance*."""
    if instance not in INSTANCE_PATHS:
        raise click.ClickException(
            f"--instance must be one of {', '.join(INSTANCE_PATHS)}; got '{instance}'."
        )
    remote_root = INSTANCE_PATHS[instance]
    local_datasets, root = _local_datasets_dir()
    remote_datasets = f"{remote_root}/data/{root}"
    if not local_datasets.is_dir():
        raise click.ClickException(f"Local datasets dir not found: {local_datasets}")

    transport, rsync_host = _rsync_transport(host)

    shared_files = shared_synced = 0
    if shared:
        shared_files, shared_synced = _sync_shared_inputs(
            host=host,
            remote_root=remote_root,
            instance=instance,
            overwrite=overwrite,
            dry_run=dry_run,
        )

    if dataset:
        if not (local_datasets / dataset).is_dir():
            raise click.ClickException(
                f"No local dataset directory '{dataset}' under {local_datasets}."
            )
        names = [dataset]
    else:
        names = sorted(p.name for p in local_datasets.iterdir() if p.is_dir())

    click.echo(
        f"Syncing missing data files from {instance} "
        f"({rsync_host}:{remote_datasets}) -> {local_datasets}"
        + ("  [DRY RUN]" if dry_run else "")
    )

    remote_dirs = _list_remote_dirs(host, remote_datasets)

    remote_sizes: dict[str, int] = {}
    if not dry_run:
        remote_sizes = _remote_file_sizes(host, remote_datasets)

    candidates = [
        rel
        for name in names
        if name in remote_dirs
        for rel in remote_sizes
        if rel.startswith(f"{name}/")
        and (overwrite or not (local_datasets / rel).exists())
    ]

    total_files = 0
    synced = skipped = 0
    n = len(names)
    with _transfer_bar(
        remote_sizes,
        candidates,
        desc=f"        datasets from {instance}",
        supports_progress=_rsync_supports_progress,
    ) as bar:
        for i, name in enumerate(names, 1):
            if name not in remote_dirs:
                click.echo(f"  [{i}/{n}] {name}: not on {instance}, skipping")
                skipped += 1
                continue
            cmd = build_rsync_cmd(
                transport,
                f"{rsync_host}:{remote_datasets}/{name}/",
                f"{local_datasets}/{name}/",
                chmod="Dg+rws,Fg+rw",
                excludes=EXCLUDES,
                ignore_existing=not overwrite,
                dry_run=dry_run,
            )
            click.echo(f"  [{i}/{n}] {name}: {'checking' if dry_run else 'syncing'}…")
            count = _rsync_one(cmd, name, bar=bar)
            if count:
                synced += 1
                total_files += count
                verb = "would sync" if dry_run else "synced"
                click.echo(f"        → {verb} {count} file(s)")
            else:
                click.echo("        → already up to date")
    shared_note = (
        f" plus {shared_files} shared-input file(s) across {shared_synced} input(s)"
        if shared
        else ""
    )
    click.echo(
        f"\nDone. {total_files} dataset file(s) across {synced} dataset(s)"
        f"{shared_note}"
        f"{' (dry run — nothing written)' if dry_run else ''}; "
        f"{skipped} dataset(s) not on {instance}."
    )
