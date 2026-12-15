"""Database build, meta-analysis, overview-matrix, and subsetting CLI commands."""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

import click

from processing.atomic_publish import BuildLockError, atomic_publish
from processing.click.common import cli, echo_sspsygene_env
from processing.config import get_sspsygene_config
from processing.file_perms import mkdir_group_writable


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
    echo_sspsygene_env("start")
    try:
        from processing import sq_load

        config = get_sspsygene_config(dataset=dataset)
        mkdir_group_writable(config.out_db.parent)
        if export_only:
            from processing import exports as exports_mod

            if not config.out_db.exists():
                click.echo(
                    f"Error: --export-only requires an existing DB at "
                    f"{config.out_db}; run `sspsygene load-db` first.",
                    err=True,
                )
                sys.exit(1)
            with atomic_publish(config.out_db) as pub:
                staging = pub.staging
                staged_exports = exports_mod.staging_exports_path(config.exports_dir)
                try:
                    shutil.copyfile(config.out_db, staging)
                    exports_mod.write_exports(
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
                    prev_exports = exports_mod.swap_exports_dir(
                        staged_exports, config.exports_dir, keep_prev=True
                    )
                    try:
                        pub.publish(swap_fn=sq_load._checkpoint_and_swap)
                    except BaseException:
                        exports_mod.restore_exports_dir(
                            config.exports_dir, prev_exports
                        )
                        raise
                    if prev_exports is not None:
                        exports_mod._rmtree_if_exists(prev_exports)
                except BaseException:
                    exports_mod._rmtree_if_exists(staged_exports)
                    raise
            click.echo(
                click.style(
                    f"Wrote static exports to {config.exports_dir} and metadata into {config.out_db}",
                    fg="green",
                    bold=True,
                )
            )
            echo_sspsygene_env("end")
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
        sq_load.load_db(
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
        echo_sspsygene_env("end")
    except (ValueError, BuildLockError) as e:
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
    from processing import sq_load

    echo_sspsygene_env("start")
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
        sq_load.run_meta_analysis(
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
        echo_sspsygene_env("end")
    except (ValueError, BuildLockError) as e:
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
    from processing import sq_load

    echo_sspsygene_env("start")
    try:
        config = get_sspsygene_config()
        sq_load.run_overview_matrix(
            config.out_db,
            config.overview_all_db if all_destinations else config.overview_db,
            no_index=no_index,
            min_groups=min_sig_groups,
            panel_gene_list=config.sspsygene_gene_list,
            all_destinations=all_destinations,
        )
        echo_sspsygene_env("end")
    except (ValueError, BuildLockError) as e:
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
    from processing import subset_db as subset_mod
    from processing.destination_guard import DestinationGuardError

    destination = destination.lower()
    echo_sspsygene_env("start")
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
        subset_mod.subset_db(
            source,
            target,
            destination,
            verify=not no_verify,
            config_root=root if root and root.exists() else None,
            source_exports_dir=source_exports_dir,
            exports_dir=exports_dir,
        )
        click.secho(f"Wrote {destination} subset to {target}", fg="green")
        echo_sspsygene_env("end")
    except (subset_mod.SubsetError, DestinationGuardError) as e:
        click.echo(f"{e}", err=True)
        sys.exit(1)
    except (ValueError, BuildLockError) as e:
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
@click.option(
    "--staged-derived",
    "staged_derived",
    multiple=True,
    help="Derived DB kind ('meta', 'overview') or 'kind=path' staged by this "
    "promotion run. Only kinds listed here are inspected at their staged "
    "path; others are checked at their live path.",
)
def verify_destination_command(
    db: Path,
    destination: str,
    config_root: Path | None,
    exports_dir: Path | None,
    staged_derived: tuple[str, ...],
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
    from processing import destination_guard as guard_mod

    destination = destination.lower()
    root = config_root
    if root is None:
        try:
            root = get_sspsygene_config().base_dir / "datasets"
        except ValueError:
            root = None
    parsed_staged: dict[str, Path] | set[str] | None = None
    if staged_derived:
        if any("=" in entry for entry in staged_derived):
            parsed_map: dict[str, Path] = {}
            for entry in staged_derived:
                if "=" in entry:
                    kind, path_str = entry.split("=", 1)
                    parsed_map[kind.strip()] = Path(path_str)
                else:
                    kind = entry.strip()
                    live = db.with_suffix("") if db.suffix == ".new" else db
                    live_derived = live.with_name(f"{live.stem}-{kind}{live.suffix}")
                    parsed_map[kind] = live_derived.with_name(live_derived.name + ".new")
            parsed_staged = parsed_map
        else:
            parsed_staged = {entry.strip() for entry in staged_derived if entry.strip()}
    try:
        verify_kwargs: dict[str, object] = {
            "config_root": root if root and root.exists() else None,
            "exports_dir": exports_dir,
        }
        if parsed_staged is not None:
            verify_kwargs["staged_derived"] = parsed_staged
        guard_mod.verify_destination(
            db,
            destination,
            **verify_kwargs,  # type: ignore[arg-type]
        )
    except guard_mod.DestinationGuardError as e:
        click.secho(f"{e}", fg="red", bold=True, err=True)
        sys.exit(1)
    click.secho(
        f"OK: {db} is valid for destination {destination!r}.", fg="green"
    )


@cli.command()
def load_gene_descriptions() -> None:
    """Parse NCBI gene_info.gz into a standalone gene_descriptions.db."""
    from processing import gene_descriptions as gd_mod

    config = get_sspsygene_config()
    gd_mod.build_descriptions_db(config.base_dir)
