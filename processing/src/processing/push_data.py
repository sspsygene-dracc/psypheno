"""Push gitignored dataset *data payloads* up to a server instance.

The push-direction mirror of ``sspsygene pull-data`` (issue #203, items 1.2/1.3).
Where ``pull-data`` pulls missing data files *down* from a reference instance,
``push-data`` pushes the gitignored data files of explicitly-named datasets
*up* to a server instance's ``/hive`` tree.

Reuses ``processing.ops`` helpers for SSH transport, rsync execution/progress,
and dataset directory / config inspection.
"""

from __future__ import annotations

import os
import shlex
import subprocess
import tempfile
from pathlib import Path

import click

from processing.instances import INSTANCE_PATHS
from processing.ops.dataset_paths import (
    config_deploy_to as _config_deploy_to,
)
from processing.ops.dataset_paths import (  # noqa: F401  (re-exported for tests)
    config_in_paths as _config_in_paths,
)
from processing.ops.dataset_paths import local_datasets_dir
from processing.ops.rsync import (
    EXCLUDES,
    build_rsync_cmd,
)
from processing.ops.rsync import rsync_one as _rsync_one
from processing.ops.rsync import (
    rsync_supports_progress as _rsync_supports_progress,
)
from processing.ops.rsync import rsync_transport as _rsync_transport
from processing.ops.rsync import transfer_bar as _transfer_bar
from processing.ops.ssh import ssh_command


def _ssh_prefix(host: str) -> list[str]:
    return ssh_command(host, forward_agent=False, accept_new_host_key=True)


def _gitignored_files(dataset_dir: Path) -> list[str]:
    """Return the gitignored files under *dataset_dir*, relative to it."""
    result = subprocess.run(
        ["git", "ls-files", "--others", "--ignored", "--exclude-standard"],
        cwd=str(dataset_dir),
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise click.ClickException(
            f"`git ls-files` failed in {dataset_dir}:\n"
            f"{(result.stderr or result.stdout).strip()}"
        )
    return [line for line in result.stdout.splitlines() if line.strip()]


def _assert_dataset_allowed(dataset_dir: Path, name: str, instance: str) -> None:
    """Refuse to push a dataset's inputs to an instance it isn't cleared for."""
    deploy_to = _config_deploy_to(dataset_dir)
    if deploy_to is None:
        raise click.ClickException(
            f"Dataset '{name}' has no readable `deployTo` in its config.yaml. "
            f"Since #225 every dataset must declare which instances it may be "
            f"served on; refusing to push its data files anywhere until it does."
        )
    if instance not in deploy_to:
        raise click.ClickException(
            f"Dataset '{name}' declares deployTo: {sorted(deploy_to)}, which "
            f"does not include '{instance}'. Refusing to push its data files "
            f"to {instance} — that would place the dataset's inputs on an "
            f"instance it has not been cleared for.\n\n"
            f"  If it should be there, add '{instance}' to deployTo in "
            f"data/datasets/{name}/config.yaml, commit, and push again."
        )


def _remote_files(host: str, remote_dataset_dir: str) -> set[str]:
    """List files present under *remote_dataset_dir*, relative to it."""
    cmd = [
        *_ssh_prefix(host),
        f"find {shlex.quote(remote_dataset_dir)} -type f -printf '%P\\n' 2>/dev/null || true",
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    return {line for line in result.stdout.splitlines() if line.strip()}


def _ensure_remote_dir(host: str, remote_dataset_dir: str, dry_run: bool) -> None:
    """Create the remote dataset dir group-writable when owned by us."""
    quoted = shlex.quote(remote_dataset_dir)
    if dry_run:
        click.echo(
            f"        [dry-run] mkdir -p {remote_dataset_dir} && "
            f"if [ -O {remote_dataset_dir} ]; then chmod 2775 {remote_dataset_dir}; fi"
        )
        return
    cmd = [
        *_ssh_prefix(host),
        f"mkdir -p {quoted} && if [ -O {quoted} ]; then chmod 2775 {quoted}; fi",
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    if result.returncode != 0:
        raise click.ClickException(
            f"Could not create remote dir {host}:{remote_dataset_dir}\n"
            f"{(result.stderr or result.stdout).strip()}"
        )


def _repair_remote_perms(
    host: str, remote_dataset_dir: str, dry_run: bool
) -> None:
    """Ensure owned dirs/files under *remote_dataset_dir* are 02775 / 0664."""
    if dry_run:
        return
    quoted = shlex.quote(remote_dataset_dir)
    cmd = [
        *_ssh_prefix(host),
        f'find {quoted} -user "$(id -un)" '
        r"\( -type d ! -perm -2775 -exec chmod g+rws,o+rx {} + "
        r"-o -type f ! -perm -0664 -exec chmod g+rw,o+r {} + \) 2>/dev/null; true",
    ]
    subprocess.run(cmd, capture_output=True, text=True, timeout=120, check=False)


def run_push_data(
    *,
    datasets: tuple[str, ...],
    instance: str,
    host: str,
    dry_run: bool,
) -> None:
    """Push the gitignored data payloads of *datasets* up to *instance*."""
    if not datasets:
        raise click.ClickException(
            "Name at least one dataset to push (there is no implicit 'all')."
        )
    if instance not in INSTANCE_PATHS:
        raise click.ClickException(
            f"--instance must be one of {', '.join(INSTANCE_PATHS)}; got '{instance}'."
        )
    remote_root = INSTANCE_PATHS[instance]
    local_datasets = local_datasets_dir()
    root = local_datasets.relative_to(Path(os.environ["SSPSYGENE_DATA_DIR"])).as_posix()
    if not local_datasets.is_dir():
        raise click.ClickException(f"Local datasets dir not found: {local_datasets}")
    remote_datasets = f"{remote_root}/data/{root}"

    transport, rsync_host = _rsync_transport(host)

    click.echo(
        f"Pushing gitignored data files to {instance} "
        f"({rsync_host}:{remote_datasets})"
        + ("  [DRY RUN]" if dry_run else "")
    )

    n = len(datasets)

    batch: list[tuple[str, Path, list[str], str]] = []
    for name in datasets:
        dataset_dir = local_datasets / name
        if not dataset_dir.is_dir():
            raise click.ClickException(
                f"No local dataset directory '{name}' under {local_datasets}."
            )
        _assert_dataset_allowed(dataset_dir, name, instance)
        files = _gitignored_files(dataset_dir)
        remote_dataset_dir = f"{remote_datasets}/{name}"
        batch.append((name, dataset_dir, files, remote_dataset_dir))

    sizes: dict[str, int] = {}
    if not dry_run:
        for _, dataset_dir, files, remote_dataset_dir in batch:
            for rel in files:
                try:
                    sizes[f"{remote_dataset_dir}/{rel}"] = (
                        dataset_dir / rel
                    ).stat().st_size
                except OSError:
                    continue

    total_files = 0
    with _transfer_bar(
        sizes,
        list(sizes),
        desc=f"        push to {instance}",
        supports_progress=_rsync_supports_progress,
    ) as bar:
        for i, (name, dataset_dir, files, remote_dataset_dir) in enumerate(batch, 1):
            if not files:
                click.echo(
                    f"  [{i}/{n}] {name}: no gitignored data files to push (skipping)"
                )
                _warn_missing_in_paths(dataset_dir, host, remote_dataset_dir)
                continue

            click.echo(
                f"  [{i}/{n}] {name}: {'would push' if dry_run else 'pushing'} "
                f"{len(files)} gitignored file(s)…"
            )

            _ensure_remote_dir(host, remote_dataset_dir, dry_run)

            with tempfile.NamedTemporaryFile(
                "w", suffix=".files-from", delete=True
            ) as tf:
                tf.write("\n".join(files) + "\n")
                tf.flush()
                cmd = build_rsync_cmd(
                    transport,
                    f"{dataset_dir}/",
                    f"{rsync_host}:{remote_dataset_dir}/",
                    chmod="Dg+rws,Fg+rw,Fo+r",
                    excludes=EXCLUDES,
                    dry_run=dry_run,
                    files_from=tf.name,
                )
                count = _rsync_one(cmd, name, bar=bar)

            _repair_remote_perms(host, remote_dataset_dir, dry_run)

            total_files += count
            verb = "would push" if dry_run else "pushed"
            click.echo(f"        → {verb} {count} file(s)")

            _warn_missing_in_paths(dataset_dir, host, remote_dataset_dir)

    click.echo(
        f"\nDone. {total_files} file(s) across {n} dataset(s)"
        f"{' (dry run — nothing written)' if dry_run else ''}."
    )


def _warn_missing_in_paths(
    dataset_dir: Path,
    host: str,
    remote_dataset_dir: str,
) -> None:
    """Warn about any config.yaml ``in_path`` absent both locally and remotely."""
    missing_local = [
        rel for rel in _config_in_paths(dataset_dir) if not (dataset_dir / rel).exists()
    ]
    if not missing_local:
        return
    remote_files = _remote_files(host, remote_dataset_dir)
    for rel in missing_local:
        if rel in remote_files:
            continue
        click.secho(
            f"        ! in_path '{rel}' is absent both locally and on "
            f"{host}:{remote_dataset_dir} — load-db will fail on it until it's "
            "produced (preprocess.py) or pushed.",
            fg="yellow",
        )
