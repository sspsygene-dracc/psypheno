"""SQLite database build orchestrator and compatibility facade."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Any

import click

from processing.build_info import write_build_info
from processing.central_gene_table import get_central_gene_table
from processing.combined_pvalues.runner import (
    META_SCHEMA_VERSION,
    _write_meta_analysis_info,
    run_meta_analysis,
)
from processing.ensembl_symbol_table import compute_ensembl_to_symbol
from processing.exports import (
    _rmtree_if_exists,
    resolve_exports_dir,
    restore_exports_dir,
    staging_exports_path,
    swap_exports_dir,
    write_exports,
)
from processing.file_perms import mkdir_group_writable
from processing.gene_descriptions import copy_gene_descriptions
from processing.loaders import (
    create_indexes,
    create_nocase_indexes,
    load_assay_types,
    load_condition_types,
    load_data_tables,
    load_dataset_destinations,
    load_gene_tables,
    load_link_only_publications,
    load_llm_search_results,
    load_modalities,
    load_organism_types,
    validate_assay_keys,
)
from processing.new_sqlite3 import NewSqlite3
from processing.ops.db_swap import build_context, cleanup_staging
from processing.ops.db_swap import checkpoint_and_swap as _checkpoint_and_swap
from processing.ops.db_swap import staging_path as _staging_path
from processing.types.link_only_publication import LinkOnlyPublication
from processing.types.table_to_process_config import TableToProcessConfig

__all__ = [
    "META_SCHEMA_VERSION",
    "_checkpoint_and_swap",
    "_staging_path",
    "_write_meta_analysis_info",
    "create_indexes",
    "create_nocase_indexes",
    "get_central_gene_table",
    "load_assay_types",
    "load_condition_types",
    "load_data_tables",
    "load_dataset_destinations",
    "load_db",
    "load_gene_tables",
    "load_link_only_publications",
    "load_llm_search_results",
    "load_modalities",
    "load_organism_types",
    "run_meta_analysis",
    "run_overview_matrix",
    "swap_exports_dir",
    "validate_assay_keys",
    "write_exports",
]


def load_db(
    db_name: Path,
    table_configs: list[TableToProcessConfig],
    assay_types: dict[str, str] | None = None,
    condition_types: dict[str, str] | None = None,
    organism_types: dict[str, str] | None = None,
    modalities: list[dict[str, Any]] | None = None,
    column_header_tokens: dict[str, str] | None = None,
    skip_missing: bool = False,
    no_index: bool = False,
    data_dir: Path | None = None,
    skip_gene_descriptions: bool = False,
    test_central_gene_ids: set[int] | None = None,
    link_only_publications: list[LinkOnlyPublication] | None = None,
    exports_dir: Path | None = None,
) -> None:
    """Build the dataset SQLite DB (sspsygene.db) and atomically swap it in.

    As of issue #176 this does NOT compute the combined-p-value meta-analysis,
    and as of the #222 follow-up it does NOT materialize the overview matrix
    either. Both are separate, independent-cadence steps that read this DB and
    write their own files (`sspsygene meta-analysis` → sspsygene-meta.db;
    `sspsygene overview-matrix` → sspsygene-overview.db)."""
    logger = logging.getLogger(__name__)
    if assay_types:
        validate_assay_keys(table_configs, assay_types, modalities or [])
    mkdir_group_writable(db_name.parent)

    # Build a fresh DB at `{db_name}.new` and static downloads at
    # `{exports_dir}.new`, then atomically swap both into place so readers keep
    # serving the previous DB inode and export tree while we build.
    target_exports = resolve_exports_dir(db_name, exports_dir)
    staged_exports = staging_exports_path(target_exports)

    with build_context(db_name):
        staging = _staging_path(db_name)
        try:
            with NewSqlite3(staging, logger) as new_sqlite3:
                conn = new_sqlite3.conn
                load_data_tables(
                    conn,
                    table_configs,
                    skip_missing=skip_missing,
                    no_index=no_index,
                    test_central_gene_ids=test_central_gene_ids,
                    column_header_tokens=column_header_tokens,
                )
                # Must run after load_data_tables: membership is read back out of
                # `data_tables` so the two sets agree exactly even when a table was
                # skipped for a missing input file (#225).
                load_dataset_destinations(conn, table_configs, no_index=no_index)
                load_gene_tables(conn, no_index=no_index)
                compute_ensembl_to_symbol(conn, no_index=no_index)
                load_link_only_publications(conn, link_only_publications or [])
                load_assay_types(conn, assay_types or {})
                load_condition_types(conn, condition_types or {})
                load_organism_types(conn, organism_types or {})
                load_modalities(conn, modalities or [])
                # The overview matrix (#222) is derived purely from the tables built
                # above, but it is materialized into its own file by `sspsygene
                # overview-matrix` (see run_overview_matrix) rather than inline here, so
                # the main dataset DB stays lean and the matrix rebuilds on its own
                # cadence — the same separation as the meta-analysis (#176).
                if data_dir and not skip_gene_descriptions:
                    copy_gene_descriptions(conn, data_dir, no_index=no_index)
                if data_dir:
                    load_llm_search_results(conn, data_dir, no_index=no_index)
                # Identity of this build, carried by the meta / overview DBs derived
                # from it and preserved across promotion copies (#225).
                write_build_info(conn)

            # Build the static download files into `staged_exports` (reusing
            # unchanged TSVs / YAMLs / zip from `target_exports` via hardlinks)
            # and record lightweight metadata rows in `staging.export_files`.
            write_exports(
                staging,
                exports_dir=staged_exports,
                prev_exports_dir=(
                    target_exports
                    if target_exports.is_dir() and not target_exports.is_symlink()
                    else None
                ),
                prev_db_path=db_name if db_name.exists() else None,
                swap=False,
            )

            prev_exports = swap_exports_dir(
                staged_exports, target_exports, keep_prev=True
            )
            try:
                _checkpoint_and_swap(staging, db_name)
            except BaseException:
                restore_exports_dir(target_exports, prev_exports)
                raise
            if prev_exports is not None:
                _rmtree_if_exists(prev_exports)
        except BaseException:
            cleanup_staging(staging)
            _rmtree_if_exists(staged_exports)
            raise


def run_overview_matrix(
    main_db: Path,
    overview_db: Path,
    *,
    no_index: bool = False,
    min_groups: int = 2,
    panel_gene_list: Path | None = None,
    all_destinations: bool = False,
) -> None:
    """Materialize the collated overview matrix into a standalone DB (#222).

    Delegates to ``processing.overview_matrix.run_overview_matrix`` once
    available, with a local fallback until the overview package split lands."""
    import processing.overview_matrix as overview_matrix_mod

    delegate = getattr(overview_matrix_mod, "run_overview_matrix", None)
    if delegate is not None:
        delegate(
            main_db,
            overview_db,
            no_index=no_index,
            min_groups=min_groups,
            panel_gene_list=panel_gene_list,
            all_destinations=all_destinations,
        )
        return

    from processing.overview_matrix import (
        load_panel_symbols,
        materialize_overview_matrix,
        resolve_panel_gene_ids,
    )

    logger = logging.getLogger(__name__)
    if not main_db.exists():
        raise ValueError(
            f"Dataset DB not found at {main_db}; run `sspsygene load-db` first."
        )
    if panel_gene_list is None or not panel_gene_list.exists():
        raise ValueError(
            f"SSPsyGene gene list not found at {panel_gene_list}. The overview "
            "matrix restricts its rows to the consortium panel and will not "
            "build without it."
        )
    mkdir_group_writable(overview_db.parent)
    with build_context(overview_db):
        staging = _staging_path(overview_db)
        try:
            with NewSqlite3(staging, logger) as new_sqlite3:
                conn = new_sqlite3.conn
                # ATTACH the dataset DB read-only so the build reads its tables without
                # ever locking or mutating the file the web app serves. URI attach is
                # honored because NewSqlite3 opens the connection with uri=True.
                conn.execute(
                    "ATTACH DATABASE ? AS src",
                    (f"{main_db.resolve().as_uri()}?mode=ro",),
                )
                panel_symbols = load_panel_symbols(panel_gene_list)
                panel_gene_ids = resolve_panel_gene_ids(conn, panel_symbols, "src")
                click.echo(
                    f"SSPsyGene panel: {len(panel_symbols)} symbols → "
                    f"{len(panel_gene_ids)} central genes (matrix rows restricted to these)"
                )
                materialize_overview_matrix(
                    conn,
                    no_index=no_index,
                    min_groups=min_groups,
                    src_schema="src",
                    panel_gene_ids=panel_gene_ids,
                    all_destinations=all_destinations,
                )
                # Detach before the context manager's PRAGMA optimize / commit so those
                # never reach across into the read-only source DB.
                conn.execute("DETACH DATABASE src")

            _checkpoint_and_swap(staging, overview_db)
        except BaseException:
            cleanup_staging(staging)
            raise
    click.echo(
        click.style(
            f"Wrote overview matrix to {overview_db}", fg="green", bold=True
        )
    )
