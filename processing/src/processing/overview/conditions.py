"""Per-condition breakdown columns and cells for the overview matrix."""

from __future__ import annotations

import logging
import sqlite3
from collections import defaultdict

import click

from processing.overview.inference import context_expr
from processing.overview.panel import group_to_genes
from processing.overview.schema import (
    SIG_ALPHA,
    resolve_source_columns,
    split_columns,
    table_columns,
)
from processing.sql_utils import (
    finite_numeric_sql,
    quote_identifier,
    sanitize_identifier,
)
from processing.types.link_spec import parse_link_tables_for_direction

logger = logging.getLogger(__name__)


def materialize_conditions(
    conn: sqlite3.Connection,
    *,
    table_name: str,
    link_tables_raw: str | None,
    pvalue_column: str | None,
    fdr_column: str | None,
    condition_columns: list[str],
    src_schema: str,
    group_genes_cache: dict[tuple[str, str, str], dict[object, list[int]]]
    | None = None,
) -> None:
    """One column per condition of a table (see overview_matrix_condition_*).

    A cell counts, for one perturbed gene in one condition, the readouts
    measured and the readouts significant (FDR < 0.05; the p-value when the
    table has no FDR, as elsewhere). Conditions are ordered by value.
    """
    safe_schema = quote_identifier(src_schema)
    base_table = sanitize_identifier(table_name)
    perturbed_links = parse_link_tables_for_direction(link_tables_raw, "perturbed")
    columns = table_columns(conn, base_table, src_schema)
    source_columns = resolve_source_columns(link_tables_raw, columns)
    group_column = source_columns["perturbed"]
    target_column = source_columns["target"]
    fdr_cols = split_columns(fdr_column) or split_columns(pvalue_column)
    condition_expr = context_expr(condition_columns, columns)
    if (
        not perturbed_links
        or not group_column
        or not target_column
        or not fdr_cols
        or fdr_cols[0] not in columns
        or condition_expr is None
    ):
        logger.warning(
            "overview matrix: %s condition columns %s unusable, skipping",
            table_name,
            condition_columns,
        )
        return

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

    safe_base = quote_identifier(base_table)
    safe_group = quote_identifier(group_column)
    safe_target = quote_identifier(target_column)
    safe_fdr = quote_identifier(fdr_cols[0])
    fdr_expr = finite_numeric_sql(safe_fdr)
    rows = conn.execute(
        f"""SELECT {safe_group}, {condition_expr} AS cond,
                   COUNT(DISTINCT {safe_target}),
                   COUNT(DISTINCT CASE WHEN {fdr_expr} < {SIG_ALPHA}
                                       THEN {safe_target} END)
              FROM {safe_schema}.{safe_base}
             WHERE {safe_target} IS NOT NULL AND {safe_target} != ''
             GROUP BY 1, 2"""
    ).fetchall()
    cells: dict[tuple[str, int], list[int]] = {}
    totals: dict[str, int] = defaultdict(int)
    for group, cond, n_measured, n_sig in rows:
        totals[cond] = max(totals[cond], n_measured)
        for gene_id in group_genes.get(group, ()):
            cell = cells.setdefault((cond, gene_id), [0, 0])
            cell[0] = max(cell[0], n_sig)
            cell[1] = max(cell[1], n_measured)
    if not cells:
        return
    conditions = sorted({cond for cond, _ in cells})
    conn.executemany(
        "INSERT INTO overview_matrix_condition_columns "
        "(source_table, condition, label, sort_rank, n_readouts_total) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (table_name, cond, cond.replace(chr(31), " · "), rank, totals[cond])
            for rank, cond in enumerate(conditions)
        ],
    )
    conn.executemany(
        "INSERT INTO overview_matrix_condition_cells "
        "(source_table, condition, central_gene_id, n_sig, n_measured) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (table_name, cond, gene_id, n_sig, n_measured)
            for (cond, gene_id), (n_sig, n_measured) in cells.items()
        ],
    )
    click.echo(
        f"  Overview matrix: {table_name} → {len(conditions)} condition columns / "
        f"{len(cells)} cells"
    )
