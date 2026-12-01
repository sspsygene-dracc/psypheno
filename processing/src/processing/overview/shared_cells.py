"""Shared-cell detection across phenotype overview-matrix tables."""

from __future__ import annotations

import logging
import sqlite3
from collections import defaultdict

import click

from processing.overview.schema import SHARED_MIN_FRACTION, SHARED_MIN_VALUES

logger = logging.getLogger(__name__)


def materialize_shared_cells(
    conn: sqlite3.Connection,
    labels: dict[str, str],
    evidence_sources: dict[str, str],
) -> None:
    """Record phenotype cells that repeat another table's values for a gene.

    Column names differ between papers, so values are compared per gene rather
    than per column: stored at 3 decimals, a value also present in the other table
    for that gene is a match. Small values collide by chance, so a gene only
    counts once at least `SHARED_MIN_VALUES`, and at least `SHARED_MIN_FRACTION`
    of the smaller table's values for it, match.

    `evidence_sources` (table -> declared source) is what pooling acts on; this
    only marks cells, and warns when reuse hasn't been declared.
    """
    matches: dict[tuple[str, str, str, int], set[str]] = defaultdict(set)
    for modality, table, other, gene_id, column_value in conn.execute(
        """SELECT a.modality_key, a.source_table, b.source_table,
                  a.central_gene_id, a.column_value
             FROM overview_matrix_expanded_cells a
             JOIN overview_matrix_expanded_cells b
               ON b.modality_key = a.modality_key
              AND b.central_gene_id = a.central_gene_id
              AND b.source_table <> a.source_table
              AND ABS(b.value) = ABS(a.value)
             JOIN overview_matrix_expanded_columns ca
               ON ca.modality_key = a.modality_key
              AND ca.source_table = a.source_table
              AND ca.column_value = a.column_value
             JOIN overview_matrix_expanded_columns cb
               ON cb.modality_key = b.modality_key
              AND cb.source_table = b.source_table
              AND cb.column_value = b.column_value
            WHERE a.value <> 0 AND ca.column_is_gene = 0 AND cb.column_is_gene = 0"""
    ):
        matches[(modality, table, other, gene_id)].add(column_value)

    n_values: dict[tuple[str, int], int] = {
        (table, gene_id): n
        for table, gene_id, n in conn.execute(
            """SELECT source_table, central_gene_id, COUNT(*)
                 FROM overview_matrix_expanded_cells GROUP BY 1, 2"""
        )
    }
    rows: list[tuple[str, str, str, int, str, str]] = []
    genes_by_pair: dict[tuple[str, str], set[int]] = defaultdict(set)
    for (modality, table, other, gene_id), columns in matches.items():
        smaller = min(n_values[(table, gene_id)], n_values[(other, gene_id)])
        if len(columns) < max(SHARED_MIN_VALUES, SHARED_MIN_FRACTION * smaller):
            continue
        genes_by_pair[(table, other)].add(gene_id)
        rows.extend(
            (modality, table, column, gene_id, other, labels.get(other, other))
            for column in columns
        )
    conn.executemany(
        "INSERT INTO overview_matrix_shared_cells (modality_key, source_table, "
        "column_value, central_gene_id, shared_with_table, shared_with_label) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        rows,
    )
    for (table, other), genes in sorted(genes_by_pair.items()):
        if table > other:
            continue
        click.echo(
            f"  Overview matrix: {table} and {other} share values for "
            f"{len(genes)} gene(s)"
        )
        source = evidence_sources.get(table)
        if source is None or source != evidence_sources.get(other):
            logger.warning(
                "overview matrix: %s and %s share values for %d gene(s) but declare "
                "no common evidence_source, so they would count as independent",
                table,
                other,
                len(genes),
            )
