"""Push gitignored dataset *data payloads* up to a server instance.

The push-direction mirror of ``sspsygene pull-data`` (issue #203, items 1.2/1.3).
Where ``pull-data`` pulls missing data files *down* from a reference instance,
``push-data`` pushes the gitignored data files of explicitly-named datasets
*up* to a server instance's ``/hive`` tree.

Why a dedicated command instead of the old manual ``rsync -av
data/datasets/<name>/ …``:

- **Only the gitignored payloads travel.** The file list comes from
  ``git ls-files --others --ignored --exclude-standard`` run inside the dataset
  dir, so tracked files (``config.yaml``, ``preprocess.py``, ``makeDoc.txt``,
  ``.gitignore``) are *never* pushed — they reach the
  server through ``git pull``. The old ``-av`` copied everything, dirtying the
  server's git tree and breaking the next ``git pull`` (§1.2a).
- **Group-write is preserved.** The remote dataset dir is created (if missing)
  with ``mkdir -p`` and ``chmod 2775`` gated on ``[ -O ... ]`` (so a second
  wrangler never fails on a directory owned by someone else), rsync runs with
  ``--perms --chmod=Dg+rws,Fg+rw,Fo+r`` (preserving nested subdirectories via
  default ``--relative`` with ``--files-from``), and a post-transfer
  ``-user "$(id -un)"`` repair sweep fixes any files/dirs when a client rsync
  such as macOS openrsync ignores ``--chmod``.

Reuses ``pull_data``'s rsync transport/streaming helpers — this is the same
``/hive``-over-``hgwdev`` plumbing, just running in the opposite direction.
"""

from __future__ import annotations

import shlex
import subprocess
import tempfile
from pathlib import Path

import click
import yaml

from processing.deploy import INSTANCE_PATHS
from processing.pull_data import (
    EXCLUDES,
    _local_datasets_dir,
    _rsync_one,
    _rsync_transport,
    _ssh_prefix,
    _transfer_bar,
)


def _gitignored_files(dataset_dir: Path) -> list[str]:
    """Return the gitignored files under *dataset_dir*, relative to it.

    ``git ls-files`` run with cwd inside the dataset dir scopes to that dir and
    emits dir-relative paths, so the result feeds straight into rsync
    ``--files-from`` against a source of ``dataset_dir/``. Tracked files
    (config.yaml, preprocess.py, …) are excluded by construction.
    """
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


def _config_deploy_to(dataset_dir: Path) -> list[str] | None:
    """The dataset's declared `deployTo` list, or None if unreadable (#225).

    Read straight from the config.yaml rather than through processing.config so
    push-data keeps working without SSPSYGENE_* env vars set — it is a plain
    rsync wrapper, not a DB command.
    """
    cfg = dataset_dir / "config.yaml"
    if not cfg.is_file():
        return None
    try:
        with open(cfg) as f:
            loaded = yaml.safe_load(f)
    except (yaml.YAMLError, OSError):
        return None
    if not isinstance(loaded, dict):
        return None
    deploy_to = loaded.get("deployTo")
    return deploy_to if isinstance(deploy_to, list) else None


def _assert_dataset_allowed(dataset_dir: Path, name: str, instance: str) -> None:
    """Refuse to push a dataset's inputs to an instance it isn't cleared for.

    Cheap and high-value: it catches an operator shipping embargoed *inputs*
    into prod's tree, which is a disclosure even if `load-db` on that tree
    would never pick them up.
    """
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


def _config_in_paths(dataset_dir: Path) -> list[str]:
    """Return every ``in_path`` declared in the dataset's config.yaml.

    ``in_path`` is interpreted relative to the dir containing config.yaml (see
    config.py), so the returned values are dataset-dir-relative. Returns an
    empty list when there's no config.yaml or it can't be parsed — this is only
    used to *warn*, never to fail the push.
    """
    cfg = dataset_dir / "config.yaml"
    if not cfg.is_file():
        return []
    try:
        with open(cfg) as f:
            loaded = yaml.safe_load(f)
    except (yaml.YAMLError, OSError):
        return []
    if not isinstance(loaded, dict):
        return []
    in_paths: list[str] = []
    for table in loaded.get("tables", []) or []:
        if isinstance(table, dict) and table.get("in_path"):
            in_paths.append(str(table["in_path"]))
    return in_paths


def _remote_files(host: str, remote_dataset_dir: str) -> set[str]:
    """List files present under *remote_dataset_dir*, relative to it.

    Returns an empty set if the dir doesn't exist yet (fresh dataset). Used only
    to decide whether to warn about a missing ``in_path`` file, so a failure
    here is non-fatal.
    """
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
    local_datasets, root = _local_datasets_dir()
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

    # Validate + list every dataset's files up front (#225 checks fail loudly
    # before anything transfers), so the sizing pass below — and the one bar
    # for the whole push — can see the complete picture across all of them.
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

    # Sizes are free on this side — we already hold the file list. rsync skips
    # files the server already has, so this is an upper bound and the bar can
    # finish short; it's `leave=False`, so it disappears rather than lingering
    # as a wrong number.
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

            # Feed the explicit file list through --files-from against
            # ``dataset_dir/``. Without --no-relative, rsync preserves nested
            # subdirectories under dataset_dir/ (e.g. behavior/*.csv) without
            # touching shared parent directories outside it. --chmod sets
            # group-write on GNU rsync, and _repair_remote_perms fixes up
            # anything left non-group-writable (e.g. from macOS openrsync).
            with tempfile.NamedTemporaryFile(
                "w", suffix=".files-from", delete=True
            ) as tf:
                tf.write("\n".join(files) + "\n")
                tf.flush()
                cmd = [
                    "rsync",
                    "-a",
                    "--out-format=%n",
                    "--perms",
                    "--chmod=Dg+rws,Fg+rw,Fo+r",
                    f"--files-from={tf.name}",
                    "-e",
                    transport,
                ]
                for pat in EXCLUDES:
                    cmd += ["--exclude", pat]
                if dry_run:
                    cmd.append("-n")
                cmd += [
                    f"{dataset_dir}/",
                    f"{rsync_host}:{remote_dataset_dir}/",
                ]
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
    """Warn about any config.yaml ``in_path`` absent both locally and remotely.

    A missing in_path means ``load-db`` on the server will fail on that file, so
    surfacing it at push time (rather than at deploy time) saves a round trip.
    The remote listing is fetched lazily — only when an in_path is missing
    locally — so the common (everything-present) case costs no extra SSH.
    """
    missing_local = [
        rel for rel in _config_in_paths(dataset_dir) if not (dataset_dir / rel).exists()
    ]
    if not missing_local:
        return
    remote_files = _remote_files(host, remote_dataset_dir)
    for rel in missing_local:
        # remote_files is relative to the remote dataset dir; in_path may
        # include subdirs, compare as-is.
        if rel in remote_files:
            continue
        click.secho(
            f"        ! in_path '{rel}' is absent both locally and on "
            f"{host}:{remote_dataset_dir} — load-db will fail on it until it's "
            "produced (preprocess.py) or pushed.",
            fg="yellow",
        )
