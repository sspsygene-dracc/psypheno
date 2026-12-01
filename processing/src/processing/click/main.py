import json
import logging
import os
import sys
import shutil
from pathlib import Path

import click

from processing.click.full_help_group import FullHelpGroup
from processing.config import get_sspsygene_config
from processing.file_perms import mkdir_group_writable
from processing.run_llm_search import (
    DEFAULT_MAX_BUDGET,
    DEFAULT_MAX_WORKERS,
    DEFAULT_MODEL,
    DEFAULT_TIMEOUT,
    VALID_MODELS,
    run_pipeline,
)


@click.group(
    cls=FullHelpGroup,
    context_settings={"max_content_width": shutil.get_terminal_size().columns - 10},
)
@click.option(
    "--log-level",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]),
    default="INFO",
)
@click.option("--log-file", type=str, default=None)
def cli(
    log_level: str,
    log_file: str | None,
) -> None:
    """SSPsyGene Website Data Processing"""
    # Plain-message format keeps the INFO chatter readable; WARNINGs and
    # ERRORs are styled inline by the call site (click.style) so the
    # absence of a level prefix doesn't lose them visually.
    fmt = "%(message)s"
    if log_file:
        logging.basicConfig(filename=log_file, level=log_level, format=fmt)
    else:
        logging.basicConfig(level=log_level, stream=sys.stdout, format=fmt)


def _echo_sspsygene_env(label: str) -> None:
    """Print the SSPSYGENE_* environment variables that steer DB reads/writes,
    so operators always know exactly which paths a command is working with.
    Called at the start and end of every DB-touching command. Never raises —
    an unset variable is shown as "(unset)" (the command itself errors later
    with a clear message if the variable is actually required)."""
    names = (
        "SSPSYGENE_DATA_DIR",
        "SSPSYGENE_CONFIG_JSON",
        "SSPSYGENE_DATA_DB",
        "SSPSYGENE_EXPORTS_DIR",
        "SSPSYGENE_META_DB",
        "SSPSYGENE_OVERVIEW_DB",
    )
    # Suffixes for the sibling-DB defaults shown when the override is unset.
    sibling_suffixes = {
        "SSPSYGENE_META_DB": "-meta",
        "SSPSYGENE_OVERVIEW_DB": "-overview",
    }
    click.secho(f"── SSPSYGENE environment ({label}) ──", fg="cyan")
    for name in names:
        value = os.environ.get(name)
        if value:
            click.secho(f"  {name}={value}", fg="cyan")
        elif name == "SSPSYGENE_EXPORTS_DIR":
            data_db = os.environ.get("SSPSYGENE_DATA_DB")
            if data_db:
                default_exports = Path(data_db).parent / "exports"
                click.secho(f"  {name}=(unset → {default_exports})", fg="cyan")
            else:
                click.secho(f"  {name}=(unset)", fg="cyan")
        elif name in sibling_suffixes:
            # No override — this DB defaults to a sibling of the dataset DB;
            # show the resolved path so it isn't a mystery.
            data_db = os.environ.get("SSPSYGENE_DATA_DB")
            if data_db:
                sibling = Path(data_db)
                sibling = sibling.with_name(
                    f"{sibling.stem}{sibling_suffixes[name]}{sibling.suffix}"
                )
                click.secho(f"  {name}=(unset → {sibling})", fg="cyan")
            else:
                click.secho(f"  {name}=(unset)", fg="cyan")
        else:
            click.secho(f"  {name}=(unset)", fg="yellow")


@cli.command()
@click.option(
    "--dataset",
    type=str,
    default=None,
    help="Load only this dataset directory (e.g. 'mouse-cortex-perturb-4tf'). "
    "If omitted, all datasets are loaded.",
)
@click.option(
    "--skip-missing-datasets",
    is_flag=True,
    default=False,
    help="Skip tables whose input files are missing instead of failing.",
)
@click.option(
    "--no-index",
    is_flag=True,
    default=False,
    help="Skip creating SQLite indexes. Speeds up loading for test purposes.",
)
@click.option(
    "--skip-gene-descriptions",
    is_flag=True,
    default=False,
    help="Skip copying gene descriptions into the database.",
)
@click.option(
    "--export-only",
    is_flag=True,
    default=False,
    help="Skip the DB rebuild and only regenerate the static download files "
    "and `export_files` metadata for the existing out_db. Useful while "
    "iterating on the export step.",
)
@click.option(
    "--test",
    "test_mode",
    is_flag=True,
    default=False,
    help="Restrict each dataset to rows whose gene columns all intersect the "
    "bundled top-genes fixture (processing/src/processing/test_fixture_genes.json), "
    "then cap each unique gene-key combo to 200 rows. Fast end-to-end smoke "
    "tests. Orthogonal to --no-index.",
)
def load_db(
    dataset: str | None,
    skip_missing_datasets: bool,
    no_index: bool,
    skip_gene_descriptions: bool,
    export_only: bool,
    test_mode: bool,
) -> None:
    """Load the database"""
    _echo_sspsygene_env("start")
    try:
        from processing.sq_load import load_db

        config = get_sspsygene_config(dataset=dataset)
        mkdir_group_writable(config.out_db.parent)
        if export_only:
            from processing.exports import (
                _rmtree_if_exists,
                staging_exports_path,
                swap_exports_dir,
                write_exports,
            )
            from processing.sq_load import _checkpoint_and_swap, _staging_path

            if not config.out_db.exists():
                click.echo(
                    f"Error: --export-only requires an existing DB at "
                    f"{config.out_db}; run `sspsygene load-db` first.",
                    err=True,
                )
                sys.exit(1)
            staging = _staging_path(config.out_db)
            staged_exports = staging_exports_path(config.exports_dir)
            try:
                shutil.copyfile(config.out_db, staging)
                write_exports(
                    staging,
                    exports_dir=staged_exports,
                    prev_exports_dir=(
                        config.exports_dir
                        if config.exports_dir.is_dir()
                        and not config.exports_dir.is_symlink()
                        else None
                    ),
                    prev_db_path=config.out_db,
                    swap=False,
                )
                _checkpoint_and_swap(staging, config.out_db)
                swap_exports_dir(staged_exports, config.exports_dir)
            except BaseException:
                for p in (
                    staging,
                    staging.with_name(staging.name + "-wal"),
                    staging.with_name(staging.name + "-shm"),
                ):
                    p.unlink(missing_ok=True)
                _rmtree_if_exists(staged_exports)
                raise
            click.echo(
                click.style(
                    f"Wrote static exports to {config.exports_dir} and metadata into {config.out_db}",
                    fg="green",
                    bold=True,
                )
            )
            _echo_sspsygene_env("end")
            return
        test_central_gene_ids: set[int] | None = None
        if test_mode:
            fixture_path = (
                Path(__file__).resolve().parent.parent / "test_fixture_genes.json"
            )
            test_central_gene_ids = set(
                json.loads(fixture_path.read_text())["central_gene_ids"]
            )
            click.echo(
                f"--test: filtering to {len(test_central_gene_ids)} central genes "
                f"from {fixture_path.name}"
            )
        load_db(
            config.out_db,
            config.tables_config.tables,
            assay_types=config.global_config.get("assayTypes", {}),
            condition_types=config.global_config.get("conditionTypes", {}),
            organism_types=config.global_config.get("organismTypes", {}),
            modalities=config.global_config.get("modalities", []),
            column_header_tokens=config.global_config.get("columnHeaderTokens", {}),
            skip_missing=skip_missing_datasets,
            no_index=no_index,
            data_dir=config.base_dir,
            skip_gene_descriptions=skip_gene_descriptions,
            test_central_gene_ids=test_central_gene_ids,
            link_only_publications=config.tables_config.link_only,
            exports_dir=config.exports_dir,
        )
        _echo_sspsygene_env("end")
    except ValueError as e:
        click.echo(f"Error: {e}", err=True)
        sys.exit(1)


@cli.command(name="meta-analysis")
@click.option(
    "--no-index",
    is_flag=True,
    default=False,
    help="Skip creating SQLite indexes on the per-group combined-pvalue "
    "tables. Speeds up the build for test purposes.",
)
@click.option(
    "--no-r-cache",
    is_flag=True,
    default=False,
    help="Bypass the R meta-analysis result cache (processing/r-cache/). "
    "Forces every R job to re-run; useful when iterating on the R script "
    "before its bytes change. Implies --force.",
)
@click.option(
    "--force",
    is_flag=True,
    default=False,
    help="Rebuild even when the meta-analysis inputs are unchanged. By "
    "default an existing meta DB whose recorded input fingerprint matches the "
    "current dataset DB is only re-stamped with the new build UUID.",
)
def meta_analysis(no_index: bool, no_r_cache: bool, force: bool) -> None:
    """Compute the combined-p-value meta-analysis into sspsygene-meta.db.

    Reads the already-built dataset DB (sspsygene.db) and writes a separate
    meta DB on its own cadence (issue #176). The combination is restricted to
    the assay types listed under `metaAnalysisAssays` in globals.yaml — the
    differential-expression assays whose p-values are comparable (issue #187).
    Run `sspsygene load-db` first if the dataset DB doesn't exist yet.

    Skips the computation when its inputs are unchanged (same per-table
    content hashes, assay list, gene identities, reference files and code):
    the existing meta DB is then just re-stamped for the new dataset build.
    Pass --force to always rebuild."""
    from processing.sq_load import run_meta_analysis

    _echo_sspsygene_env("start")
    try:
        config = get_sspsygene_config()
        meta_assays = config.global_config.get("metaAnalysisAssays")
        deg_assays = set(meta_assays) if meta_assays else None
        if deg_assays:
            click.echo(
                f"Meta-analysis assays (from globals.yaml): {sorted(deg_assays)}"
            )
        else:
            click.echo(
                "No metaAnalysisAssays configured — combining ALL p-value "
                "tables (legacy behavior).",
                err=True,
            )
        run_meta_analysis(
            config.out_db,
            config.meta_db,
            hgnc_path=config.gene_map_config.hgnc_file,
            no_index=no_index,
            nimh_csv_path=config.gene_map_config.nimh_gene_list_file,
            tf_list_path=config.gene_map_config.tf_list_file,
            use_r_cache=not no_r_cache,
            deg_assays=deg_assays,
            force=force or no_r_cache,
        )
        _echo_sspsygene_env("end")
    except ValueError as e:
        click.echo(f"Error: {e}", err=True)
        sys.exit(1)


@cli.command(name="overview-matrix")
@click.option(
    "--no-index",
    is_flag=True,
    default=False,
    help="Skip creating the SQLite index on the expanded-columns table. "
    "Speeds up the build for test purposes.",
)
@click.option(
    "--min-sig-groups",
    type=int,
    default=2,
    show_default=True,
    help="Eligibility floor for the overview matrix's expanded columns (#222): a "
    "measured target gene becomes a sub-column only when it is FDR-significant "
    "across at least this many distinct perturbed groups (CNV regions for the "
    "organoid table, perturbed genes elsewhere). Independently, only the top "
    "~200 most-convergent columns per dataset are materialized; the web app "
    "serves the top K (columns per dataset) the user picks.",
)
@click.option(
    "--all-destinations",
    is_flag=True,
    default=False,
    help="Include every flagged table, not only those whose deployTo names "
    "prod, and write sspsygene-overview-all.db instead of "
    "sspsygene-overview.db (#241). This is dev's preview matrix; dev's web app "
    "serves it when present. int and prod always use the prod-only file.",
)
def overview_matrix(
    no_index: bool, min_sig_groups: int, all_destinations: bool
) -> None:
    """Materialize the collated overview matrix into sspsygene-overview.db.

    Reads the already-built dataset DB (sspsygene.db) and writes a separate
    overview DB on its own cadence — the same independent-file pattern as the
    meta-analysis (#176). The web app ATTACHes it and serves /api/collated-matrix
    as a cheap read. Run `sspsygene load-db` first if the dataset DB doesn't
    exist yet."""
    from processing.sq_load import run_overview_matrix

    _echo_sspsygene_env("start")
    try:
        config = get_sspsygene_config()
        run_overview_matrix(
            config.out_db,
            config.overview_all_db if all_destinations else config.overview_db,
            no_index=no_index,
            min_groups=min_sig_groups,
            panel_gene_list=config.sspsygene_gene_list,
            all_destinations=all_destinations,
        )
        _echo_sspsygene_env("end")
    except ValueError as e:
        click.echo(f"Error: {e}", err=True)
        sys.exit(1)


@cli.command(name="subset-db")
@click.option(
    "--destination",
    type=click.Choice(["int", "prod"], case_sensitive=False),
    required=True,
    help="Which instance to build the subset for. Only datasets whose "
    "`deployTo` names this instance are included.",
)
@click.option(
    "--from",
    "from_db",
    type=click.Path(exists=True, dir_okay=False, path_type=Path),
    default=None,
    help="Source dataset DB (the dev superset). Defaults to SSPSYGENE_DATA_DB.",
)
@click.option(
    "--to",
    "to_db",
    type=click.Path(dir_okay=False, path_type=Path),
    default=None,
    help="Output path. Defaults to a `-<destination>` sibling of the source, "
    "e.g. sspsygene.db -> sspsygene-prod.db.",
)
@click.option(
    "--config-root",
    type=click.Path(exists=True, file_okay=False, path_type=Path),
    default=None,
    help="Dataset config directory used to cross-check the DB's own labels. "
    "Defaults to <SSPSYGENE_DATA_DIR>/datasets.",
)
@click.option(
    "--source-exports-dir",
    type=click.Path(file_okay=False, path_type=Path),
    default=None,
    help="Source static exports directory to hardlink allowed tables from.",
)
@click.option(
    "--exports-dir",
    type=click.Path(file_okay=False, path_type=Path),
    default=None,
    help="Destination static exports directory for the subset.",
)
@click.option(
    "--no-verify",
    is_flag=True,
    default=False,
    help="Skip the destination check. For debugging only — never for a build "
    "that will be promoted.",
)
def subset_db_command(
    destination: str,
    from_db: Path | None,
    to_db: Path | None,
    config_root: Path | None,
    source_exports_dir: Path | None,
    exports_dir: Path | None,
    no_verify: bool,
) -> None:
    """Derive an int/prod dataset DB from the dev superset (#225).

    The dataset DB is built once, on dev, with every dataset in it. This
    produces the file a promotion copies: a fresh DB containing only the
    datasets whose `deployTo` names the destination.

    \b
    Fail-closed by construction — it creates an empty DB and copies in only
    what the labels allow, rather than copying the superset and deleting.
    It never re-reads raw data or re-runs gene resolution; central_gene and
    the synonym tables are recomputed from `central_gene_usage`.

    \b
        sspsygene subset-db --destination prod
        sspsygene subset-db --destination int --from dev.db --to int.db
    """
    from processing.destination_guard import DestinationGuardError
    from processing.subset_db import SubsetError, subset_db

    destination = destination.lower()
    _echo_sspsygene_env("start")
    try:
        # Only load the config for values the caller didn't supply. With
        # --from/--to/--config-root all given (how the promote path invokes
        # it) this needs no SSPSYGENE_* environment at all, and must not fail
        # on some unrelated dataset's config.
        source, target, root = from_db, to_db, config_root
        if source is None or root is None:
            config = get_sspsygene_config()
            source = source or config.out_db
            root = root or (config.base_dir / "datasets")
        if target is None:
            target = source.with_name(
                f"{source.stem}-{destination}{source.suffix}"
            )
        subset_db(
            source,
            target,
            destination,
            verify=not no_verify,
            config_root=root if root and root.exists() else None,
            source_exports_dir=source_exports_dir,
            exports_dir=exports_dir,
        )
        click.secho(f"Wrote {destination} subset to {target}", fg="green")
        _echo_sspsygene_env("end")
    except (SubsetError, DestinationGuardError) as e:
        click.echo(f"{e}", err=True)
        sys.exit(1)
    except ValueError as e:
        click.echo(f"Error: {e}", err=True)
        sys.exit(1)


@cli.command(name="verify-destination")
@click.argument(
    "db", type=click.Path(exists=True, dir_okay=False, path_type=Path)
)
@click.option(
    "--destination",
    type=click.Choice(["dev", "int", "prod"], case_sensitive=False),
    required=True,
    help="The instance this DB is (or is about to be) served on.",
)
@click.option(
    "--config-root",
    type=click.Path(exists=True, file_okay=False, path_type=Path),
    default=None,
    help="Dataset config directory whose `deployTo` lists are the source of "
    "truth. Defaults to <SSPSYGENE_DATA_DIR>/datasets. Without it the DB's "
    "own labels are used alone, which is a weaker check.",
)
@click.option(
    "--exports-dir",
    type=click.Path(file_okay=False, path_type=Path),
    default=None,
    help="Static exports directory to verify alongside the DB.",
)
def verify_destination_command(
    db: Path,
    destination: str,
    config_root: Path | None,
    exports_dir: Path | None,
) -> None:
    """Check that a DB contains exactly what its destination allows (#225).

    Answers: does this file contain anything belonging to a dataset that is not
    allowed on this instance? The allowed set is re-read from the checkout's
    data/datasets/*/config.yaml and cross-checked against the DB's own
    `dataset_destinations`, so this is an independent check rather than a
    restatement of the build that produced the file.

    \b
    The assertion is equality in both directions — no non-member data present,
    and no member data missing — and every place a table name can hide is
    swept, including the member list inside all-tables.zip. The `-meta` and
    `-overview` siblings, if present, are held to the prod-only rule on every
    instance.

    \b
    Exits non-zero on any finding. Safe to run at any time against a live
    instance's DB:

    \b
        sspsygene verify-destination /hive/.../data/db/sspsygene.db \\
            --destination prod
    """
    from processing.destination_guard import (
        DestinationGuardError,
        verify_destination,
    )

    destination = destination.lower()
    root = config_root
    if root is None:
        try:
            root = get_sspsygene_config().base_dir / "datasets"
        except ValueError:
            root = None
    try:
        verify_destination(
            db,
            destination,
            config_root=root if root and root.exists() else None,
            exports_dir=exports_dir,
        )
    except DestinationGuardError as e:
        click.secho(f"{e}", fg="red", bold=True, err=True)
        sys.exit(1)
    click.secho(
        f"OK: {db} is valid for destination {destination!r}.", fg="green"
    )


@cli.command()
def load_gene_descriptions() -> None:
    """Parse NCBI gene_info.gz into a standalone gene_descriptions.db."""
    from processing.gene_descriptions import build_descriptions_db

    config = get_sspsygene_config()
    build_descriptions_db(config.base_dir)


@cli.command(name="run-llm-search")
@click.argument(
    "yaml_file", type=click.Path(exists=True, dir_okay=False, path_type=str)
)
@click.option(
    "--max-workers",
    type=int,
    default=DEFAULT_MAX_WORKERS,
    show_default=True,
    help="Maximum number of concurrent gene search agents.",
)
@click.option(
    "--model",
    type=str,
    default=DEFAULT_MODEL,
    show_default=True,
    help="Model to use (e.g. sonnet, opus).",
)
@click.option(
    "--max-budget",
    type=str,
    default=DEFAULT_MAX_BUDGET,
    show_default=True,
    help="Maximum budget in USD per agent run.",
)
@click.option(
    "--timeout",
    type=int,
    default=DEFAULT_TIMEOUT,
    show_default=True,
    help="Timeout per gene in seconds.",
)
@click.option(
    "--dry-run",
    is_flag=True,
    default=False,
    help="Resolve jobs and print queue/skip info without running agents.",
)
def run_llm_search(
    yaml_file: str,
    max_workers: int,
    model: str,
    max_budget: str,
    timeout: int,
    dry_run: bool,
) -> None:
    """Run parallel LLM gene searches from a YAML job file."""
    if model not in VALID_MODELS:
        valid_models = ", ".join(VALID_MODELS)
        raise click.ClickException(
            f"Invalid model '{model}'. Valid models: {valid_models}"
        )

    _echo_sspsygene_env("start")
    rc = run_pipeline(
        yaml_file=yaml_file,
        model=model,
        max_workers=max_workers,
        max_budget=max_budget,
        timeout=timeout,
        dry_run=dry_run,
    )
    _echo_sspsygene_env("end")
    if rc != 0:
        raise click.exceptions.Exit(rc)


@cli.command()
@click.option(
    "--load-db",
    is_flag=True,
    default=False,
    help="Run sspsygene load-db on each deployed site.",
)
@click.option(
    "--no-push",
    is_flag=True,
    default=False,
    help="Skip the local git push step.",
)
@click.option(
    "--allow-undeployed-commits",
    is_flag=True,
    default=False,
    help="Only matters when your branch doesn't push to the repository the "
    "servers pull from (sspsygene-dracc/psypheno): deploy that repository's "
    "main as-is even though HEAD has commits it doesn't. Those commits are NOT "
    "deployed; a warning is printed at the start and end of the run.",
)
@click.option(
    "--instances",
    type=str,
    default=None,
    help="Comma-separated subset of {dev, int, prod} to deploy to. Order in "
    "the list is ignored — instances are iterated in dev→int→prod order. "
    "Note: the three sites are independent (dev stages prod's public datasets; "
    "int is a parallel site for embargoed data) — this is not a staging chain. "
    "Default: all three.",
)
@click.option(
    "--build/--no-build",
    default=False,
    help="Run `npm install` + `npm run build` on each selected site. Default "
    "is off — wranglers running data/preprocess-only deploys never need this. "
    "Pass --build when JS/TS under web/ has changed. Implies --restart unless "
    "--no-restart is passed (the build mints a new Next.js build ID that "
    "invalidates the running service's served HTML).",
)
@click.option(
    "--restart/--no-restart",
    default=None,
    help="Restart web servers on psygene for the deployed instances after "
    "build/load-db (and before --run-tests, so e2e hits the new build). "
    "Default tracks --build: if you're building, you're restarting. Note "
    "the restart step uses kill-and-respawn against npm processes you own, "
    "so it only effectively bounces services whose systemd unit's User= "
    "matches the SSH'd user — currently `jbirgmei`. For other wranglers it "
    "silently no-ops; ask Johannes to restart, or `sudo systemctl restart "
    "sspsygene-dev` if you have sudo and don't mind the prompt.",
)
@click.option(
    "--preprocess",
    is_flag=True,
    default=False,
    help="Run each dataset's preprocess.py on every selected site before "
    "load-db. Independent of --load-db; running preprocess alone refreshes "
    "the processed CSVs without rebuilding the DB.",
)
@click.option(
    "--run-tests",
    is_flag=True,
    default=False,
    help="Run scripts/test.sh all on each selected site after build/load-db "
    "and (if --restart is set) restart, so the e2e tests hit the freshly "
    "deployed code. Includes the built-DB sanity check and playwright "
    "e2e against the deployed URL. Hard-aborts on first failure.",
)
@click.option(
    "--include-meta-analysis",
    is_flag=True,
    default=False,
    help="Also refresh the separate meta DB (sspsygene-meta.db) on each "
    "selected site after load-db (issue #176). Off by default: the dataset "
    "deploy and the meta-analysis are on independent cadences. Equivalent to "
    "running `sspsygene deploy-meta-analysis` on the same instances afterward.",
)
@click.option(
    "--include-overview-matrix",
    is_flag=True,
    default=False,
    help="Also rebuild the overview matrix (sspsygene-overview.db, #222) on "
    "each selected site after load-db — on dev including the all-destinations "
    "preview that dev's /matrix serves (#241). Off by default. Equivalent to "
    "running `sspsygene deploy-overview` on the same instances afterward.",
)
def deploy(
    load_db: bool,
    no_push: bool,
    instances: str | None,
    build: bool,
    restart: bool | None,
    preprocess: bool,
    run_tests: bool,
    include_meta_analysis: bool,
    include_overview_matrix: bool,
    allow_undeployed_commits: bool,
) -> None:
    """Deploy to production, dev, and internal sites on psygene."""
    from processing.deploy import run_deploy

    run_deploy(
        load_db=load_db,
        no_push=no_push,
        instances=instances,
        build=build,
        restart=restart,
        preprocess=preprocess,
        run_tests=run_tests,
        include_meta_analysis=include_meta_analysis,
        include_overview_matrix=include_overview_matrix,
        allow_undeployed_commits=allow_undeployed_commits,
    )


@cli.command(name="deploy-meta-analysis")
@click.option(
    "--no-push",
    is_flag=True,
    default=False,
    help="Skip the local git push step.",
)
@click.option(
    "--allow-undeployed-commits",
    is_flag=True,
    default=False,
    help="Only matters when your branch doesn't push to the repository the "
    "servers pull from (sspsygene-dracc/psypheno): deploy that repository's "
    "main as-is even though HEAD has commits it doesn't. Those commits are NOT "
    "deployed; a warning is printed at the start and end of the run.",
)
@click.option(
    "--instances",
    type=str,
    default=None,
    help="Comma-separated subset of {dev, int, prod} to refresh meta on. "
    "Default: all three. The three sites are independent — this refreshes "
    "each site's sspsygene-meta.db from that site's own sspsygene.db.",
)
@click.option(
    "--no-r-cache",
    is_flag=True,
    default=False,
    help="Bypass the R meta-analysis result cache on the server, forcing "
    "every R job to re-run.",
)
@click.option(
    "--force",
    is_flag=True,
    default=False,
    help="Rebuild each site's meta DB even when its inputs are unchanged "
    "(passes --force to `sspsygene meta-analysis`).",
)
def deploy_meta_analysis(
    no_push: bool,
    allow_undeployed_commits: bool,
    instances: str | None,
    no_r_cache: bool,
    force: bool,
) -> None:
    """Refresh sspsygene-meta.db on psygene sites (separate from `deploy`).

    Pushes + pulls code, then runs `sspsygene meta-analysis` on each selected
    site against that site's existing sspsygene.db. Does not rebuild datasets,
    build the web app, or restart services. Invoke on your own cadence when you
    want the combined-p-value rankings refreshed (issue #176)."""
    from processing.deploy import run_deploy_meta_analysis

    run_deploy_meta_analysis(
        no_push=no_push,
        instances=instances,
        no_r_cache=no_r_cache,
        allow_undeployed_commits=allow_undeployed_commits,
        force=force,
    )


@cli.command(name="deploy-overview")
@click.option(
    "--no-push",
    is_flag=True,
    default=False,
    help="Skip the local git push step.",
)
@click.option(
    "--allow-undeployed-commits",
    is_flag=True,
    default=False,
    help="Only matters when your branch doesn't push to the repository the "
    "servers pull from (sspsygene-dracc/psypheno): deploy that repository's "
    "main as-is even though HEAD has commits it doesn't. Those commits are NOT "
    "deployed; a warning is printed at the start and end of the run.",
)
@click.option(
    "--instances",
    type=str,
    default=None,
    help="Comma-separated subset of {dev, int, prod} to refresh the overview "
    "matrix on. Default: all three. The three sites are independent — this "
    "rebuilds each site's sspsygene-overview.db from that site's own "
    "sspsygene.db.",
)
@click.option(
    "--min-sig-groups",
    type=int,
    default=2,
    show_default=True,
    help="Eligibility floor for the expanded columns (see `overview-matrix`).",
)
def deploy_overview(
    no_push: bool,
    allow_undeployed_commits: bool,
    instances: str | None,
    min_sig_groups: int,
) -> None:
    """Refresh sspsygene-overview.db on psygene sites (separate from `deploy`).

    Pushes + pulls code, then runs `sspsygene overview-matrix` on each selected
    site against that site's existing sspsygene.db. Does not rebuild datasets,
    build the web app, or restart services — the web process auto-detects the
    new overview DB the same way it detects a rebuilt sspsygene.db. Multi-user
    safe (no systemd/kill interaction), mirroring `deploy-meta-analysis` (#222).

    On dev it also builds sspsygene-overview-all.db (`--all-destinations`, #241),
    the preview that includes dev- and int-only datasets; dev serves that one."""
    from processing.deploy import run_deploy_overview

    run_deploy_overview(
        no_push=no_push,
        instances=instances,
        min_sig_groups=min_sig_groups,
        allow_undeployed_commits=allow_undeployed_commits,
    )


_PROMOTE_OPTIONS = """\b
    Run it from a laptop (SSHes into psygene) or directly on hgwdev/psygene
    (--local, or auto-detected)."""


def _promote_options(fn):
    """Shared option stack for promote-dev-to-prod / promote-dev-to-int."""
    for decorator in reversed(
        [
            click.option(
                "--include-meta-analysis/--no-meta-analysis",
                "include_meta_analysis",
                default=True,
                help="Also copy dev's meta-analysis DB (sspsygene-meta.db) "
                "alongside the main dataset DB. On by default so the target's "
                "meta stays consistent with the promoted main DB. If dev's "
                "meta or overview DB is stale or missing relative to dev's "
                "main DB, it is rebuilt on dev first (slow: the meta-analysis "
                "runs R). With --no-meta-analysis the target keeps its "
                "current meta DB, and the destination check aborts the "
                "promotion if that one is stale.",
            ),
            click.option(
                "--local/--ssh",
                "local",
                default=None,
                help="Force running the promotion locally (on hgwdev/psygene) "
                "or over SSH (from a laptop, proxy-jumping through hgwdev). "
                "Default: auto-detect by whether the /hive trees are visible "
                "as local directories.",
            ),
            click.option(
                "--dry-run",
                is_flag=True,
                default=False,
                help="Print what would be built and copied without modifying "
                "any files.",
            ),
        ]
    ):
        fn = decorator(fn)
    return fn


@cli.command(name="promote-dev-to-prod")
@_promote_options
def promote_dev_to_prod(
    include_meta_analysis: bool,
    local: bool | None,
    dry_run: bool,
) -> None:
    """Derive int's and prod's DBs from dev's build and swap them in.

    Promotes int first, then prod: every dataset on prod is also on int, so
    publishing is one step. If int fails, prod is left untouched.

    dev is the only site that builds. This subsets dev's superset down to the
    datasets whose `deployTo` includes `prod` (#225), verifies the result
    before and after the swap, and copies it plus dev's `sspsygene-meta.db` and
    `sspsygene-overview.db` into prod's db dir. dev and prod share /hive, so
    it is a local `cp` + `mv` on the server — no cross-host rsync and no
    service restart (the web app re-opens on inode change).

    \b
    The meta and overview DBs are copied verbatim rather than subsetted: they
    are computed from prod-labelled inputs only, so the same bytes are correct
    on every instance.

    \b
    On any destination-check failure the promotion aborts, prod is left
    untouched, and the command exits non-zero. There is no --force.

    \b
        # from a laptop
        sspsygene promote-dev-to-prod
        # on hgwdev or psygene
        sspsygene promote-dev-to-prod --local
    """
    from processing.deploy import run_promote_dev_to_prod

    run_promote_dev_to_prod(
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
    )


@cli.command(name="promote-dev-to-int")
@_promote_options
def promote_dev_to_int(
    include_meta_analysis: bool,
    local: bool | None,
    dry_run: bool,
) -> None:
    """Derive int's DB from dev's build and swap it in (no rebuild on int).

    Updates int alone, e.g. for an embargoed dataset that must not go further;
    promote-dev-to-prod does this step too. Subsets to the datasets whose
    `deployTo` includes `int` (#225). int used to be neither a
    source nor a target — it built its own tree — which is why an embargoed
    dataset landing in dev could reach prod unnoticed. It is now a target of
    dev like prod is, with its dataset set declared in config rather than
    implied by which payloads someone rsynced. dev remains the only source.

    \b
        sspsygene promote-dev-to-int
        sspsygene promote-dev-to-int --local
    """
    from processing.deploy import run_promote_dev_to_int

    run_promote_dev_to_int(
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
    )


@cli.command(name="restart")
@click.argument(
    "instances",
    nargs=-1,
    type=click.Choice(["dev", "int", "prod"], case_sensitive=False),
)
def restart(instances: tuple[str, ...]) -> None:
    """Restart web server(s) on psygene by killing them so systemd respawns.

    Run this DIRECTLY ON psygene. For each named instance it finds the
    `npm start --port NNNN` process, kills it (systemd auto-restarts the
    unit), and waits for the service to come back on localhost. Pass one or
    more of {dev, int, prod}:

        sspsygene restart prod
        sspsygene restart dev int

    This is the standalone equivalent of `sspsygene deploy --restart`'s
    restart step, minus the SSH (it's already local) and minus push/pull/
    build/load-db. Caveat: the systemd units run as jbirgmei, so `kill` only
    bounces a service when you run this as jbirgmei. As another user it finds
    no matching processes and no-ops; ask Johannes, or `sudo systemctl
    restart sspsygene{,-dev,-int}` if you have sudo.
    """
    from processing.deploy import INSTANCE_ORDER, run_restart

    if not instances:
        raise click.UsageError(
            "Specify at least one instance to restart: " + ", ".join(INSTANCE_ORDER)
        )
    requested = {i.lower() for i in instances}
    run_restart([i for i in INSTANCE_ORDER if i in requested])


@cli.command(name="e2e-deployed")
@click.argument(
    "instance", type=click.Choice(["dev", "int", "prod"], case_sensitive=False)
)
def e2e_deployed(instance: str) -> None:
    """Run playwright e2e tests locally against a deployed instance.

    Sets E2E_BASE_URL to the instance's public URL and delegates to
    scripts/test.sh e2e — playwright drives browsers from web/node_modules
    against the deployed site. No ssh, no rebuild, no DB rebuild.
    """
    import os
    import subprocess

    from processing.deploy import INSTANCE_E2E_URLS

    base_url = INSTANCE_E2E_URLS[instance.lower()]
    # main.py is at <repo>/processing/src/processing/click/main.py
    repo_root = Path(__file__).resolve().parents[4]
    test_sh = repo_root / "scripts" / "test.sh"
    if not test_sh.is_file():
        raise click.ClickException(f"scripts/test.sh not found at {test_sh}")

    click.echo(f">>> e2e against {base_url}")
    env = {**os.environ, "E2E_BASE_URL": base_url}
    rc = subprocess.run([str(test_sh), "e2e"], env=env).returncode
    if rc != 0:
        raise click.exceptions.Exit(rc)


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
    from processing.preprocess_local import run_local_preprocess

    run_local_preprocess(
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
    from processing.pull_data import run_pull_data

    run_pull_data(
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
    from processing.push_data import run_push_data

    run_push_data(
        datasets=datasets,
        instance=instance.lower(),
        host=host,
        dry_run=dry_run,
    )
