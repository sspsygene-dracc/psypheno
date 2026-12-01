"""Tests for processing.exports (static export dir + metadata-only export_files).

We hand-build a minimal SQLite DB that mirrors the schema produced by
sq_load (data_tables row + matching dynamic table + ensembl_to_symbol)
and assert the resulting static files on disk and metadata rows in
`export_files`. Decouples this layer from the full sq_load pipeline.
"""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import stat
import time
import zipfile
from pathlib import Path

import pytest
import yaml

from processing.exports import resolve_exports_dir, write_exports

_DATA_TABLES_DDL = """
CREATE TABLE data_tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_name TEXT,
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
    preprocessing TEXT,
    export_input_hash TEXT
)
"""

_ENSEMBL_DDL = """
CREATE TABLE ensembl_to_symbol (
    ensembl_id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    central_gene_id INTEGER NOT NULL,
    species TEXT NOT NULL
)
"""


def _insert_table_row(
    conn: sqlite3.Connection,
    table_name: str,
    *,
    export_input_hash: str | None = "hash-1",
    preprocessing: str | None = None,
) -> None:
    if preprocessing is None:
        preprocessing = json.dumps(
            {
                "generated": "2026-05-05T00:00:00Z",
                "actions": [{"kind": "read_csv"}],
            }
        )
    conn.execute(
        """INSERT INTO data_tables (
            table_name, short_label, medium_label, long_label, description,
            gene_columns, gene_species, display_columns, scalar_columns,
            link_tables, links, categories, source, assay, condition,
            field_labels, organism, organism_key,
            publication_title,
            publication_first_author, publication_last_author,
            publication_author_count, publication_authors, publication_year,
            publication_journal, publication_doi, publication_pmid,
            publication_sspsygene_grants,
            pvalue_column, fdr_column, effect_column, preprocessing,
            export_input_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            table_name,
            f"{table_name}_short",
            f"{table_name}_medium",
            f"{table_name}_long",
            "A minimal hand-built fixture row.",
            "gene",
            "mouse",
            "id,gene,score",
            "score",
            "gene:gene:perturbed",
            json.dumps([{"url": "https://example.test", "label": "Example"}]),
            "test fixture",
            "Test fixture",
            "perturbation",
            "asd",
            json.dumps({"score": "Effect score"}),
            "Mus musculus (test fixture)",
            "mouse",
            "A tiny hand-built fixture publication",
            "Doe",
            "Roe",
            2,
            json.dumps(["Doe", "Roe"]),
            2024,
            "Test Journal",
            "10.0/test.0001",
            "12345678",
            json.dumps(["R01HG000000"]),
            None,
            None,
            "score",
            preprocessing,
            export_input_hash,
        ),
    )


def _seed_minimal_db(db_path: Path) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(_DATA_TABLES_DDL)
        conn.executescript(_ENSEMBL_DDL)
        _insert_table_row(conn, "tiny_table")
        conn.executescript(
            "CREATE TABLE tiny_table (id INTEGER, gene TEXT, score REAL)"
        )
        conn.executemany(
            "INSERT INTO tiny_table (id, gene, score) VALUES (?, ?, ?)",
            [(0, "Foxg1", 1.5), (1, "Trp53", -0.8), (2, "ENSMUSG00000059552", 0.0)],
        )
        conn.execute(
            "INSERT INTO ensembl_to_symbol VALUES (?, ?, ?, ?)",
            ("ENSMUSG00000059552", "Trp53", 100, "mouse"),
        )
        conn.commit()
    finally:
        conn.close()


def test_write_exports_writes_disk_tree_and_metadata_only_rows(
    tmp_path: Path,
) -> None:
    db = tmp_path / "tiny.db"
    _seed_minimal_db(db)

    old_umask = os.umask(0o022)
    try:
        before = int(time.time())
        write_exports(db)
        after = int(time.time())
    finally:
        os.umask(old_umask)

    exports_dir = tmp_path / "exports"
    assert exports_dir.is_dir()
    assert stat.S_IMODE(exports_dir.stat().st_mode) == 0o2775
    assert stat.S_IMODE((exports_dir / "tables").stat().st_mode) == 0o2775
    assert stat.S_IMODE((exports_dir / "metadata").stat().st_mode) == 0o2775
    assert stat.S_IMODE((exports_dir / "preprocessing").stat().st_mode) == 0o2775

    conn = sqlite3.connect(db)
    try:
        cols = {
            r[1] for r in conn.execute("PRAGMA table_info(export_files)").fetchall()
        }
        assert cols == {"path", "content_type", "size", "sha256", "last_modified"}
        assert "content" not in cols

        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT path, content_type, size, sha256, last_modified "
            "FROM export_files ORDER BY path"
        ).fetchall()
    finally:
        conn.close()

    by_path = {r["path"]: r for r in rows}

    expected_paths = {
        "tables/tiny_table.tsv",
        "metadata/tiny_table.yaml",
        "preprocessing/tiny_table.yaml",
        "ensembl_to_symbol.tsv",
        "manifest.tsv",
        "README.txt",
        "all-tables.zip",
    }
    assert set(by_path) == expected_paths

    # Per-row sanity: file exists on disk with matching size, sha256, 0664 perms.
    for r in rows:
        disk_path = exports_dir / r["path"]
        assert disk_path.is_file()
        assert stat.S_IMODE(disk_path.stat().st_mode) == 0o664
        raw = disk_path.read_bytes()
        assert r["size"] == len(raw)
        assert r["sha256"] == hashlib.sha256(raw).hexdigest()
        assert before <= r["last_modified"] <= after

    assert by_path["tables/tiny_table.tsv"]["content_type"].startswith(
        "text/tab-separated-values"
    )
    assert by_path["all-tables.zip"]["content_type"] == "application/zip"
    assert by_path["README.txt"]["content_type"].startswith("text/plain")
    assert by_path["metadata/tiny_table.yaml"]["content_type"].startswith(
        "application/x-yaml"
    )

    # The TSV on disk has the display columns + ENSG -> symbol substitution.
    tsv = (exports_dir / "tables/tiny_table.tsv").read_text(encoding="utf-8")
    lines = tsv.splitlines()
    assert lines[0] == "id\tgene\tscore"
    assert lines[1] == "0\tFoxg1\t1.5"
    assert lines[3].split("\t")[1] == "Trp53"

    # Metadata YAML is a valid YAML doc with the expected keys.
    md = yaml.safe_load((exports_dir / "metadata/tiny_table.yaml").read_text())
    assert md["table"] == "tiny_table"
    assert md["short_label"] == "tiny_table_short"
    assert md["display_columns"] == ["id", "gene", "score"]
    assert md["publication"]["doi"] == "10.0/test.0001"

    # Preprocessing YAML round-trips the JSON we stored.
    pp = yaml.safe_load((exports_dir / "preprocessing/tiny_table.yaml").read_text())
    assert pp["actions"] == [{"kind": "read_csv"}]

    # Manifest has a header row + one data row.
    manifest = (exports_dir / "manifest.tsv").read_text(encoding="utf-8").splitlines()
    assert manifest[0].split("\t")[0] == "table_name"
    assert manifest[1].split("\t")[0] == "tiny_table"

    # ensembl_to_symbol.tsv mirrors the source table.
    ets = (exports_dir / "ensembl_to_symbol.tsv").read_text(encoding="utf-8").splitlines()
    assert ets[0] == "ensembl_id\tsymbol\tcentral_gene_id\tspecies"
    assert ets[1] == "ENSMUSG00000059552\tTrp53\t100\tmouse"

    # all-tables.zip is a valid zip containing the per-table files (not itself).
    with zipfile.ZipFile(exports_dir / "all-tables.zip") as zf:
        names = set(zf.namelist())
    assert "tables/tiny_table.tsv" in names
    assert "metadata/tiny_table.yaml" in names
    assert "manifest.tsv" in names
    assert "README.txt" in names
    assert "all-tables.zip" not in names


def test_write_exports_omits_preprocessing_when_null(tmp_path: Path) -> None:
    """Tables without a preprocessing JSON shouldn't get a preprocessing/*.yaml."""
    db = tmp_path / "tiny.db"
    _seed_minimal_db(db)

    conn = sqlite3.connect(db)
    try:
        conn.execute(
            "UPDATE data_tables SET preprocessing = NULL WHERE table_name = ?",
            ("tiny_table",),
        )
        conn.commit()
    finally:
        conn.close()

    write_exports(db)

    conn = sqlite3.connect(db)
    try:
        paths = {r[0] for r in conn.execute("SELECT path FROM export_files")}
    finally:
        conn.close()

    assert "preprocessing/tiny_table.yaml" not in paths
    assert not (tmp_path / "exports" / "preprocessing" / "tiny_table.yaml").exists()
    assert "tables/tiny_table.tsv" in paths


def test_write_exports_incremental_hardlinks_unchanged_and_rebuilds_changed(
    tmp_path: Path,
) -> None:
    db = tmp_path / "inc.db"
    conn = sqlite3.connect(db)
    try:
        conn.executescript(_DATA_TABLES_DDL)
        conn.executescript(_ENSEMBL_DDL)
        _insert_table_row(conn, "tbl_a", export_input_hash="hash-a-1")
        _insert_table_row(conn, "tbl_b", export_input_hash="hash-b-1")
        conn.executescript(
            "CREATE TABLE tbl_a (id INTEGER, gene TEXT, score REAL);"
            "CREATE TABLE tbl_b (id INTEGER, gene TEXT, score REAL);"
        )
        conn.execute("INSERT INTO tbl_a VALUES (0, 'Foxg1', 1.0)")
        conn.execute("INSERT INTO tbl_b VALUES (0, 'Tbr1', 2.0)")
        conn.execute(
            "INSERT INTO ensembl_to_symbol VALUES ('ENSMUSG00000059552', 'Trp53', 1, 'mouse')"
        )
        conn.commit()
    finally:
        conn.close()

    write_exports(db)
    exports_dir = tmp_path / "exports"
    ino_a_1 = (exports_dir / "tables" / "tbl_a.tsv").stat().st_ino
    ino_b_1 = (exports_dir / "tables" / "tbl_b.tsv").stat().st_ino
    ino_zip_1 = (exports_dir / "all-tables.zip").stat().st_ino

    # Unchanged rerun: every file + zip preserves its inode via hardlink.
    write_exports(db)
    assert (exports_dir / "tables" / "tbl_a.tsv").stat().st_ino == ino_a_1
    assert (exports_dir / "tables" / "tbl_b.tsv").stat().st_ino == ino_b_1
    assert (exports_dir / "all-tables.zip").stat().st_ino == ino_zip_1

    # Mutate tbl_b only: tbl_a keeps its inode, while tbl_b and all-tables.zip rebuild.
    conn = sqlite3.connect(db)
    try:
        conn.execute("INSERT INTO tbl_b VALUES (1, 'Tcf4', 3.0)")
        conn.execute(
            "UPDATE data_tables SET export_input_hash = 'hash-b-2' WHERE table_name = 'tbl_b'"
        )
        conn.commit()
    finally:
        conn.close()

    write_exports(db)
    assert (exports_dir / "tables" / "tbl_a.tsv").stat().st_ino == ino_a_1
    assert (exports_dir / "tables" / "tbl_b.tsv").stat().st_ino != ino_b_1
    assert (exports_dir / "all-tables.zip").stat().st_ino != ino_zip_1
    assert "Tcf4" in (exports_dir / "tables" / "tbl_b.tsv").read_text(encoding="utf-8")


def test_write_exports_skips_sqlite_scan_when_export_input_hash_matches(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.exports as exports_mod

    db1 = tmp_path / "v1.db"
    db2 = tmp_path / "v2.db"
    for db_p, b_hash, b_extra in (
        (db1, "hash-b-1", None),
        (db2, "hash-b-2", (1, "Tcf4", 3.0)),
    ):
        conn = sqlite3.connect(db_p)
        try:
            conn.executescript(_DATA_TABLES_DDL)
            conn.executescript(_ENSEMBL_DDL)
            _insert_table_row(conn, "tbl_a", export_input_hash="hash-a-1")
            _insert_table_row(conn, "tbl_b", export_input_hash=b_hash)
            conn.executescript(
                "CREATE TABLE tbl_a (id INTEGER, gene TEXT, score REAL);"
                "CREATE TABLE tbl_b (id INTEGER, gene TEXT, score REAL);"
            )
            conn.execute("INSERT INTO tbl_a VALUES (0, 'Foxg1', 1.0)")
            conn.execute("INSERT INTO tbl_b VALUES (0, 'Tbr1', 2.0)")
            if b_extra is not None:
                conn.execute("INSERT INTO tbl_b VALUES (?, ?, ?)", b_extra)
            conn.execute(
                "INSERT INTO ensembl_to_symbol VALUES ('ENSMUSG00000059552', 'Trp53', 1, 'mouse')"
            )
            conn.commit()
        finally:
            conn.close()

    exports_dir = tmp_path / "exports"
    write_exports(db1, exports_dir=exports_dir, swap=False)

    streamed: list[str] = []
    real_stream = exports_mod._stream_table_tsv_to_file

    def spy_stream(conn, table_row, symbol_map, out_path):
        streamed.append(table_row["table_name"])
        return real_stream(conn, table_row, symbol_map, out_path)

    monkeypatch.setattr(exports_mod, "_stream_table_tsv_to_file", spy_stream)
    staged = tmp_path / "exports.new"
    write_exports(
        db2,
        exports_dir=staged,
        prev_exports_dir=exports_dir,
        prev_db_path=db1,
        swap=False,
    )
    assert streamed == ["tbl_b"]
    assert (staged / "tables" / "tbl_a.tsv").stat().st_ino == (
        exports_dir / "tables" / "tbl_a.tsv"
    ).stat().st_ino


def test_resolve_exports_dir_isolates_subsets_and_honors_matching_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dev_db = tmp_path / "sspsygene.db"
    prod_subset_db = tmp_path / "sspsygene-prod.db"
    int_subset_db = tmp_path / "sspsygene-int.db"
    custom_exports = tmp_path / "custom_exports"

    monkeypatch.setenv("SSPSYGENE_DATA_DB", str(dev_db))
    monkeypatch.setenv("SSPSYGENE_EXPORTS_DIR", str(custom_exports))

    # Matching dev DB honors SSPSYGENE_EXPORTS_DIR.
    assert resolve_exports_dir(dev_db) == custom_exports
    # Subset DBs in the same directory never inherit dev's SSPSYGENE_EXPORTS_DIR.
    assert resolve_exports_dir(prod_subset_db) == tmp_path / "sspsygene-prod-exports"
    assert resolve_exports_dir(int_subset_db) == tmp_path / "sspsygene-int-exports"
    # A different site's DB (e.g. verify-destination prod/...) never inherits dev's env.
    other_db = tmp_path / "prod_site" / "sspsygene.db"
    assert resolve_exports_dir(other_db) == other_db.parent / "exports"

    # prefer_staged picks .new when db ends in .new and staged exports exists.
    staged_custom = custom_exports.with_name(custom_exports.name + ".new")
    staged_custom.mkdir()
    assert resolve_exports_dir(dev_db.with_name("sspsygene.db.new"), prefer_staged=True) == staged_custom


def test_stream_table_rows_rejects_unsafe_identifiers(tmp_path: Path) -> None:
    from processing.exports import _stream_table_rows

    conn = sqlite3.connect(":memory:")
    try:
        with pytest.raises(ValueError, match="Invalid SQL identifier"):
            list(_stream_table_rows(conn, "bad]table", ["id"]))
        with pytest.raises(ValueError, match="Invalid SQL identifier"):
            list(_stream_table_rows(conn, "tiny_table", ["id;DROP TABLE x"]))
    finally:
        conn.close()


def test_write_exports_swap_failure_leaves_db_and_old_exports_untouched(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.exports as exports_mod

    db = tmp_path / "tiny.db"
    _seed_minimal_db(db)
    write_exports(db)

    exports_dir = tmp_path / "exports"
    tsv_path = exports_dir / "tables" / "tiny_table.tsv"
    old_tsv = tsv_path.read_text(encoding="utf-8")
    old_ino = tsv_path.stat().st_ino

    conn = sqlite3.connect(db)
    try:
        old_rows = conn.execute(
            "SELECT path, size, sha256 FROM export_files ORDER BY path"
        ).fetchall()
        conn.execute("INSERT INTO tiny_table VALUES (3, 'Tcf4', 2.5)")
        conn.commit()
    finally:
        conn.close()

    def boom(*_args: object, **_kwargs: object) -> None:
        raise RuntimeError("swap failed")

    monkeypatch.setattr(exports_mod, "swap_exports_dir", boom)

    with pytest.raises(RuntimeError, match="swap failed"):
        write_exports(db)

    assert tsv_path.read_text(encoding="utf-8") == old_tsv
    assert tsv_path.stat().st_ino == old_ino
    assert not (tmp_path / "exports.new").exists()
    assert not (tmp_path / "exports.prev").exists()

    conn = sqlite3.connect(db)
    try:
        assert (
            conn.execute(
                "SELECT path, size, sha256 FROM export_files ORDER BY path"
            ).fetchall()
            == old_rows
        )
    finally:
        conn.close()


def test_write_exports_rejects_symlinked_exports_dir_before_touching_db(
    tmp_path: Path,
) -> None:
    import shutil

    db = tmp_path / "tiny.db"
    _seed_minimal_db(db)
    write_exports(db)

    conn = sqlite3.connect(db)
    try:
        old_rows = conn.execute(
            "SELECT path, size, sha256 FROM export_files ORDER BY path"
        ).fetchall()
        conn.execute("INSERT INTO tiny_table VALUES (3, 'Tcf4', 2.5)")
        conn.commit()
    finally:
        conn.close()

    exports_dir = tmp_path / "exports"
    real_target = tmp_path / "real_exports"
    shutil.move(str(exports_dir), str(real_target))
    exports_dir.symlink_to(real_target)

    with pytest.raises(RuntimeError, match="symlinked exports dir"):
        write_exports(db)

    assert exports_dir.is_symlink()
    assert not (tmp_path / "exports.new").exists()

    conn = sqlite3.connect(db)
    try:
        assert (
            conn.execute(
                "SELECT path, size, sha256 FROM export_files ORDER BY path"
            ).fetchall()
            == old_rows
        )
    finally:
        conn.close()


def test_write_exports_commit_failure_rolls_back_db_and_restores_exports(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import processing.exports as exports_mod

    db = tmp_path / "tiny.db"
    _seed_minimal_db(db)
    write_exports(db)

    exports_dir = tmp_path / "exports"
    tsv_path = exports_dir / "tables" / "tiny_table.tsv"
    old_tsv = tsv_path.read_text(encoding="utf-8")
    old_ino = tsv_path.stat().st_ino

    conn = sqlite3.connect(db)
    try:
        old_rows = conn.execute(
            "SELECT path, size, sha256 FROM export_files ORDER BY path"
        ).fetchall()
        conn.execute("INSERT INTO tiny_table VALUES (3, 'Tcf4', 2.5)")
        conn.commit()
    finally:
        conn.close()

    def fail_after_ddl(c: sqlite3.Connection, _entries: object) -> None:
        exports_mod._ensure_export_files_table(c)
        raise RuntimeError("sqlite record failed")

    monkeypatch.setattr(exports_mod, "_record_export_files", fail_after_ddl)

    with pytest.raises(RuntimeError, match="sqlite record failed"):
        write_exports(db)

    assert tsv_path.read_text(encoding="utf-8") == old_tsv
    assert tsv_path.stat().st_ino == old_ino
    assert not (tmp_path / "exports.new").exists()
    assert not (tmp_path / "exports.prev").exists()

    conn = sqlite3.connect(db)
    try:
        assert (
            conn.execute(
                "SELECT path, size, sha256 FROM export_files ORDER BY path"
            ).fetchall()
            == old_rows
        )
    finally:
        conn.close()
