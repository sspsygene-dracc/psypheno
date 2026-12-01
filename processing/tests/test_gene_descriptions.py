"""Tests for processing.gene_descriptions (permissions, staging swap, ATTACH)."""

from __future__ import annotations

import gzip
import os
import sqlite3
import stat
from pathlib import Path
from types import SimpleNamespace

import pytest

from processing import gene_descriptions
from processing.gene_descriptions import (
    _parse_entrez_gene_id,
    _parse_summary,
    build_descriptions_db,
    copy_gene_descriptions,
)


def _write_gbff_gz(path: Path, records_text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wt") as f:
        f.write(records_text)


def _fake_record(entrez_id: int, summary: str) -> object:
    feat = SimpleNamespace(type="gene", qualifiers={"db_xref": [f"GeneID:{entrez_id}"]})
    return SimpleNamespace(
        features=[feat],
        annotations={"comment": f"Summary: {summary}."},
    )


def test_build_descriptions_db_sets_group_writable_perms_and_cleans_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    gbff = tmp_path / "homology" / "GRCh38_latest_rna.gbff.gz"
    _write_gbff_gz(gbff, "stub")

    monkeypatch.setattr(
        gene_descriptions.SeqIO,
        "parse",
        lambda _f, _fmt: iter([_fake_record(1234, "Important gene")]),
    )

    old_umask = os.umask(0o022)
    try:
        db_path = build_descriptions_db(tmp_path)
    finally:
        os.umask(old_umask)

    assert db_path == tmp_path / "db" / "gene_descriptions.db"
    assert stat.S_IMODE(db_path.parent.stat().st_mode) == 0o2775
    assert stat.S_IMODE(db_path.stat().st_mode) == 0o664
    assert not db_path.with_name(db_path.name + ".new").exists()

    conn = sqlite3.connect(db_path)
    try:
        rows = conn.execute(
            "SELECT entrez_gene_id, description FROM gene_descriptions_source"
        ).fetchall()
    finally:
        conn.close()
    assert rows == [(1234, "Important gene.")]


def test_build_descriptions_db_sets_perms_on_downloaded_gbff(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def fake_urlretrieve(_url: str, dest: Path, reporthook=None) -> tuple[Path, None]:
        _write_gbff_gz(dest, "stub")
        os.chmod(dest, 0o600)
        return dest, None

    monkeypatch.setattr(gene_descriptions.urllib.request, "urlretrieve", fake_urlretrieve)
    monkeypatch.setattr(
        gene_descriptions.SeqIO,
        "parse",
        lambda _f, _fmt: iter([_fake_record(42, "Downloaded summary")]),
    )

    old_umask = os.umask(0o022)
    try:
        build_descriptions_db(tmp_path)
    finally:
        os.umask(old_umask)

    gbff = tmp_path / "homology" / "GRCh38_latest_rna.gbff.gz"
    assert stat.S_IMODE(gbff.parent.stat().st_mode) == 0o2775
    assert stat.S_IMODE(gbff.stat().st_mode) == 0o664


def test_build_descriptions_db_preserves_existing_db_and_cleans_staging_on_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    gbff = tmp_path / "homology" / "GRCh38_latest_rna.gbff.gz"
    _write_gbff_gz(gbff, "stub")
    db_path = tmp_path / "db" / "gene_descriptions.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    conn.execute(
        "CREATE TABLE gene_descriptions_source "
        "(entrez_gene_id INTEGER PRIMARY KEY, description TEXT)"
    )
    conn.execute("INSERT INTO gene_descriptions_source VALUES (99, 'Keep existing')")
    conn.commit()
    conn.close()

    def failing_parse(_f, _fmt):
        yield _fake_record(1, "Partial")
        raise RuntimeError("parse boom")

    monkeypatch.setattr(gene_descriptions.SeqIO, "parse", failing_parse)

    with pytest.raises(RuntimeError, match="parse boom"):
        build_descriptions_db(tmp_path)

    assert not db_path.with_name(db_path.name + ".new").exists()
    check = sqlite3.connect(db_path)
    try:
        rows = check.execute(
            "SELECT entrez_gene_id, description FROM gene_descriptions_source"
        ).fetchall()
    finally:
        check.close()
    assert rows == [(99, "Keep existing")]


def test_copy_gene_descriptions_handles_special_chars_in_path(tmp_path: Path) -> None:
    special_dir = tmp_path / "dir with 'quotes' ?and #hash"
    db_path = special_dir / "db" / "gene_descriptions.db"
    db_path.parent.mkdir(parents=True)
    src = sqlite3.connect(db_path)
    src.execute(
        "CREATE TABLE gene_descriptions_source "
        "(entrez_gene_id INTEGER PRIMARY KEY, description TEXT)"
    )
    src.execute("INSERT INTO gene_descriptions_source VALUES (7157, 'Tumor protein p53')")
    src.commit()
    src.close()

    main_db = special_dir / "main.db"
    conn = sqlite3.connect(f"{main_db.resolve().as_uri()}?mode=rwc", uri=True)
    try:
        conn.execute(
            "CREATE TABLE central_gene (id INTEGER PRIMARY KEY, human_entrez_gene INTEGER)"
        )
        conn.execute("INSERT INTO central_gene VALUES (1, 7157)")
        copy_gene_descriptions(conn, special_dir, no_index=True)
        rows = conn.execute(
            "SELECT central_gene_id, description FROM gene_descriptions"
        ).fetchall()
    finally:
        conn.close()
    assert rows == [(1, "Tumor protein p53")]


def test_parse_summary_handles_multiline_and_missing() -> None:
    single = SimpleNamespace(annotations={"comment": "Summary: Single line."})
    assert _parse_summary(single) == "Single line."

    multiline = SimpleNamespace(
        annotations={
            "comment": (
                "REVIEWED REFSEQ: metadata\n"
                "Summary: First sentence.\n"
                "Second line [provided by RefSeq, Jul 2008].\n"
                "Publication Note: Should not be included."
            )
        }
    )
    assert (
        _parse_summary(multiline)
        == "First sentence. Second line [provided by RefSeq, Jul 2008]."
    )

    no_summary = SimpleNamespace(annotations={"comment": "REVIEWED REFSEQ: no summary"})
    assert _parse_summary(no_summary) is None

    empty = SimpleNamespace(annotations={})
    assert _parse_summary(empty) is None


def test_parse_entrez_gene_id_extracts_from_gene_feature() -> None:
    cds_only = SimpleNamespace(
        features=[SimpleNamespace(type="CDS", qualifiers={"db_xref": ["GeneID:999"]})]
    )
    assert _parse_entrez_gene_id(cds_only) is None

    bad_and_good = SimpleNamespace(
        features=[
            SimpleNamespace(type="CDS", qualifiers={"db_xref": ["GeneID:111"]}),
            SimpleNamespace(
                type="gene",
                qualifiers={"db_xref": ["HGNC:HGNC:11998", "GeneID:bad", "GeneID:7157"]},
            ),
        ]
    )
    assert _parse_entrez_gene_id(bad_and_good) == 7157


def test_copy_gene_descriptions_joins_matching_genes_and_skips_when_absent(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # 1. Graceful skip when gene_descriptions.db does not exist
    conn_skip = sqlite3.connect(":memory:")
    try:
        conn_skip.execute(
            "CREATE TABLE central_gene (id INTEGER PRIMARY KEY, human_entrez_gene INTEGER)"
        )
        copy_gene_descriptions(conn_skip, tmp_path)
        exists = conn_skip.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='gene_descriptions'"
        ).fetchone()
        assert exists is None
    finally:
        conn_skip.close()
    assert "No gene_descriptions.db found" in capsys.readouterr().out

    # 2. Happy path copies only matching human_entrez_gene rows and builds index
    desc_db = tmp_path / "db" / "gene_descriptions.db"
    desc_db.parent.mkdir(parents=True)
    src = sqlite3.connect(desc_db)
    src.execute(
        "CREATE TABLE gene_descriptions_source "
        "(entrez_gene_id INTEGER PRIMARY KEY, description TEXT)"
    )
    src.executemany(
        "INSERT INTO gene_descriptions_source VALUES (?, ?)",
        [(7157, "TP53 summary"), (999999, "Unmatched summary")],
    )
    src.commit()
    src.close()

    main_db = tmp_path / "main.db"
    conn = sqlite3.connect(f"{main_db.resolve().as_uri()}?mode=rwc", uri=True)
    try:
        conn.execute(
            "CREATE TABLE central_gene (id INTEGER PRIMARY KEY, human_entrez_gene INTEGER)"
        )
        conn.executemany(
            "INSERT INTO central_gene VALUES (?, ?)",
            [(1, 7157), (2, None), (3, 12345)],
        )
        copy_gene_descriptions(conn, tmp_path, no_index=False)
        rows = conn.execute(
            "SELECT central_gene_id, description FROM gene_descriptions"
        ).fetchall()
        idx = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='gene_descriptions_idx'"
        ).fetchone()
        pk_col = conn.execute(
            "SELECT name, pk FROM pragma_table_info('gene_descriptions') WHERE pk > 0"
        ).fetchall()
    finally:
        conn.close()

    assert rows == [(1, "TP53 summary")]
    assert idx is None
    assert pk_col == [("central_gene_id", 1)]
