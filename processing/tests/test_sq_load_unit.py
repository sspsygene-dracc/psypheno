"""Focused unit tests for sq_load and subset_db behaviors."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest

from processing.central_gene_table import CentralGeneTable, CentralGeneTableEntry
from processing.sq_load import _checkpoint_and_swap, load_db, load_gene_tables
from processing.types.ensembl_gene import EnsemblGene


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

    monkeypatch.setattr(
        "processing.sq_load.get_central_gene_table", lambda: CentralGeneTable()
    )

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

    monkeypatch.setattr(
        "processing.sq_load.get_central_gene_table", lambda: CentralGeneTable()
    )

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
