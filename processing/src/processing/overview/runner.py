"""Top-level orchestrator and CLI runner for the overview matrix DB."""

from __future__ import annotations

import json
import logging
import sqlite3
from collections import defaultdict
from pathlib import Path

import click

from processing.file_perms import mkdir_group_writable
from processing.new_sqlite3 import NewSqlite3
from processing.ops.db_swap import (
    build_context,
    checkpoint_and_swap,
    cleanup_staging,
    staging_path,
)
from processing.overview.axes import materialize_expansion
from processing.overview.conditions import materialize_conditions
from processing.overview.inference import SignificantOnlyPlan, resolve_significant_only
from processing.overview.panel import (
    create_panel_filter,
    group_to_genes,
    load_panel_symbols,
    resolve_panel_gene_ids,
)
from processing.overview.schema import (
    COLUMN_PREFIXES,
    ELIGIBILITY_MIN_GROUPS,
    PANEL_TABLE,
    create_schema,
    resolve_source_columns,
    split_columns,
    study_label,
    table_columns,
    write_info,
)
from processing.overview.shared_cells import materialize_shared_cells
from processing.overview_collated import (
    COLLATE_GROUPS,
    CollateSource,
    materialize_collated,
)
from processing.overview_phenotypes import (
    PhenotypeSource,
    build_phenotype_source,
    materialize_phenotype_collated,
)
from processing.sql_utils import quote_identifier, sanitize_identifier
from processing.types.link_spec import parse_link_tables_for_direction, target_link_for

logger = logging.getLogger(__name__)


def _load_modalities(
    conn: sqlite3.Connection, src_schema: str
) -> tuple[list[str], dict[str, list[str]]]:
    """Return (ordered modality keys, assay-type key → modality keys)."""
    safe_schema = quote_identifier(src_schema)
    rows = conn.execute(
        f"SELECT key, assay_types FROM {safe_schema}.modalities ORDER BY sort_order ASC"
    ).fetchall()
    keys = [row[0] for row in rows]
    assay_to_modalities: dict[str, list[str]] = defaultdict(list)
    for key, assay_types_raw in rows:
        try:
            assay_types = json.loads(assay_types_raw or "[]")
        except (TypeError, ValueError):
            assay_types = []
        for assay in assay_types:
            assay_to_modalities[assay].append(key)
    return keys, dict(assay_to_modalities)


def _modality_keys_for(
    assay_raw: str | None, assay_to_modalities: dict[str, list[str]]
) -> list[str]:
    keys: list[str] = []
    for assay in (assay_raw or "").split(","):
        assay = assay.strip()
        if not assay:
            continue
        for key in assay_to_modalities.get(assay, []):
            if key not in keys:
                keys.append(key)
    return keys


def _collate_source(
    conn: sqlite3.Connection,
    *,
    collate_group: str,
    table_name: str,
    dataset: str | None,
    medium_label: str | None,
    short_label: str | None,
    link_tables_raw: str | None,
    pvalue_column: str | None,
    fdr_column: str | None,
    effect_column: str | None,
    significant_only: dict[str, list[str]] | None,
    species: str | None,
    src_schema: str,
    group_genes_cache: dict[tuple[str, str, str], dict[object, list[int]]]
    | None = None,
    significant_only_plan: SignificantOnlyPlan | None = None,
) -> tuple[CollateSource, dict[object, list[int]], str] | None:
    """Resolve one gene-target table into a collated-view source, or None.

    Uses the same column resolution as the expanded view (`materialize_expansion`)
    so both views read a table identically.
    """
    safe_schema = quote_identifier(src_schema)
    base_table = sanitize_identifier(table_name)
    perturbed_links = parse_link_tables_for_direction(link_tables_raw, "perturbed")
    target_link = target_link_for(link_tables_raw)
    if not perturbed_links or target_link is None:
        return None
    if not conn.execute(
        f"SELECT 1 FROM {safe_schema}.sqlite_master WHERE type = 'table' AND name = ?",
        (target_link,),
    ).fetchone():
        logger.warning(
            "overview matrix: %s target link table %s is missing; not collated",
            table_name,
            target_link,
        )
        return None
    columns = table_columns(conn, base_table, src_schema)
    source_columns = resolve_source_columns(link_tables_raw, columns)
    group_column = source_columns["perturbed"]
    if not group_column or not source_columns["target"]:
        return None
    pvalue_cols = split_columns(pvalue_column)
    fdr_cols = split_columns(fdr_column)
    p_col = pvalue_cols[0] if pvalue_cols else (fdr_cols[0] if fdr_cols else None)
    fdr_col = fdr_cols[0] if fdr_cols else (pvalue_cols[0] if pvalue_cols else None)
    if p_col is None or fdr_col is None:
        return None
    effect_cols = split_columns(effect_column)
    effect_col = effect_cols[0] if effect_cols and effect_cols[0] in columns else None

    context_columns: list[str] | None = None
    library_gene_ids: frozenset[int] = frozenset()
    context_expr = "''"
    plan = significant_only_plan
    if plan is None and significant_only is not None:
        plan = resolve_significant_only(
            conn,
            table_name=table_name,
            significant_only=significant_only,
            columns=columns,
            species=species,
            src_schema=src_schema,
            panel_table=PANEL_TABLE,
            warn_unresolved=False,
        )
    if plan is not None:
        context_columns = plan.context_columns
        context_expr = plan.context_sql
        library_gene_ids = plan.library_gene_ids

    link_table = perturbed_links[0]
    cache_key = (table_name, link_table, group_column)
    if group_genes_cache is not None and cache_key in group_genes_cache:
        group_genes = group_genes_cache[cache_key]
    else:
        group_genes = group_to_genes(
            conn, base_table, link_table, group_column, src_schema
        )
        if group_genes_cache is not None:
            group_genes_cache[cache_key] = group_genes

    label = study_label(medium_label, short_label, table_name)
    source = CollateSource(
        collate_group=collate_group,
        table_name=table_name,
        study=dataset or table_name,
        study_label=label,
        base_table=base_table,
        group_column=group_column,
        perturbed_link=link_table,
        target_link=target_link,
        p_col=p_col,
        fdr_col=fdr_col,
        effect_col=effect_col,
        context_columns=context_columns,
        library_gene_ids=library_gene_ids,
    )
    return source, group_genes, context_expr


def materialize_overview_matrix(
    conn: sqlite3.Connection,
    *,
    no_index: bool = False,
    min_groups: int = ELIGIBILITY_MIN_GROUPS,
    src_schema: str = "main",
    panel_gene_ids: set[int] | None = None,
    all_destinations: bool = False,
) -> None:
    """Precompute the overview matrix (#222, #213).

    Writes the `overview_matrix_*` tables into `conn`'s main schema, reading the
    dataset tables from `src_schema`. `run_overview_matrix` passes
    ``src_schema="src"`` with the dataset DB ATTACHed read-only; the in-process
    path (tests) leaves it ``"main"``.

    `min_groups` is the gene-target eligibility floor (a target gene is a column
    only when FDR-significant across at least this many perturbed groups); at
    most `MATERIALIZE_TOP_M` most-convergent are kept per (modality, source
    table). Phenotype axes ignore the floor and keep every distinct column.

    `panel_gene_ids` restricts the row axis to the SSPsyGene consortium panel
    (#228). It also gates which perturbed groups count toward a column's
    convergence, so columns are scored over the genes actually displayed. Pass
    ``None`` to keep every non-control perturbed gene, the pre-#228 behaviour.

    `all_destinations` drops the prod-only input filter (below) so every flagged
    table in the source DB contributes, dev- and int-only ones included (#241).
    That file is dev's wrangler preview and is never promoted.
    """
    safe_schema_name = sanitize_identifier(src_schema)
    safe_schema = f'"{safe_schema_name}"'
    min_groups = max(1, min_groups)
    scope = "all" if all_destinations else "prod"
    create_schema(conn)
    create_panel_filter(conn, panel_gene_ids, safe_schema_name)

    modality_keys, assay_to_modalities = _load_modalities(conn, safe_schema_name)
    if not modality_keys:
        write_info(conn, min_groups, [], panel_gene_ids, safe_schema_name, scope)
        conn.commit()
        return

    # Prod-labelled inputs only (#225), whichever main DB we are reading. The
    # overview tables record contributing table names (expansions.source_tables,
    # expanded_columns/_cells.source_table, info.expanded_source_tables), so a
    # run against dev's superset would carry int-only names into every copy.
    # Restricting to prod makes the file destination-independent, which is what
    # lets it be built once on dev and copied verbatim to prod and int.
    # Guarded on the table existing so pre-#225 DBs and the in-memory test
    # fixtures still materialize every flagged table. Skipped entirely for the
    # all-destinations build (#241), which stays on dev.
    prod_clause = ""
    if not all_destinations and conn.execute(
        f"SELECT 1 FROM {safe_schema}.sqlite_master "
        "WHERE type='table' AND name='dataset_destinations'"
    ).fetchone():
        prod_clause = (
            f" AND table_name IN (SELECT table_name FROM "
            f"{safe_schema}.dataset_destinations WHERE destination = 'prod')"
        )
    # Columns newer than some source DBs (and than the test fixtures) are read
    # as NULL when absent, so an old dataset DB still materializes.
    dt_columns = table_columns(conn, "data_tables", safe_schema_name)
    optional = ", ".join(
        col if col in dt_columns else f"NULL AS {col}"
        for col in (
            "significant_only",
            "gene_species",
            "dataset",
            "effect_column",
            "medium_label",
            "evidence_source",
            "overview_matrix_phenotype_terms",
            "overview_matrix_condition_columns",
        )
    )
    source_rows = conn.execute(
        f"""SELECT table_name, assay, pvalue_column, fdr_column, link_tables,
                   short_label,
                   overview_matrix_phenotype_column,
                   overview_matrix_phenotype_columns,
                   overview_matrix_metric, overview_matrix_metric_domain,
                   {optional}
             FROM {safe_schema}.data_tables
            WHERE include_in_overview_matrix = 1{prod_clause}"""
    ).fetchall()

    expanded_source_tables: list[str] = []
    perturbed_link_tables: list[str] = []
    collate_sources: list[CollateSource] = []
    phenotype_sources: list[PhenotypeSource] = []
    study_labels: dict[str, str] = {}
    evidence_sources: dict[str, str] = {}
    collate_group_genes: dict[str, dict[object, list[int]]] = {}
    collate_context_exprs: dict[str, str] = {}
    # Cache group_to_genes once per (table_name, link_table, group_expr) across
    # expansion, condition columns, and collated-source preparation.
    group_genes_cache: dict[tuple[str, str, str], dict[object, list[int]]] = {}
    for (
        table_name,
        assay,
        pvalue_column,
        fdr_column,
        link_tables_raw,
        short_label,
        phenotype_column,
        phenotype_columns_raw,
        metric,
        metric_domain,
        significant_only_raw,
        gene_species,
        dataset,
        effect_column,
        medium_label,
        evidence_source,
        phenotype_terms_raw,
        condition_columns_raw,
    ) in source_rows:
        modality_keys_for_table = _modality_keys_for(assay, assay_to_modalities)
        if not modality_keys_for_table:
            continue
        modality_key = modality_keys_for_table[0]
        study_labels[table_name] = study_label(medium_label, short_label, table_name)
        if evidence_source:
            evidence_sources[table_name] = evidence_source

        # Genes present in this table (its rows), regardless of column success —
        # the perturbed-gene axis of the whole matrix is their union.
        for link_table in parse_link_tables_for_direction(
            link_tables_raw, "perturbed"
        ):
            perturbed_link_tables.append(link_table)

        try:
            phenotype_columns = (
                json.loads(phenotype_columns_raw) if phenotype_columns_raw else []
            )
        except (TypeError, ValueError):
            phenotype_columns = []
        if not isinstance(phenotype_columns, list):
            phenotype_columns = []
        try:
            significant_only = (
                json.loads(significant_only_raw) if significant_only_raw else None
            )
        except (TypeError, ValueError):
            significant_only = None
        if not isinstance(significant_only, dict):
            significant_only = None

        significant_only_plan: SignificantOnlyPlan | None = None
        if significant_only is not None and not phenotype_column and not phenotype_columns:
            base_table = sanitize_identifier(table_name)
            cols = table_columns(conn, base_table, safe_schema_name)
            significant_only_plan = resolve_significant_only(
                conn,
                table_name=table_name,
                significant_only=significant_only,
                columns=cols,
                species=gene_species,
                src_schema=safe_schema_name,
                panel_table=PANEL_TABLE,
            )
            if significant_only_plan is None:
                significant_only = None

        n_columns = materialize_expansion(
            conn,
            modality_key=modality_key,
            table_name=table_name,
            source_label=short_label,
            pvalue_column=pvalue_column,
            fdr_column=fdr_column,
            link_tables_raw=link_tables_raw,
            phenotype_column=phenotype_column,
            phenotype_columns=phenotype_columns,
            metric=metric,
            metric_domain=metric_domain,
            min_groups=min_groups,
            src_schema=safe_schema_name,
            significant_only=significant_only,
            species=gene_species,
            effect_column=effect_column,
            group_genes_cache=group_genes_cache,
            significant_only_plan=significant_only_plan,
        )
        if condition_columns_raw and not phenotype_column and not phenotype_columns:
            try:
                parsed_condition_columns = json.loads(condition_columns_raw)
            except (TypeError, ValueError):
                parsed_condition_columns = None
            if isinstance(parsed_condition_columns, list) and parsed_condition_columns:
                materialize_conditions(
                    conn,
                    table_name=table_name,
                    link_tables_raw=link_tables_raw,
                    pvalue_column=pvalue_column,
                    fdr_column=fdr_column,
                    condition_columns=parsed_condition_columns,
                    src_schema=safe_schema_name,
                    group_genes_cache=group_genes_cache,
                )
        if modality_key in COLLATE_GROUPS and not phenotype_column and not phenotype_columns:
            prepared = _collate_source(
                conn,
                collate_group=COLLATE_GROUPS[modality_key],
                table_name=table_name,
                dataset=evidence_source or dataset,
                medium_label=medium_label,
                short_label=short_label,
                link_tables_raw=link_tables_raw,
                pvalue_column=pvalue_column,
                fdr_column=fdr_column,
                effect_column=effect_column,
                significant_only=significant_only,
                species=gene_species,
                src_schema=safe_schema_name,
                group_genes_cache=group_genes_cache,
                significant_only_plan=significant_only_plan,
            )
            if prepared is not None:
                collate_source, group_genes, context_expr = prepared
                collate_sources.append(collate_source)
                collate_group_genes[table_name] = group_genes
                collate_context_exprs[table_name] = context_expr
        if phenotype_terms_raw:
            source = build_phenotype_source(
                conn,
                table_name=table_name,
                study=evidence_source or dataset or table_name,
                study_label=study_labels[table_name],
                terms_raw=phenotype_terms_raw,
                link_tables_raw=link_tables_raw,
                phenotype_column=phenotype_column,
                pvalue_column=pvalue_column,
                fdr_column=fdr_column,
                effect_column=effect_column,
                src_schema=safe_schema_name,
            )
            if source is not None:
                phenotype_sources.append(source)
        if n_columns == 0:
            continue
        expanded_source_tables.append(table_name)
        conn.execute(
            "INSERT INTO overview_matrix_expansions "
            "(modality_key, column_prefix, source_tables, n_columns_total) "
            "VALUES (?, ?, ?, ?)"
            " ON CONFLICT(modality_key) DO UPDATE SET "
            " source_tables = source_tables || ',' || excluded.source_tables,"
            " n_columns_total = n_columns_total + excluded.n_columns_total",
            (
                modality_key,
                COLUMN_PREFIXES.get(modality_key, modality_key),
                table_name,
                n_columns,
            ),
        )

    materialize_shared_cells(conn, study_labels, evidence_sources)
    materialize_collated(
        conn, collate_sources, collate_group_genes, collate_context_exprs, safe_schema_name
    )
    materialize_phenotype_collated(conn, phenotype_sources, safe_schema_name, PANEL_TABLE)

    # Rows: every perturbed (non-control) gene across the expanded tables.
    for link_table in dict.fromkeys(perturbed_link_tables):
        try:
            safe_link = quote_identifier(link_table)
        except ValueError:
            continue
        conn.execute(
            f"""INSERT OR IGNORE INTO overview_matrix_genes (central_gene_id, human_symbol)
               SELECT DISTINCT lt.central_gene_id, cg.human_symbol
                 FROM {safe_schema}.{safe_link} lt
                 JOIN {safe_schema}.central_gene cg ON cg.id = lt.central_gene_id
                WHERE lt.central_gene_id IN (SELECT id FROM {PANEL_TABLE})"""
        )

    if not no_index:
        conn.execute(
            "CREATE INDEX overview_matrix_expanded_columns_rank_idx "
            "ON overview_matrix_expanded_columns "
            "(modality_key, source_table, sort_rank)"
        )

    write_info(
        conn, min_groups, expanded_source_tables, panel_gene_ids, safe_schema_name,
        scope,
    )
    conn.commit()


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

    Reads the already-built dataset DB at `main_db` (ATTACHed read-only as
    `src`), materializes the `overview_matrix_*` tables, and atomically swaps
    the result onto `overview_db`. Never touches `main_db`.

    This is the overview-matrix analogue of `run_meta_analysis`: a second,
    independent-cadence build over the dataset DB (`load-db` then
    `overview-matrix`), so the main DB stays lean and the web app reads the
    matrix from its own ATTACHed file.

    `panel_gene_list` points at `data/sspsygene_genes.txt`; the matrix's rows are
    restricted to the consortium genes it names (#228). Required — a missing file
    is an error rather than a silent unfiltered build, because an unfiltered
    matrix looks plausible and is wrong (it is dominated by CNV passenger genes).
    """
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
        staging = staging_path(overview_db)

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

            checkpoint_and_swap(staging, overview_db)
        except BaseException:
            cleanup_staging(staging)
            raise

    click.echo(
        click.style(
            f"Wrote overview matrix to {overview_db}", fg="green", bold=True
        )
    )
