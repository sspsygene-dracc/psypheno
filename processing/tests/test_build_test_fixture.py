"""Tests for processing/scripts/build_test_fixture.py."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))
import build_test_fixture  # noqa: E402


def _make_split_dbs(tmp_path: Path, *, with_meta: bool = True) -> tuple[Path, Path]:
    main_db = tmp_path / "sspsygene.db"
    meta_db = tmp_path / "sspsygene-meta.db"

    conn = sqlite3.connect(main_db)
    conn.execute(
        "CREATE TABLE data_tables (table_name TEXT, link_tables TEXT)"
    )
    conn.execute(
        "CREATE TABLE small_pert__link (id INTEGER, central_gene_id INTEGER)"
    )
    conn.executemany(
        "INSERT INTO small_pert__link VALUES (?, ?)", [(1, 30), (2, 31)]
    )
    conn.execute(
        "INSERT INTO data_tables VALUES ('small_pert', 'gene:small_pert__link:perturbed')"
    )
    conn.commit()
    conn.close()

    if with_meta:
        mconn = sqlite3.connect(meta_db)
        mconn.execute(
            "CREATE TABLE gene_combined_pvalues_target "
            "(central_gene_id INTEGER, fisher_pvalue REAL)"
        )
        mconn.execute(
            "CREATE TABLE gene_combined_pvalues_perturbed "
            "(central_gene_id INTEGER, cauchy_pvalue REAL)"
        )
        mconn.execute(
            "INSERT INTO gene_combined_pvalues_target VALUES (10, 1e-5)"
        )
        mconn.execute(
            "INSERT INTO gene_combined_pvalues_perturbed VALUES (20, 2e-4)"
        )
        mconn.commit()
        mconn.close()

    return main_db, meta_db


def test_build_test_fixture_reads_sibling_meta_db_outside_repo(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    main_db, _meta_db = _make_split_dbs(tmp_path, with_meta=True)
    out_json = tmp_path / "fixture.json"

    monkeypatch.delenv("SSPSYGENE_META_DB", raising=False)
    monkeypatch.setattr(
        sys,
        "argv",
        ["build_test_fixture.py", "--db", str(main_db), "--out", str(out_json)],
    )
    rc = build_test_fixture.main()
    assert rc == 0

    payload = json.loads(out_json.read_text(encoding="utf-8"))
    assert payload["central_gene_ids"] == [10, 20, 30, 31]
    assert payload["generated_from"] == str(main_db)


def test_build_test_fixture_missing_meta_db_returns_nonzero(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    main_db, meta_db = _make_split_dbs(tmp_path, with_meta=False)
    out_json = tmp_path / "fixture.json"

    monkeypatch.delenv("SSPSYGENE_META_DB", raising=False)
    monkeypatch.setattr(
        sys,
        "argv",
        ["build_test_fixture.py", "--db", str(main_db), "--out", str(out_json)],
    )
    rc = build_test_fixture.main()
    assert rc == 1
    assert not out_json.exists()
    err = capsys.readouterr().err
    assert str(meta_db) in err
    assert "--meta-db" in err
