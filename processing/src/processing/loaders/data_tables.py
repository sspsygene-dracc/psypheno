"""Data table, changelog, and destination membership loaders for SQLite."""

from __future__ import annotations

import json
import logging
import sqlite3
import sys
from pathlib import Path
from typing import Any

import click
import yaml

from processing.combined_pvalues.fingerprint import (
    table_content_hash,
    table_export_input_hash,
)
from processing.dataset_tags import DatasetTags
from processing.loaders.genes import create_indexes
from processing.types.table_to_process_config import (
    TableToProcessConfig,
    resolve_column_headers,
)

logger = logging.getLogger(__name__)

# Default tooltips for pipeline-generated companion columns from
# clean_gene_column. The /gene-parser docs page (#147) explains the
# resolution pipeline and the meaning of each resolution tag.
_RAW_COLUMN_DEFAULT_TOOLTIP = (
    "Original identifier from the source data, before gene-symbol "
    "resolution by the sspsygene pipeline. The resolved symbol is "
    "shown in the corresponding non-_raw column. See /gene-parser "
    "for how raw values are mapped to symbols."
)
_RESOLUTION_COLUMN_DEFAULT_TOOLTIP = (
    "How the displayed gene symbol was derived from the source value "
    "(e.g. hgnc_approved, rescued_ensembl_map, unresolved). Internal "
    "pipeline tag — see /gene-parser for tag meanings."
)


def _load_preprocessing_for_table(in_path: Path) -> dict[str, object] | None:
    """Read the per-output sidecar `<in_path>.preprocessing.yaml`.

    `in_path` is the cleaned-data file referenced from config.yaml; its
    sidecar (#158) documents every action a wrangler's preprocess.py
    applied to produce it. Returns a dict shaped for storage on the
    data_tables row, or None if no sidecar exists.
    """
    sidecar = in_path.parent / (in_path.name + ".preprocessing.yaml")
    if not sidecar.exists():
        return None
    try:
        loaded = yaml.safe_load(sidecar.read_text(encoding="utf-8"))
    except yaml.YAMLError:
        logger.warning(
            "preprocessing sidecar at %s is not valid YAML; skipping", sidecar
        )
        return None
    if not isinstance(loaded, dict):
        return None
    actions = loaded.get("actions")
    if not actions:
        return None
    return {
        "generated": loaded.get("generated"),
        "inputs": loaded.get("inputs", []),
        "source_file": in_path.name,
        "actions": actions,
    }


def _tag_columns(tags: DatasetTags) -> tuple[Any, ...]:
    """(model_system, anatomy, anatomy_closure, stage, stage_detail,
    experiment_type) DB values.

    `anatomy` is a JSON list of {id, label} in config order (chips);
    `anatomy_closure` a JSON list of the tagged ids plus all their is_a/part_of
    ancestors (the region filter matches a term iff it is in the closure)."""
    return (
        tags.model_system,
        json.dumps(tags.anatomy_terms()) if tags.anatomy else None,
        json.dumps(tags.anatomy_closure()) if tags.anatomy else None,
        tags.stage,
        tags.stage_detail,
        tags.experiment_type,
    )


def load_data_tables(
    conn: sqlite3.Connection,
    table_configs: list[TableToProcessConfig],
    skip_missing: bool = False,
    *,
    no_index: bool = False,
    test_central_gene_ids: set[int] | None = None,
    column_header_tokens: dict[str, str] | None = None,
) -> None:
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE data_tables (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT,
        -- The data/datasets/<name> directory this table was defined in (#225).
        -- Distinct from table_name: one dataset may define several tables.
        dataset TEXT,
        short_label TEXT,
        medium_label TEXT,
        long_label TEXT,
        description TEXT,
        gene_columns TEXT,
        gene_species TEXT,
        display_columns TEXT,
        scalar_columns TEXT,
        link_tables TEXT,
        links TEXT,
        categories TEXT,
        source TEXT,
        assay TEXT,
        condition TEXT,
        field_labels TEXT,
        column_labels TEXT,
        organism TEXT,
        organism_key TEXT,
        publication_title TEXT,
        publication_first_author TEXT,
        publication_last_author TEXT,
        publication_author_count INTEGER,
        publication_authors TEXT,
        publication_year INTEGER,
        publication_journal TEXT,
        publication_doi TEXT,
        publication_pmid TEXT,
        publication_sspsygene_grants TEXT,
        pvalue_column TEXT,
        fdr_column TEXT,
        effect_column TEXT,
        include_in_meta_analysis INTEGER NOT NULL DEFAULT 1,
        why_excluded_from_meta_analysis TEXT,
        include_in_overview_matrix INTEGER NOT NULL DEFAULT 0,
        overview_matrix_phenotype_column TEXT,
        overview_matrix_phenotype_columns TEXT,
        overview_matrix_metric TEXT,
        overview_matrix_metric_domain TEXT,
        significant_only TEXT,
        evidence_source TEXT,
        overview_matrix_phenotype_terms TEXT,
        overview_matrix_condition_columns TEXT,
        preprocessing TEXT,
        -- Dataset tags (dataset_tags.py), effective per table (table-level
        -- keys override the dataset's). anatomy / anatomy_closure are JSON.
        -- anatomy_region is derived: the coarse region of the anatomy terms
        -- (DatasetTags.coarse_region), for grouping matrix columns.
        model_system TEXT,
        anatomy TEXT,
        anatomy_closure TEXT,
        anatomy_column TEXT,
        anatomy_map TEXT,
        anatomy_map_closure TEXT,
        anatomy_region TEXT,
        stage TEXT,
        stage_detail TEXT,
        experiment_type TEXT,
        study_kind TEXT,
        not_perturbed_reason TEXT,
        -- Content key of what the meta-analysis reads from this table and its
        -- link tables (combined_pvalues/fingerprint.py); NULL without a
        -- pvalue_column. Lets `meta-analysis` skip an unchanged rerun.
        meta_input_hash TEXT,
        -- Content key of the table's exported display columns so unchanged
        -- tables can be hardlinked across incremental export builds.
        export_input_hash TEXT)"""
    )
    loaded: list[str] = []
    skipped: list[str] = []
    for table_config in table_configs:
        if not table_config.in_path.exists():
            if skip_missing:
                click.echo(
                    click.style(
                        f"Warning: Skipping table '{table_config.table}': "
                        f"file not found: {table_config.in_path}",
                        fg="yellow",
                        bold=True,
                    )
                )
                skipped.append(table_config.table)
                continue
            else:
                click.echo(
                    click.style(
                        f"Error: File not found for table '{table_config.table}': "
                        f"{table_config.in_path}\n"
                        "Hint: use --skip-missing-datasets to skip missing files.",
                        fg="red",
                        bold=True,
                    ),
                    err=True,
                )
                sys.exit(1)
        logger.info(
            "Loading table %s from %s",
            table_config.table,
            table_config.in_path.name,
        )
        data_and_meta = table_config.load_data_table(
            test_central_gene_ids=test_central_gene_ids,
        )
        loaded.append(table_config.table)
        data_and_meta.data.to_sql(
            table_config.table, conn, if_exists="replace", index=False
        )
        for link_table in data_and_meta.link_tables:
            link_table.write_to_sqlite(conn)
            # No separate index — the WITHOUT ROWID PRIMARY KEY (central_gene_id, id)
            # in LinkTable.write_to_sqlite already serves `WHERE central_gene_id = ?`.
        assert "id" in data_and_meta.data.columns, "id column not found in data"
        create_indexes(conn, table_config.table, ["id"], skip=no_index)

        # Only store field labels for columns that actually exist in the table
        display_col_set = set(data_and_meta.display_columns)
        filtered_field_labels = {
            k: v for k, v in table_config.field_labels.items() if k in display_col_set
        }

        # Auto-inject default tooltips for pipeline-generated companion
        # columns from clean_gene_column. Per-table YAML wins (we only inject
        # when a label isn't already set), and we gate on the base column
        # being present so unrelated columns ending in "_raw" aren't tagged.
        for col in display_col_set:
            if col in filtered_field_labels:
                continue
            if col.endswith("_raw") and col[: -len("_raw")] in display_col_set:
                filtered_field_labels[col] = _RAW_COLUMN_DEFAULT_TOOLTIP
            elif col.startswith("_") and col.endswith("_resolution"):
                base = col[1 : -len("_resolution")]
                if base in display_col_set:
                    filtered_field_labels[col] = _RESOLUTION_COLUMN_DEFAULT_TOOLTIP

        # Resolve display headers for the actual columns (#210): per-table
        # columnLabels overrides win, else the global per-token acronym map is
        # applied; only non-trivial entries are stored (see resolve_column_headers).
        filtered_column_labels = resolve_column_headers(
            display_col_set,
            table_config.column_labels,
            column_header_tokens or {},
        )

        preprocessing_dict = _load_preprocessing_for_table(table_config.in_path)
        # Column -> value, paired by name. Named placeholders (`:col`) are
        # generated from the keys below, so adding/removing a column is a
        # one-line dict edit — no counting a long row of positional `?`.
        row = {
            "table_name": table_config.table,
            "dataset": table_config.dataset,
            "short_label": table_config.short_label,
            "medium_label": table_config.medium_label,
            "long_label": table_config.long_label,
            "description": table_config.description,
            "gene_columns": ",".join(data_and_meta.gene_columns),
            "gene_species": data_and_meta.gene_species,
            "display_columns": ",".join(data_and_meta.display_columns),
            "scalar_columns": ",".join(data_and_meta.scalar_columns),
            "link_tables": ",".join(
                link_table.get_meta_entry()
                for link_table in data_and_meta.link_tables
            ),
            "links": json.dumps(
                [link.to_json_dict() for link in table_config.links]
            )
            if table_config.links
            else None,
            "categories": ",".join(table_config.categories)
            if table_config.categories
            else None,
            "source": table_config.source,
            "assay": ",".join(table_config.assay) if table_config.assay else None,
            "condition": ",".join(table_config.condition)
            if table_config.condition
            else None,
            "field_labels": json.dumps(filtered_field_labels)
            if filtered_field_labels
            else None,
            "column_labels": json.dumps(filtered_column_labels)
            if filtered_column_labels
            else None,
            "organism": table_config.organism,
            "organism_key": ",".join(table_config.organism_key)
            if table_config.organism_key
            else None,
            "publication_title": table_config.publication_title,
            "publication_first_author": table_config.publication_first_author,
            "publication_last_author": table_config.publication_last_author,
            "publication_author_count": table_config.publication_author_count,
            "publication_authors": json.dumps(table_config.publication_authors)
            if table_config.publication_authors
            else None,
            "publication_year": table_config.publication_year,
            "publication_journal": table_config.publication_journal,
            "publication_doi": table_config.publication_doi,
            "publication_pmid": table_config.publication_pmid,
            "publication_sspsygene_grants": json.dumps(
                table_config.publication_sspsygene_grants
            )
            if table_config.publication_sspsygene_grants
            else None,
            "pvalue_column": table_config.pvalue_column,
            "fdr_column": table_config.fdr_column,
            "effect_column": table_config.effect_column,
            "include_in_meta_analysis": 1 if table_config.meta_analysis else 0,
            "why_excluded_from_meta_analysis": table_config.why_excluded_from_meta_analysis,
            "include_in_overview_matrix": 1 if table_config.overview_matrix else 0,
            "overview_matrix_phenotype_column": (
                table_config.overview_matrix_phenotype_column
            ),
            "overview_matrix_phenotype_columns": (
                json.dumps(table_config.overview_matrix_phenotype_columns)
                if table_config.overview_matrix_phenotype_columns
                else None
            ),
            "overview_matrix_metric": table_config.overview_matrix_metric,
            "evidence_source": table_config.evidence_source,
            "overview_matrix_condition_columns": (
                json.dumps(table_config.overview_matrix_condition_columns)
                if table_config.overview_matrix_condition_columns
                else None
            ),
            "overview_matrix_phenotype_terms": (
                json.dumps(table_config.overview_matrix_phenotype_terms)
                if table_config.overview_matrix_phenotype_terms
                else None
            ),
            "significant_only": (
                table_config.significant_only.to_json()
                if table_config.significant_only is not None
                else None
            ),
            "overview_matrix_metric_domain": (
                json.dumps(table_config.overview_matrix_metric_domain)
                if table_config.overview_matrix_metric_domain is not None
                else None
            ),
            "preprocessing": json.dumps(preprocessing_dict)
            if preprocessing_dict
            else None,
            **dict(
                zip(
                    (
                        "model_system",
                        "anatomy",
                        "anatomy_closure",
                        "stage",
                        "stage_detail",
                        "experiment_type",
                    ),
                    _tag_columns(table_config.tags),
                    strict=True,
                )
            ),
            "anatomy_column": table_config.tags.anatomy_column,
            "anatomy_map": json.dumps(table_config.tags.anatomy_map_dict())
            if table_config.tags.anatomy_map
            else None,
            "anatomy_map_closure": json.dumps(table_config.tags.anatomy_map_closure())
            if table_config.tags.anatomy_map
            else None,
            "anatomy_region": table_config.tags.coarse_region(),
            "study_kind": table_config.study_kind,
            "not_perturbed_reason": table_config.not_perturbed_reason,
            "meta_input_hash": table_content_hash(
                data_and_meta.data,
                data_and_meta.link_tables,
                table_config.pvalue_column,
                table_config.effect_column,
            ),
            "export_input_hash": table_export_input_hash(
                data_and_meta.data,
                data_and_meta.display_columns,
            ),
        }
        columns = ", ".join(row.keys())
        placeholders = ", ".join(f":{col}" for col in row.keys())
        cur.execute(
            f"INSERT INTO data_tables ({columns}) VALUES ({placeholders})",
            row,
        )
    # Create changelog_entries table
    cur.execute(
        """CREATE TABLE changelog_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        table_name TEXT,
        date TEXT,
        message TEXT)"""
    )
    for table_config in table_configs:
        if table_config.table in set(skipped):
            continue
        for entry in table_config.changelog:
            cur.execute(
                "INSERT INTO changelog_entries (table_name, date, message) VALUES (?, ?, ?)",
                (table_config.table, entry.get("date"), entry.get("message")),
            )

    create_indexes(
        conn,
        "data_tables",
        ["table_name", "dataset", "gene_species", "link_tables"],
        skip=no_index,
    )
    create_indexes(
        conn,
        "changelog_entries",
        ["table_name", "date"],
        skip=no_index,
    )
    conn.commit()

    # Print summary
    all_tables = loaded + skipped
    if all_tables:
        name_width = max(len(t) for t in all_tables)
        header_table = "Table"
        header_status = "Status"
        name_width = max(name_width, len(header_table))
        status_width = max(len(header_status), len("Skipped (missing)"))
        divider = f"+-{'-' * name_width}-+-{'-' * status_width}-+"
        click.echo("")
        click.echo(divider)
        click.echo(
            f"| {header_table:<{name_width}} | {header_status:<{status_width}} |"
        )
        click.echo(divider)
        skipped_set = set(skipped)
        for table in all_tables:
            if table in skipped_set:
                status = click.style("Skipped (missing)", fg="yellow", bold=True)
                # Pad manually since style adds invisible escape chars
                pad = status_width - len("Skipped (missing)")
            else:
                status = click.style("Loaded", fg="green", bold=True)
                pad = status_width - len("Loaded")
            click.echo(f"| {table:<{name_width}} | {status}{' ' * pad} |")
        click.echo(divider)
        click.echo(
            f"  {click.style(str(len(loaded)), bold=True)} loaded, "
            f"{click.style(str(len(skipped)), bold=True)} skipped"
        )


def load_dataset_destinations(
    conn: sqlite3.Connection,
    table_configs: list[TableToProcessConfig],
    *,
    no_index: bool = False,
) -> None:
    """Record each table's declared `deployTo` destinations in the DB (#225).

    This is the in-DB copy of the labels from data/datasets/*/config.yaml. It
    lets `subset-db` and `verify-destination` work from the DB alone, and lets
    the verifier cross-check the DB against the on-disk configs — a mismatch
    between the two is itself a failure, which is what makes the check
    independent of the code that produced the file rather than a restatement
    of it.

    Membership is derived from what actually landed in `data_tables`, so a
    table skipped via --skip-missing-datasets contributes no rows and the two
    sets stay in exact agreement.
    """
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE dataset_destinations (
        dataset TEXT NOT NULL,
        table_name TEXT NOT NULL,
        destination TEXT NOT NULL,
        PRIMARY KEY (dataset, table_name, destination)
        ) WITHOUT ROWID"""
    )
    present = {
        row[0] for row in cur.execute("SELECT table_name FROM data_tables")
    }
    rows = [
        (table_config.dataset, table_config.table, destination)
        for table_config in table_configs
        if table_config.table in present
        for destination in sorted(table_config.deploy_to)
    ]
    cur.executemany(
        "INSERT OR IGNORE INTO dataset_destinations "
        "(dataset, table_name, destination) VALUES (?, ?, ?)",
        rows,
    )
    # The subsetter and the verifier both filter by destination, then by table.
    create_indexes(
        conn, "dataset_destinations", ["destination", "table_name"], skip=no_index
    )
    conn.commit()
