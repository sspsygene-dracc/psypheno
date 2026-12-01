"""Focused unit tests for sq_load and subset_db behaviors."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from processing.central_gene_table import CentralGeneTable, CentralGeneTableEntry
from processing.sq_load import _checkpoint_and_swap, load_db, load_gene_tables
from processing.types.ensembl_gene import EnsemblGene


def _patch_empty_central_gene_table(
    monkeypatch: pytest.MonkeyPatch,
) -> CentralGeneTable:
    table = CentralGeneTable()
    monkeypatch.setattr("processing.central_gene_table._CENTRAL_GENE_TABLE", None)
    monkeypatch.setattr("processing.sq_load.get_central_gene_table", lambda: table)
    monkeypatch.setattr(
        "processing.ensembl_symbol_table.get_central_gene_table", lambda: table
    )
    return table


def test_load_gene_tables_stores_null_on_empty_synonym_intersection_and_sorts_sets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    table = CentralGeneTable()

    e1 = CentralGeneTableEntry(
        row_id=1,
        human_symbol="BRCA1",
        human_entrez_gene=None,
        human_ensembl_gene=EnsemblGene("ENSG00000012048"),
        hgnc_id="HGNC:1100",
        mouse_symbols={"Zfp1", "Brca1"},
        mouse_mgi_accession_ids=set(),
        mouse_ensembl_genes={EnsemblGene("ENSMUSG00000017146")},
        human_synonyms={"OLD_B", "OLD_A"},
        mouse_synonyms={"M_OLD_B", "M_OLD_A"},
        used=True,
        dataset_names={"ds_b", "ds_a"},
        used_human_names={"BRCA1"},  # disjoint from human_synonyms -> empty intersection
        used_mouse_names=set(),  # empty intersection for mouse_synonyms too
        usages={("ds_b", "human", "BRCA1"), ("ds_a", "human", "BRCA1")},
    )
    e2 = CentralGeneTableEntry(
        row_id=2,
        human_symbol="TP53",
        human_entrez_gene=None,
        human_ensembl_gene=EnsemblGene("ENSG00000141510"),
        hgnc_id="HGNC:11998",
        mouse_symbols={"Trp53"},
        mouse_mgi_accession_ids=set(),
        mouse_ensembl_genes=set(),
        human_synonyms={"P53", "LFS1"},
        mouse_synonyms=set(),
        used=True,
        dataset_names={"ds_a"},
        used_human_names={"P53", "LFS1"},
        used_mouse_names=set(),
        usages={("ds_a", "human", "P53"), ("ds_a", "human", "LFS1")},
    )
    table.entries.extend([e1, e2])

    monkeypatch.setattr("processing.sq_load.get_central_gene_table", lambda: table)

    conn = sqlite3.connect(":memory:")
    load_gene_tables(conn, no_index=True)

    row1 = conn.execute(
        "SELECT mouse_symbols, human_synonyms, mouse_synonyms, dataset_names "
        "FROM central_gene WHERE id = 1"
    ).fetchone()
    assert row1 == ("Brca1,Zfp1", None, None, "ds_a,ds_b")

    row2 = conn.execute(
        "SELECT human_synonyms FROM central_gene WHERE id = 2"
    ).fetchone()
    assert row2 == ("LFS1,P53",)
    conn.close()


def test_load_db_aborts_before_swap_when_write_exports_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "sspsygene.db"
    sentinel_conn = sqlite3.connect(db_path)
    sentinel_conn.execute("CREATE TABLE sentinel (v TEXT)")
    sentinel_conn.execute("INSERT INTO sentinel VALUES ('keep-me')")
    sentinel_conn.commit()
    sentinel_conn.close()

    _patch_empty_central_gene_table(monkeypatch)

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("export failed")

    monkeypatch.setattr("processing.sq_load.write_exports", boom)

    with pytest.raises(RuntimeError, match="export failed"):
        load_db(
            db_path,
            table_configs=[],
            skip_gene_descriptions=True,
            no_index=True,
        )

    check = sqlite3.connect(db_path)
    assert check.execute("SELECT v FROM sentinel").fetchall() == [("keep-me",)]
    check.close()
    assert not (tmp_path / "exports").exists()
    assert not (tmp_path / "exports.new").exists()


def test_checkpoint_and_swap_closes_connection_before_replace(tmp_path: Path) -> None:
    staging = tmp_path / "sspsygene.db.new"
    db_name = tmp_path / "sspsygene.db"

    conn = sqlite3.connect(staging)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE t (x INTEGER)")
    conn.execute("INSERT INTO t VALUES (42)")
    conn.commit()
    conn.close()

    _checkpoint_and_swap(staging, db_name)

    assert db_name.exists()
    assert not staging.exists()
    assert not staging.with_name(staging.name + "-wal").exists()
    assert not staging.with_name(staging.name + "-shm").exists()
    assert not db_name.with_name(db_name.name + "-wal").exists()
    assert not db_name.with_name(db_name.name + "-shm").exists()

    verify = sqlite3.connect(db_name)
    assert verify.execute("SELECT x FROM t").fetchall() == [(42,)]
    verify.close()
    db_name.unlink()


def test_db_builders_create_group_writable_dirs_and_attach_special_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import os
    import stat

    from processing.sq_load import run_meta_analysis, run_overview_matrix

    special_dir = tmp_path / "dir with 'quote' ?q #h"
    main_db = special_dir / "src_dir" / "sspsygene.db"
    meta_db = special_dir / "meta_out" / "sspsygene-meta.db"
    overview_db = special_dir / "overview_out" / "sspsygene-overview.db"
    panel = special_dir / "panel.txt"
    special_dir.mkdir(parents=True)
    panel.write_text("TP53\n")

    _patch_empty_central_gene_table(monkeypatch)

    old_umask = os.umask(0o022)
    try:
        load_db(
            main_db,
            table_configs=[],
            skip_gene_descriptions=True,
            no_index=True,
        )
        assert stat.S_IMODE(main_db.parent.stat().st_mode) == 0o2775
        assert stat.S_IMODE(main_db.stat().st_mode) == 0o664
        exports_dir = main_db.parent / "exports"
        assert stat.S_IMODE(exports_dir.stat().st_mode) == 0o2775
        assert stat.S_IMODE((exports_dir / "README.txt").stat().st_mode) == 0o664
        assert stat.S_IMODE((exports_dir / "all-tables.zip").stat().st_mode) == 0o664

        run_meta_analysis(main_db, meta_db, no_index=True, use_r_cache=False)
        assert stat.S_IMODE(meta_db.parent.stat().st_mode) == 0o2775
        assert stat.S_IMODE(meta_db.stat().st_mode) == 0o664

        run_overview_matrix(
            main_db, overview_db, no_index=True, panel_gene_list=panel
        )
        assert stat.S_IMODE(overview_db.parent.stat().st_mode) == 0o2775
        assert stat.S_IMODE(overview_db.stat().st_mode) == 0o664
    finally:
        os.umask(old_umask)


def test_load_db_aborts_when_swap_exports_dir_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_path = tmp_path / "sspsygene.db"
    sentinel_conn = sqlite3.connect(db_path)
    sentinel_conn.execute("CREATE TABLE sentinel (v TEXT)")
    sentinel_conn.execute("INSERT INTO sentinel VALUES ('keep-me')")
    sentinel_conn.commit()
    sentinel_conn.close()

    exports_dir = tmp_path / "exports"
    exports_dir.mkdir()
    readme = exports_dir / "README.txt"
    readme.write_text("keep-exports", encoding="utf-8")
    readme_ino = readme.stat().st_ino

    _patch_empty_central_gene_table(monkeypatch)

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("exports swap failed")

    monkeypatch.setattr("processing.sq_load.swap_exports_dir", boom)

    with pytest.raises(RuntimeError, match="exports swap failed"):
        load_db(
            db_path,
            table_configs=[],
            skip_gene_descriptions=True,
            no_index=True,
        )

    check = sqlite3.connect(db_path)
    assert check.execute("SELECT v FROM sentinel").fetchall() == [("keep-me",)]
    check.close()
    assert readme.read_text(encoding="utf-8") == "keep-exports"
    assert readme.stat().st_ino == readme_ino
    assert not (tmp_path / "sspsygene.db.new").exists()
    assert not (tmp_path / "exports.new").exists()
    assert not (tmp_path / "exports.prev").exists()


@pytest.mark.parametrize("had_existing_exports", [True, False])
def test_load_db_rolls_back_exports_when_checkpoint_and_swap_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    had_existing_exports: bool,
) -> None:
    db_path = tmp_path / "sspsygene.db"
    sentinel_conn = sqlite3.connect(db_path)
    sentinel_conn.execute("CREATE TABLE sentinel (v TEXT)")
    sentinel_conn.execute("INSERT INTO sentinel VALUES ('keep-me')")
    sentinel_conn.commit()
    sentinel_conn.close()

    exports_dir = tmp_path / "exports"
    old_ino: int | None = None
    if had_existing_exports:
        (exports_dir / "tables").mkdir(parents=True)
        old_file = exports_dir / "tables" / "old.tsv"
        old_file.write_text("old-data\n", encoding="utf-8")
        old_ino = old_file.stat().st_ino

    _patch_empty_central_gene_table(monkeypatch)

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("db swap failed")

    monkeypatch.setattr("processing.sq_load._checkpoint_and_swap", boom)

    with pytest.raises(RuntimeError, match="db swap failed"):
        load_db(
            db_path,
            table_configs=[],
            skip_gene_descriptions=True,
            no_index=True,
        )

    check = sqlite3.connect(db_path)
    assert check.execute("SELECT v FROM sentinel").fetchall() == [("keep-me",)]
    check.close()
    if had_existing_exports:
        restored = exports_dir / "tables" / "old.tsv"
        assert restored.read_text(encoding="utf-8") == "old-data\n"
        assert restored.stat().st_ino == old_ino
        assert not (exports_dir / "all-tables.zip").exists()
    else:
        assert not exports_dir.exists()
    assert not (tmp_path / "sspsygene.db.new").exists()
    assert not (tmp_path / "exports.new").exists()
    assert not (tmp_path / "exports.prev").exists()


def test_subset_db_rolls_back_exports_when_checkpoint_and_swap_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from processing.subset_db import subset_db

    src_db = tmp_path / "dev.db"
    src_conn = sqlite3.connect(src_db)
    src_conn.executescript(
        """
        CREATE TABLE data_tables (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            table_name TEXT, dataset TEXT, short_label TEXT, medium_label TEXT,
            long_label TEXT, description TEXT, gene_columns TEXT,
            gene_species TEXT, display_columns TEXT, scalar_columns TEXT,
            link_tables TEXT, links TEXT, categories TEXT, source TEXT,
            assay TEXT, condition TEXT, field_labels TEXT, column_labels TEXT,
            organism TEXT, organism_key TEXT,
            publication_title TEXT,
            publication_first_author TEXT, publication_last_author TEXT,
            publication_author_count INTEGER, publication_authors TEXT,
            publication_year INTEGER, publication_journal TEXT,
            publication_doi TEXT, publication_pmid TEXT,
            publication_sspsygene_grants TEXT,
            pvalue_column TEXT, fdr_column TEXT, effect_column TEXT,
            preprocessing TEXT);
        CREATE TABLE dataset_destinations (
            dataset TEXT NOT NULL, table_name TEXT NOT NULL,
            destination TEXT NOT NULL,
            PRIMARY KEY (dataset, table_name, destination)) WITHOUT ROWID;
        CREATE TABLE changelog_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            table_name TEXT, date TEXT, message TEXT);
        CREATE TABLE central_gene (
            id INTEGER PRIMARY KEY, human_symbol TEXT, human_entrez_gene INTEGER,
            hgnc_id TEXT, mouse_symbols TEXT, mouse_mgi_accession_ids TEXT,
            mouse_ensembl_genes TEXT, human_synonyms TEXT, mouse_synonyms TEXT,
            dataset_names TEXT, num_datasets INTEGER, manually_added BOOLEAN,
            kind TEXT NOT NULL DEFAULT 'gene');
        CREATE TABLE central_gene_usage (
            central_gene_id INTEGER NOT NULL, table_name TEXT NOT NULL,
            species TEXT NOT NULL, matched_name TEXT NOT NULL,
            PRIMARY KEY (central_gene_id, table_name, species, matched_name))
            WITHOUT ROWID;
        CREATE TABLE extra_gene_synonyms (
            id INTEGER PRIMARY KEY AUTOINCREMENT, central_gene_id INTEGER,
            species TEXT, synonym TEXT);
        CREATE TABLE extra_mouse_symbols (
            id INTEGER PRIMARY KEY, symbol TEXT, central_gene_id INTEGER);
        CREATE TABLE ensembl_to_symbol (
            ensembl_id TEXT PRIMARY KEY, symbol TEXT NOT NULL,
            central_gene_id INTEGER NOT NULL, species TEXT NOT NULL);
        CREATE TABLE assay_types (key TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE condition_types (key TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE organism_types (key TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE modalities (
            key TEXT PRIMARY KEY, label TEXT, assay_types TEXT,
            always_show INTEGER, sort_order INTEGER);
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE pub_t (id INTEGER, gene TEXT);
        """
    )
    src_conn.execute(
        "INSERT INTO data_tables (table_name, dataset, display_columns, gene_columns, gene_species) "
        "VALUES ('pub_t', 'pub', 'gene', 'gene', 'human')"
    )
    src_conn.execute("INSERT INTO dataset_destinations VALUES ('pub', 'pub_t', 'prod')")
    src_conn.execute("INSERT INTO pub_t VALUES (1, 'TP53')")
    src_conn.execute(
        "INSERT INTO central_gene (id, human_symbol, dataset_names, num_datasets, manually_added) "
        "VALUES (1, 'TP53', 'pub_t', 1, 0)"
    )
    src_conn.execute("INSERT INTO central_gene_usage VALUES (1, 'pub_t', 'human', 'TP53')")
    src_conn.commit()
    src_conn.close()

    dst_db = tmp_path / "prod.db"
    dst_conn = sqlite3.connect(dst_db)
    dst_conn.execute("CREATE TABLE sentinel (v TEXT)")
    dst_conn.execute("INSERT INTO sentinel VALUES ('keep-prod')")
    dst_conn.commit()
    dst_conn.close()

    dst_exports = tmp_path / "prod-exports"
    dst_exports.mkdir()
    old_readme = dst_exports / "README.txt"
    old_readme.write_text("old-prod-exports", encoding="utf-8")
    old_ino = old_readme.stat().st_ino

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("subset db swap failed")

    monkeypatch.setattr("processing.subset_db.checkpoint_and_swap", boom)

    with pytest.raises(RuntimeError, match="subset db swap failed"):
        subset_db(
            src_db,
            dst_db,
            "prod",
            exports_dir=dst_exports,
            verify=False,
        )

    check = sqlite3.connect(dst_db)
    assert check.execute("SELECT v FROM sentinel").fetchall() == [("keep-prod",)]
    check.close()
    assert old_readme.read_text(encoding="utf-8") == "old-prod-exports"
    assert old_readme.stat().st_ino == old_ino
    assert not (tmp_path / "prod.db.new").exists()
    assert not (tmp_path / "prod-exports.new").exists()
    assert not (tmp_path / "prod-exports.prev").exists()


def test_new_sqlite3_uses_logger_attribute(tmp_path: Path) -> None:
    import logging

    from processing.new_sqlite3 import NewSqlite3

    log = logging.getLogger("test_new_sqlite3")
    db_file = tmp_path / "test.db"
    with NewSqlite3(db_file, log) as nsq:
        assert nsq.logger is log
        assert not hasattr(nsq, "loggger")
        nsq.cursor.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")


def test_sq_load_directly_reexports_meta_runner_symbols() -> None:
    import inspect

    from processing import sq_load
    from processing.combined_pvalues import runner

    assert sq_load.run_meta_analysis is runner.run_meta_analysis
    assert sq_load._write_meta_analysis_info is runner._write_meta_analysis_info
    assert sq_load.META_SCHEMA_VERSION == runner.META_SCHEMA_VERSION
    assert "def run_meta_analysis" in inspect.getsource(sq_load.run_meta_analysis)


def test_combined_writer_and_llm_loader_skip_redundant_pk_indexes(
    tmp_path: Path,
) -> None:
    import json

    from processing.combined_pvalues.data import CollectedPvalues, GeneCombinedPvalues
    from processing.combined_pvalues.writer import write_combined_results
    from processing.loaders import load_llm_search_results

    conn = sqlite3.connect(":memory:")
    try:
        pvals = CollectedPvalues()
        pvals.all_pvalues[1] = [0.01]
        pvals.per_table[1]["t1"] = [0.01]
        write_combined_results(
            conn,
            "gene_combined_pvalues_target",
            pvals,
            {1: GeneCombinedPvalues(0.01, 0.02, 0.01, 0.02, 0.01, 0.02)},
            no_index=False,
        )
        idx = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index' "
            "AND tbl_name='gene_combined_pvalues_target' AND sql IS NOT NULL"
        ).fetchall()
        assert idx == []

        llm_dir = tmp_path / "llm_gene_results"
        llm_dir.mkdir()
        (llm_dir / "1.json").write_text(
            json.dumps({"central_gene_id": 1, "summary": "ok"}),
            encoding="utf-8",
        )
        load_llm_search_results(conn, tmp_path, no_index=False)
        llm_idx = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index' "
            "AND tbl_name='llm_gene_results' AND sql IS NOT NULL"
        ).fetchall()
        assert llm_idx == []
    finally:
        conn.close()


def test_run_overview_matrix_delegates_to_overview_matrix_module(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.overview_matrix as om
    from processing.sq_load import run_overview_matrix

    calls: list[tuple[tuple[object, ...], dict[str, object]]] = []

    def fake_run(*args: object, **kwargs: object) -> None:
        calls.append((args, kwargs))

    monkeypatch.setattr(om, "run_overview_matrix", fake_run, raising=False)

    main_db = tmp_path / "main.db"
    overview_db = tmp_path / "overview.db"
    panel = tmp_path / "panel.txt"
    run_overview_matrix(
        main_db,
        overview_db,
        no_index=True,
        min_groups=3,
        panel_gene_list=panel,
        all_destinations=True,
    )
    assert len(calls) == 1
    assert calls[0][0] == (main_db, overview_db)
    assert calls[0][1] == {
        "no_index": True,
        "min_groups": 3,
        "panel_gene_list": panel,
        "all_destinations": True,
    }
