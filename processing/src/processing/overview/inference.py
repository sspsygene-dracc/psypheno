"""Unified significant-only tested-universe inference for the overview matrix.

Shared between the expanded/summary gene-target axis (`overview/axes.py`) and
the collated by-readout view (`overview_collated.py`).
"""

from __future__ import annotations

import logging
import sqlite3
from collections import defaultdict
from collections.abc import Mapping, Sequence
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from typing import Any, TypeVar

import click

from processing.sql_utils import quote_identifier, sanitize_identifier

logger = logging.getLogger(__name__)

_T = TypeVar("_T")


@dataclass(frozen=True)
class SignificantOnlyPlan:
    """Resolved context expression and perturbation library for a significant-only table."""

    context_columns: list[str]
    context_sql: str
    library_gene_ids: frozenset[int]


def context_expr(context_columns: list[str], columns: set[str]) -> str | None:
    """SQL for a row's screen context: '' (one context) or the joined columns.

    None when a declared context column isn't in the table or isn't a valid
    SQL identifier — the caller skips inference rather than silently treating
    the table as one context.
    """
    if not context_columns:
        return "''"
    safe_cols: list[str] = []
    for col in context_columns:
        try:
            safe_col = sanitize_identifier(col)
        except ValueError:
            return None
        if safe_col not in columns:
            return None
        safe_cols.append(safe_col)
    return " || char(31) || ".join(f'COALESCE("{col}", \'\')' for col in safe_cols)


def resolve_perturbation_values(
    conn: sqlite3.Connection,
    values: list[str],
    species: str | None,
    src_schema: str,
    *,
    panel_table: str = "matrix_panel_gene",
) -> tuple[set[int], list[str]]:
    """Map perturbation-library symbols to panel central gene ids.

    For library entries with no reported row — they have no link-table rows to
    resolve through. Mouse symbols match `central_gene.mouse_symbols` (a
    comma-joined list); anything else matches `human_symbol`, then synonyms.
    Returns (panel gene ids, values that resolved to no gene at all).
    """
    safe_schema = quote_identifier(src_schema)
    safe_panel = quote_identifier(panel_table)
    gene_ids: set[int] = set()
    unresolved: list[str] = []
    mouse = "mouse" in (species or "")
    has_synonyms = (
        conn.execute(
            f"SELECT 1 FROM {safe_schema}.sqlite_master "
            "WHERE type = 'table' AND name = 'extra_gene_synonyms'"
        ).fetchone()
        is not None
    )
    for value in values:
        if mouse:
            # LIKE narrows the scan; it is case-insensitive in SQLite, so the
            # exact list-member check happens in Python.
            rows = [
                (gene_id,)
                for gene_id, symbols in conn.execute(
                    f"""SELECT id, mouse_symbols FROM {safe_schema}.central_gene
                         WHERE mouse_symbols LIKE '%' || ? || '%'""",
                    (value,),
                )
                if value in (symbols or "").split(",")
            ]
        else:
            rows = conn.execute(
                f"SELECT id FROM {safe_schema}.central_gene WHERE human_symbol = ?",
                (value,),
            ).fetchall()
            if not rows and has_synonyms:
                rows = conn.execute(
                    f"""SELECT central_gene_id FROM {safe_schema}.extra_gene_synonyms
                         WHERE synonym = ? LIMIT 1""",
                    (value,),
                ).fetchall()
        if not rows:
            unresolved.append(value)
            continue
        gene_ids.update(gene_id for (gene_id,) in rows)
    allowed = {row[0] for row in conn.execute(f"SELECT id FROM {safe_panel}")}
    return gene_ids & allowed, unresolved


def resolve_significant_only(
    conn: sqlite3.Connection,
    *,
    table_name: str,
    significant_only: dict[str, list[str]] | None,
    columns: set[str],
    species: str | None,
    src_schema: str,
    panel_table: str = "matrix_panel_gene",
    warn_unresolved: bool = True,
) -> SignificantOnlyPlan | None:
    """Validate and resolve a table's ``significant_only`` configuration."""
    if significant_only is None:
        return None
    context_columns = list(significant_only.get("context_columns") or [])
    expr = context_expr(context_columns, columns)
    if expr is None:
        logger.warning(
            "overview matrix: %s declares significant_only context columns %s "
            "that aren't all in the table; skipping inference",
            table_name,
            context_columns,
        )
        return None
    library_values = list(significant_only.get("tested_perturbations") or [])
    library_gene_ids, unresolved = resolve_perturbation_values(
        conn,
        library_values,
        species,
        src_schema,
        panel_table=panel_table,
    )
    if warn_unresolved and unresolved:
        logger.warning(
            "overview matrix: %s significant_only.tested_perturbations — %d value(s) "
            "resolve to no gene: %s",
            table_name,
            len(unresolved),
            ", ".join(unresolved),
        )
    return SignificantOnlyPlan(
        context_columns=context_columns,
        context_sql=expr,
        library_gene_ids=frozenset(library_gene_ids),
    )


def infer_measured_readout_counts(
    rows: Sequence[tuple[Any, object, _T]],
    group_genes: Mapping[Any, Sequence[int]],
    library_gene_ids: AbstractSet[int],
) -> tuple[dict[int, dict[_T, int]], set[int]]:
    """Infer per-(gene, readout) measured context counts for a significant-only table.

    ``rows`` are the table's distinct ``(perturbed group, context, readout)``
    triples — every one a reported hit. In a pooled screen all perturbations
    are read out on the same transcriptomes, so:

    * a readout reported for *any* perturbation in context C was measured in C;
    * a perturbation was tested in C if it has a reported row in C;
    * a ``library_gene_ids`` gene with no reported row at all is assumed tested
      in every context that appears in the table.

    Returns ``(measured_counts, library_only_genes)`` where
    ``measured_counts[gene_id][readout]`` is the number of contexts in which the
    pair was measured (reported or inferred).
    """
    measured_in_context: dict[object, set[_T]] = defaultdict(set)
    gene_contexts: dict[int, set[object]] = defaultdict(set)
    for group, context, readout in rows:
        measured_in_context[context].add(readout)
        for gene_id in group_genes.get(group, ()):
            gene_contexts[gene_id].add(context)
    all_contexts = set(measured_in_context)
    library_only = set(library_gene_ids) - set(gene_contexts)
    for gene_id in library_only:
        gene_contexts[gene_id] = set(all_contexts)
    measured: dict[int, dict[_T, int]] = {}
    for gene_id, contexts in gene_contexts.items():
        counts: dict[_T, int] = defaultdict(int)
        for context in contexts:
            for readout in measured_in_context[context]:
                counts[readout] += 1
        measured[gene_id] = dict(counts)
    return measured, library_only


def infer_measured_readouts(
    rows: Sequence[tuple[Any, object, str]],
    group_genes: Mapping[Any, Sequence[int]],
    library_gene_ids: set[int],
) -> dict[int, set[str]]:
    """Readouts each perturbed gene was measured on, for a significant-only table.

    Returns gene id → readouts measured (reported ∪ inferred). Reported pairs
    are always included, since a reported row puts its readout in its context.
    """
    counts, _ = infer_measured_readout_counts(rows, group_genes, library_gene_ids)
    return {gene_id: set(readouts) for gene_id, readouts in counts.items()}


def infer_for_table(
    conn: sqlite3.Connection,
    *,
    table_name: str,
    base_table: str,
    group_expr: str,
    target_column: str,
    group_genes: Mapping[object, Sequence[int]],
    significant_only: dict[str, list[str]] | None,
    species: str | None,
    src_schema: str,
    panel_table: str = "matrix_panel_gene",
    plan: SignificantOnlyPlan | None = None,
) -> tuple[dict[int, set[str]], set[int]] | None:
    """(measured readouts per gene, library-only genes) for a significant-only
    table, else None.

    Library perturbations with no reported row become matrix rows here: they
    were tested, and "no significant readout" is exactly what the matrix should
    show for them.
    """
    if significant_only is None and plan is None:
        return None
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(base_table)
    safe_target = quote_identifier(target_column)
    safe_group_expr = "''" if group_expr == "''" else quote_identifier(group_expr)

    if plan is None:
        columns = {
            row[1]
            for row in conn.execute(
                f"PRAGMA {safe_schema}.table_info({safe_base})"
            )
        }
        plan = resolve_significant_only(
            conn,
            table_name=table_name,
            significant_only=significant_only,
            columns=columns,
            species=species,
            src_schema=src_schema,
            panel_table=panel_table,
        )
        if plan is None:
            return None

    rows = [
        (group, context, str(target))
        for group, context, target in conn.execute(
            f"""SELECT DISTINCT {safe_group_expr}, {plan.context_sql}, {safe_target}
                  FROM {safe_schema}.{safe_base}
                 WHERE {safe_target} IS NOT NULL AND {safe_target} != ''"""
        )
    ]
    reported_gene_ids = {g for genes in group_genes.values() for g in genes}
    library_only = set(plan.library_gene_ids) - reported_gene_ids
    if library_only:
        conn.executemany(
            f"""INSERT OR IGNORE INTO overview_matrix_genes (central_gene_id, human_symbol)
                SELECT id, human_symbol FROM {safe_schema}.central_gene WHERE id = ?""",
            [(gene_id,) for gene_id in sorted(library_only)],
        )
    measured = infer_measured_readouts(rows, group_genes, set(plan.library_gene_ids))
    click.echo(
        f"  Overview matrix: {table_name} is significant-only → tested universe "
        f"inferred over {len({c for _, c, _ in rows})} context(s); "
        f"{len(library_only)} library-only perturbed gene(s) added as rows"
    )
    return measured, library_only
