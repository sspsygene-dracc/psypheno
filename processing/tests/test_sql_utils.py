"""Tests for processing.sql_utils.sanitize_identifier."""

from __future__ import annotations

import pytest

from processing.sql_utils import (
    finite_numeric_sql,
    quote_identifier,
    sanitize_identifier,
)


@pytest.mark.parametrize(
    "name",
    [
        "foo",
        "foo_bar",
        "T1",
        "_x",
        "table_with_123",
        "ABC",
        "central_gene_id_idx",
    ],
)
def test_sanitize_identifier_accepts_alnum_underscore(name: str) -> None:
    assert sanitize_identifier(name) == name
    assert quote_identifier(name) == f'"{name}"'


@pytest.mark.parametrize(
    "name",
    [
        "",
        "foo bar",
        "foo-bar",
        "foo;bar",
        "foo.bar",
        '"foo"',
        "DROP TABLE",
        "x'or'1",
        "1abc",
        "foo\n",
        "café",
        "α",
    ],
)
def test_sanitize_identifier_rejects_unsafe(name: str) -> None:
    with pytest.raises(ValueError, match="Invalid SQL identifier"):
        sanitize_identifier(name)


def test_finite_numeric_sql_filters_non_finite_values() -> None:
    import sqlite3

    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE vals (v REAL)")
    conn.executemany(
        "INSERT INTO vals VALUES (?)",
        [(0.01,), (-1e999,), (1e999,), ("nan",), ("inf",), (None,)],
    )
    expr = finite_numeric_sql("v")
    rows = conn.execute(f"SELECT {expr} FROM vals").fetchall()
    assert rows == [(0.01,), (None,), (None,), (None,), (None,), (None,)]
    conn.close()
