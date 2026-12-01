"""Consortium gene panel filtering and group-to-central-gene resolution."""

from __future__ import annotations

import logging
import sqlite3
from pathlib import Path

from processing.overview.schema import PANEL_TABLE
from processing.sql_utils import quote_identifier

logger = logging.getLogger(__name__)


def load_panel_symbols(path: Path) -> list[str]:
    """Read the SSPsyGene gene list: one HGNC symbol per line, `#` comments."""
    symbols: list[str] = []
    with open(path, "r") as handle:
        for line in handle:
            symbol = line.strip()
            if symbol and not symbol.startswith("#"):
                symbols.append(symbol)
    if not symbols:
        raise ValueError(f"SSPsyGene gene list at {path} contains no symbols")
    return symbols


def resolve_panel_gene_ids(
    conn: sqlite3.Connection, symbols: list[str], src_schema: str = "main"
) -> set[int]:
    """Map panel symbols to `central_gene` ids, falling back to synonyms.

    The consortium sheet carries at least one retired symbol (`SUV420H1`, whose
    current HGNC symbol is `KMT5B`), and `central_gene.human_symbol` only holds
    the current one — so a plain equijoin silently drops consortium genes. Any
    symbol that resolves through neither path is logged, not swallowed.
    """
    safe_schema = quote_identifier(src_schema)
    gene_ids: set[int] = set()
    unresolved: list[str] = []
    for symbol in symbols:
        row = conn.execute(
            f"SELECT id FROM {safe_schema}.central_gene WHERE human_symbol = ?",
            (symbol,),
        ).fetchone()
        if row is None:
            row = conn.execute(
                f"""SELECT e.central_gene_id
                      FROM {safe_schema}.extra_gene_synonyms e
                      JOIN {safe_schema}.central_gene c ON c.id = e.central_gene_id
                     WHERE e.synonym = ? AND c.human_symbol IS NOT NULL
                     LIMIT 1""",
                (symbol,),
            ).fetchone()
        if row is None:
            unresolved.append(symbol)
        else:
            gene_ids.add(row[0])
    if unresolved:
        logger.warning(
            "overview matrix: %d of %d SSPsyGene panel symbols did not resolve to "
            "a central gene and cannot appear as matrix rows: %s",
            len(unresolved),
            len(symbols),
            ", ".join(sorted(unresolved)),
        )
    return gene_ids


def create_panel_filter(
    conn: sqlite3.Connection, panel_gene_ids: set[int] | None, src_schema: str
) -> None:
    """Populate the temp ``PANEL_TABLE`` restricting matrix rows to panel non-control genes."""
    safe_schema = quote_identifier(src_schema)
    conn.execute(f"DROP TABLE IF EXISTS temp.{PANEL_TABLE}")
    conn.execute(f"CREATE TEMP TABLE {PANEL_TABLE} (id INTEGER PRIMARY KEY)")
    if panel_gene_ids is None:
        conn.execute(
            f"""INSERT INTO {PANEL_TABLE} (id)
                SELECT id FROM {safe_schema}.central_gene WHERE kind != 'control'"""
        )
        return
    conn.executemany(
        f"INSERT OR IGNORE INTO {PANEL_TABLE} (id) VALUES (?)",
        [(gene_id,) for gene_id in sorted(panel_gene_ids)],
    )
    # A control guide should never be on the panel, but the row axis must not
    # depend on that holding.
    conn.execute(
        f"""DELETE FROM {PANEL_TABLE} WHERE id IN
            (SELECT id FROM {safe_schema}.central_gene WHERE kind = 'control')"""
    )


def group_to_genes(
    conn: sqlite3.Connection,
    base_table: str,
    link_table: str,
    group_expr: str,
    src_schema: str,
) -> dict[object, list[int]]:
    """Map each distinct perturbed-column value to its central gene ids.

    Rows sharing a perturbed-column value always resolve to the same gene set —
    the link rows are generated per value — so one representative row id per
    distinct value is enough, and the large link table is scanned once with a
    tiny `IN` filter. The invariant is asserted against the link table's row
    count; on any mismatch we fall back to the exact (slower) DISTINCT join.
    """
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(base_table)
    safe_link = quote_identifier(link_table)
    safe_group_expr = "''" if group_expr == "''" else quote_identifier(group_expr)
    allowed = {row[0] for row in conn.execute(f"SELECT id FROM {PANEL_TABLE}")}
    reps = conn.execute(
        f"SELECT {safe_group_expr}, MIN(id), COUNT(*) "
        f"FROM {safe_schema}.{safe_base} GROUP BY {safe_group_expr}"
    ).fetchall()
    rep_id_to_group = {rep_id: group for group, rep_id, _ in reps}
    rows_per_group = {group: n_rows for group, _, n_rows in reps}

    placeholders = ",".join("?" for _ in rep_id_to_group)
    full_mapping: dict[object, list[int]] = {group: [] for group in rows_per_group}
    if rep_id_to_group:
        for row_id, gene_id in conn.execute(
            f"""SELECT id, central_gene_id FROM {safe_schema}.{safe_link}
                 WHERE id IN ({placeholders})""",
            list(rep_id_to_group),
        ):
            full_mapping[rep_id_to_group[row_id]].append(gene_id)

    expected = sum(
        rows_per_group[group] * len(gene_ids)
        for group, gene_ids in full_mapping.items()
    )
    (actual,) = conn.execute(
        f"SELECT COUNT(*) FROM {safe_schema}.{safe_link}"
    ).fetchone()
    if expected == actual:
        return {
            group: [gene_id for gene_id in gene_ids if gene_id in allowed]
            for group, gene_ids in full_mapping.items()
        }

    logger.warning(
        "overview matrix: %s link-row count %d != expected %d from the "
        "representative-row shortcut; falling back to the exact join",
        link_table,
        actual,
        expected,
    )
    mapping: dict[object, list[int]] = {group: [] for group in rows_per_group}
    for group, gene_id in conn.execute(
        f"""SELECT DISTINCT {safe_group_expr}, lt.central_gene_id
              FROM {safe_schema}.{safe_base} t
              JOIN {safe_schema}.{safe_link} lt ON lt.id = t.id
             WHERE lt.central_gene_id IN (SELECT id FROM {PANEL_TABLE})"""
    ):
        mapping.setdefault(group, []).append(gene_id)
    return mapping
