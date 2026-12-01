"""Local preprocessing and data-sync (pull-data / push-data) CLI commands."""

from __future__ import annotations

import click

from processing.click.common import cli


@cli.command(name="preprocess")
@click.option(
    "--dataset",
    type=str,
    default=None,
    help="Run only this dataset's preprocess.py (e.g. 'satterstrom-2020').",
)
@click.option(
    "--all",
    "run_all",
    is_flag=True,
    default=False,
    help="Run preprocess.py for every dataset that has one, not just those "
    "missing an in_path file.",
)
@click.option(
    "--max-workers",
    type=int,
    default=8,
    show_default=True,
    help="Number of preprocess.py scripts to run in parallel.",
)
@click.option(
    "--dry-run",
    is_flag=True,
    default=False,
    help="List which datasets would be preprocessed without running them.",
)
def preprocess(
    dataset: str | None,
    run_all: bool,
    max_workers: int,
    dry_run: bool,
) -> None:
    """Run dataset preprocess.py scripts locally to regenerate data files.

    The cleaned <table>.tsv/.csv outputs that in_path points at are gitignored
    and produced by preprocess.py from the raw download. After `sspsygene
    pull-data` pulls the raw inputs, this regenerates the cleaned outputs the
    server never persisted. Defaults to only datasets missing an in_path file.
    """
    from processing import preprocess_local as pp_mod

    pp_mod.run_local_preprocess(
        dataset=dataset,
        run_all=run_all,
        dry_run=dry_run,
        max_workers=max_workers,
    )


@cli.command(name="pull-data")
@click.option(
    "--dataset",
    type=str,
    default=None,
    help="Sync only this dataset directory (e.g. 'satterstrom-2020'). "
    "Default: every local dataset directory.",
)
@click.option(
    "--instance",
    type=click.Choice(["dev", "int", "prod"], case_sensitive=False),
    default="dev",
    show_default=True,
    help="Reference instance to pull data files from. dev is effectively a "
    "superset of int and prod, so it's the right default.",
)
@click.option(
    "--host",
    type=str,
    default="hgwdev",
    show_default=True,
    help="SSH host used to read the instance's /hive tree. hgwdev is directly "
    "reachable and sees every instance's tree; pass 'psygene' to proxy-jump.",
)
@click.option(
    "--overwrite",
    is_flag=True,
    default=False,
    help="Also refresh files that already exist locally (rsync by size/mtime). "
    "Default is missing-files-only (never clobbers local edits).",
)
@click.option(
    "--shared/--no-shared",
    default=True,
    show_default=True,
    help="Also pull the shared/global gene-reference inputs (homology, HGNC, "
    "MGI, …) that load-db needs, not just per-dataset files. These live in "
    "data/homology/ and are gitignored, so a fresh checkout lacks them.",
)
@click.option(
    "--dry-run",
    is_flag=True,
    default=False,
    help="Show what would be transferred without writing anything.",
)
def pull_data(
    dataset: str | None,
    instance: str,
    host: str,
    overwrite: bool,
    shared: bool,
    dry_run: bool,
) -> None:
    """Sync gitignored data files from a reference instance (default: dev).

    Two kinds of inputs load-db needs aren't in git, so a fresh checkout is
    missing them:

    \b
    - Per-dataset data: raw downloads + cleaned <table>.tsv outputs.
    - Shared/global gene-reference inputs: the homology tables under
      data/homology/ (HGNC, MGI, Alliance, …) listed in config.json's
      gene_map_files.

    This rsyncs the missing files (both kinds, unless --no-shared) down from
    dev without overwriting anything that already exists locally.
    """
    from processing import pull_data as pull_mod

    pull_mod.run_pull_data(
        dataset=dataset,
        instance=instance.lower(),
        host=host,
        overwrite=overwrite,
        dry_run=dry_run,
        shared=shared,
    )


@cli.command(name="push-data")
@click.argument("datasets", nargs=-1, required=True)
@click.option(
    "--instance",
    type=click.Choice(["dev", "int", "prod"], case_sensitive=False),
    default="dev",
    show_default=True,
    help="Server instance to push the data files to.",
)
@click.option(
    "--host",
    type=str,
    default="hgwdev",
    show_default=True,
    help="SSH host used to write the instance's /hive tree. hgwdev is directly "
    "reachable and sees every instance's tree; pass 'psygene' to proxy-jump.",
)
@click.option(
    "--dry-run",
    is_flag=True,
    default=False,
    help="Show what would be transferred without writing anything.",
)
def push_data(
    datasets: tuple[str, ...],
    instance: str,
    host: str,
    dry_run: bool,
) -> None:
    """Push gitignored data files of named DATASETS up to a server instance.

    The push-direction mirror of `pull-data`. Pushes only the gitignored data
    payloads (raw downloads + cleaned <table>.tsv outputs) — never tracked files
    like config.yaml/preprocess.py, which reach the server via `git pull`, so
    the server's git tree stays clean. Creates the remote dataset dir if missing
    and preserves group-write so the next wrangler can overwrite.

    At least one dataset name is required — there is no implicit "all":

        sspsygene push-data satterstrom-2020 --instance dev
        sspsygene push-data sfari psychscreen --instance int
    """
    from processing import push_data as push_mod

    push_mod.run_push_data(
        datasets=datasets,
        instance=instance.lower(),
        host=host,
        dry_run=dry_run,
    )
