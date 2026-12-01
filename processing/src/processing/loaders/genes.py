"""Gene table and LLM gene-result loaders for the SQLite dataset DB."""

from __future__ import annotations

import json
import logging
import sqlite3
from pathlib import Path

import click

from processing.sql_utils import sanitize_identifier

logger = logging.getLogger(__name__)

# Columns that need case-insensitive indexes for autocomplete search
_NOCASE_INDEXES: dict[str, list[str]] = {
    "central_gene": ["human_symbol"],
    "extra_mouse_symbols": ["symbol"],
    "extra_gene_synonyms": ["synonym"],
}


def create_indexes(
    conn: sqlite3.Connection, table: str, idx_fields: list[str], *, skip: bool = False
) -> None:
    if skip:
        return
    table = sanitize_identifier(table)
    for field in idx_fields:
        field = sanitize_identifier(field)
        logger.info("  index: %s(%s)", table, field)
        sql = f"CREATE INDEX {table}_{field}_idx ON {table} ({field})"
        conn.execute(sql)


def create_nocase_indexes(
    conn: sqlite3.Connection, table: str, *, skip: bool = False
) -> None:
    if skip:
        return
    table = sanitize_identifier(table)
    for field in _NOCASE_INDEXES.get(table, []):
        field = sanitize_identifier(field)
        idx_name = f"{table}_{field}_nocase_idx"
        logger.info("  index: %s(%s COLLATE NOCASE)", table, field)
        conn.execute(f"CREATE INDEX {idx_name} ON {table} ({field} COLLATE NOCASE)")


def load_gene_tables(
    conn: sqlite3.Connection,
    *,
    no_index: bool = False,
) -> None:
    # Look up get_central_gene_table via the sq_load facade so tests that
    # monkeypatch processing.sq_load.get_central_gene_table propagate here.
    from processing import sq_load

    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE central_gene (
        id INTEGER PRIMARY KEY,
        human_symbol TEXT,
        human_entrez_gene INTEGER,
        hgnc_id TEXT,
        mouse_symbols TEXT,
        mouse_mgi_accession_ids TEXT,
        mouse_ensembl_genes TEXT,
        human_synonyms TEXT,
        mouse_synonyms TEXT,
        dataset_names TEXT,
        num_datasets INTEGER,
        manually_added BOOLEAN,
        kind TEXT NOT NULL DEFAULT 'gene',
        candidate_human_orthologs TEXT
        )"""
    )
    cur.execute(
        """CREATE TABLE extra_gene_synonyms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        central_gene_id INTEGER,
        species TEXT,
        synonym TEXT
        )"""
    )
    cur.execute(
        """CREATE TABLE extra_mouse_symbols (
        id INTEGER PRIMARY KEY,
        symbol TEXT,
        central_gene_id INTEGER
        )"""
    )
    # Per-(gene, table, name) resolution record (#225). central_gene's
    # dataset_names / human_synonyms / mouse_synonyms columns are all flattened
    # aggregates over every table that used the gene; this table keeps the
    # pairing so `subset-db` can recompute those aggregates for a subset of
    # tables without re-running gene resolution or re-parsing HGNC/MGI/Alliance.
    cur.execute(
        """CREATE TABLE central_gene_usage (
        central_gene_id INTEGER NOT NULL,
        table_name TEXT NOT NULL,
        species TEXT NOT NULL,
        matched_name TEXT NOT NULL,
        PRIMARY KEY (central_gene_id, table_name, species, matched_name)
        ) WITHOUT ROWID"""
    )
    usage_rows: list[tuple[int, str, str, str]] = []
    for entry in sq_load.get_central_gene_table().entries:
        if not entry.used:
            continue
        usage_rows.extend(
            (entry.row_id, table_name, species, matched_name)
            for table_name, species, matched_name in sorted(entry.usages)
        )
        human_synonyms = entry.human_synonyms & entry.used_human_names
        mouse_synonyms = entry.mouse_synonyms & entry.used_mouse_names
        to_insert = (
            entry.row_id,
            entry.human_symbol if entry.human_symbol else None,
            entry.human_entrez_gene.entrez_id if entry.human_entrez_gene else None,
            entry.hgnc_id if entry.hgnc_id else None,
            ",".join(sorted(entry.mouse_symbols)) if entry.mouse_symbols else None,
            (
                ",".join(
                    sorted(str(x.mgi_accession_id) for x in entry.mouse_mgi_accession_ids)
                )
                if entry.mouse_mgi_accession_ids
                else None
            ),
            (
                ",".join(sorted(str(x) for x in entry.mouse_ensembl_genes))
                if entry.mouse_ensembl_genes
                else None
            ),
            ",".join(sorted(human_synonyms)) if human_synonyms else None,
            ",".join(sorted(mouse_synonyms)) if mouse_synonyms else None,
            ",".join(sorted(entry.dataset_names)) if entry.dataset_names else None,
            len(entry.dataset_names) if entry.dataset_names else 0,
            entry.manually_added,
            entry.kind,
            (
                json.dumps(entry.candidate_human_orthologs)
                if entry.candidate_human_orthologs
                else None
            ),
        )
        cur.execute(
            """INSERT INTO central_gene (
            id, human_symbol, human_entrez_gene, hgnc_id, mouse_symbols,
            mouse_mgi_accession_ids, mouse_ensembl_genes, human_synonyms, mouse_synonyms, dataset_names, num_datasets, manually_added, kind,
            candidate_human_orthologs)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            to_insert,
        )
        for synonym in sorted(human_synonyms):
            cur.execute(
                """INSERT INTO extra_gene_synonyms (
                central_gene_id, species, synonym)
                VALUES (?, ?, ?)""",
                (entry.row_id, "h", synonym),
            )
        for mouse_synonym in sorted(entry.mouse_synonyms):
            cur.execute(
                """INSERT INTO extra_gene_synonyms (
                central_gene_id, species, synonym)
                VALUES (?, ?, ?)""",
                (entry.row_id, "m", mouse_synonym),
            )
        for mouse_symbol in sorted(entry.mouse_symbols):
            cur.execute(
                """INSERT INTO extra_mouse_symbols (
                central_gene_id, symbol)
                VALUES (?, ?)""",
                (entry.row_id, mouse_symbol),
            )
    cur.executemany(
        """INSERT INTO central_gene_usage (
        central_gene_id, table_name, species, matched_name)
        VALUES (?, ?, ?, ?)""",
        usage_rows,
    )
    # table_name is the subsetter's filter column; central_gene_id is the join
    # back to the surviving genes. The WITHOUT ROWID PK already covers
    # central_gene_id as a prefix, so only table_name needs its own index.
    create_indexes(
        conn,
        "central_gene_usage",
        ["table_name"],
        skip=no_index,
    )
    create_indexes(
        conn,
        "central_gene",
        [
            "human_symbol",
            "human_entrez_gene",
            "hgnc_id",
            "mouse_symbols",
            "mouse_mgi_accession_ids",
            "mouse_ensembl_genes",
            "human_synonyms",
            "mouse_synonyms",
            "dataset_names",
            "manually_added",
            "kind",
        ],
        skip=no_index,
    )
    create_nocase_indexes(conn, "central_gene", skip=no_index)
    create_indexes(
        conn,
        "extra_gene_synonyms",
        ["central_gene_id", "species", "synonym"],
        skip=no_index,
    )
    create_nocase_indexes(conn, "extra_gene_synonyms", skip=no_index)
    create_indexes(
        conn,
        "extra_mouse_symbols",
        ["symbol", "central_gene_id"],
        skip=no_index,
    )
    create_nocase_indexes(conn, "extra_mouse_symbols", skip=no_index)
    conn.commit()


def load_llm_search_results(
    conn: sqlite3.Connection,
    data_dir: Path,
    *,
    no_index: bool = False,
) -> None:
    """Load LLM-generated search results from per-gene JSON files into SQLite."""
    _ = no_index
    results_dir = data_dir / "llm_gene_results"
    if not results_dir.exists():
        click.echo("\n  No LLM gene results directory found, skipping.")
        return

    gene_files = sorted(results_dir.glob("*.json"))
    if not gene_files:
        click.echo("\n  No LLM gene result files found, skipping.")
        return

    click.echo("\nLoading LLM search results...")

    conn.execute(
        """CREATE TABLE llm_gene_results (
        central_gene_id INTEGER PRIMARY KEY,
        pubmed_links TEXT,
        summary TEXT,
        status TEXT,
        search_date TEXT
        )"""
    )

    count = 0
    for gene_file in gene_files:
        with open(gene_file, "r") as f:
            info = json.load(f)
        conn.execute(
            "INSERT INTO llm_gene_results "
            "(central_gene_id, pubmed_links, summary, status, search_date) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                info["central_gene_id"],
                info.get("pubmed_links"),
                info.get("summary"),
                info.get("status", "results"),
                info.get("search_date", "unknown"),
            ),
        )
        count += 1

    # central_gene_id is an INTEGER PRIMARY KEY (SQLite rowid alias), so no
    # separate B-tree index is needed.
    conn.commit()
    click.echo(
        f"  Loaded LLM results for {click.style(str(count), bold=True)} genes "
        f"from {click.style(str(len(gene_files)), bold=True)} files"
    )
