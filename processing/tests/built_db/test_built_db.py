"""Quick sanity check of a built dataset DB (`scripts/test.sh db`).

Read-only. Runs against `$SSPSYGENE_DATA_DB`, else
`${SSPSYGENE_DATA_DIR:-<repo>/data}/db/sspsygene.db` (the same resolution as
`scripts/test.sh`). Kept out of the default unit run because it needs a built
DB; skips when the file is missing.

Checks:
- `central_gene` is non-empty;
- every `data_tables` row's table exists and has at least one row;
- every link table named in `data_tables.link_tables` exists and has at least
  one row.

All failures are collected and reported in a single assertion.
"""

from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path

import pytest

from processing.exports import resolve_exports_dir

REPO_ROOT = Path(__file__).resolve().parents[3]


def _db_path() -> Path:
    if os.environ.get("SSPSYGENE_DATA_DB"):
        return Path(os.environ["SSPSYGENE_DATA_DB"])
    data_dir = os.environ.get("SSPSYGENE_DATA_DIR") or str(REPO_ROOT / "data")
    return Path(data_dir) / "db" / "sspsygene.db"


def _sibling_db_path(main_db: Path, env_var: str, suffix_tag: str) -> Path:
    if os.environ.get(env_var):
        return Path(os.environ[env_var])
    return main_db.with_name(f"{main_db.stem}{suffix_tag}{main_db.suffix}")


def _link_table_names(spec: str | None) -> list[str]:
    """Table names from a `link_tables` spec.

    Format (written by sq_load): comma-separated `column:table:direction`
    entries. Parsed the same way the web app does (web/lib/gene-query.ts).
    """
    names = []
    for entry in (spec or "").split(","):
        parts = entry.strip().split(":")
        if len(parts) >= 2 and parts[1]:
            names.append(parts[1])
    return names


def _has_rows(conn: sqlite3.Connection, table: str) -> bool | None:
    """True/False for non-empty/empty; None if the table doesn't exist."""
    exists = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
    ).fetchone()
    if not exists:
        return None
    quoted = '"' + table.replace('"', '""') + '"'
    return conn.execute(f"SELECT 1 FROM {quoted} LIMIT 1").fetchone() is not None


def test_built_db() -> None:
    path = _db_path()
    if not path.exists():
        pytest.skip(f"no built DB at {path}")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        problems: list[str] = []

        def check(table: str, what: str) -> None:
            state = _has_rows(conn, table)
            if state is None:
                problems.append(f"{what} {table!r} is missing")
            elif not state:
                problems.append(f"{what} {table!r} is empty")

        check("central_gene", "table")
        rows = conn.execute(
            "SELECT table_name, link_tables FROM data_tables ORDER BY table_name"
        ).fetchall()
        if not rows:
            problems.append("data_tables has no rows")
        for table_name, link_spec in rows:
            check(table_name, "data table")
            for link in _link_table_names(link_spec):
                check(link, f"link table (of {table_name})")

        main_build_uuid: str | None = None
        if _has_rows(conn, "build_info") is not None:
            row = conn.execute(
                "SELECT value FROM build_info WHERE key = 'build_uuid'"
            ).fetchone()
            if not row or not row[0]:
                problems.append("build_info is missing a non-empty build_uuid")
            else:
                main_build_uuid = str(row[0])
        else:
            problems.append("table 'build_info' is missing")

        if _has_rows(conn, "dataset_destinations") is None:
            problems.append("table 'dataset_destinations' is missing")
        else:
            dest_tables = {
                r[0]
                for r in conn.execute(
                    "SELECT DISTINCT table_name FROM dataset_destinations"
                )
            }
            missing_dest = sorted({r[0] for r in rows} - dest_tables)
            if missing_dest:
                problems.append(
                    f"dataset_destinations missing data_tables entries: {missing_dest}"
                )

        if _has_rows(conn, "link_only_publications") is not None:
            for ds, deploy_to, links_raw in conn.execute(
                "SELECT dataset, deploy_to, links FROM link_only_publications"
            ):
                if not ds or not deploy_to:
                    problems.append(
                        f"link_only_publications row has empty dataset/deploy_to: {(ds, deploy_to)!r}"
                    )
                try:
                    parsed_links = json.loads(links_raw or "[]")
                    if not isinstance(parsed_links, list) or not parsed_links:
                        problems.append(
                            f"link_only_publications {ds!r} has empty/non-list links"
                        )
                except ValueError as e:
                    problems.append(
                        f"link_only_publications {ds!r} has invalid JSON links: {e}"
                    )

        has_export_files = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'export_files'"
        ).fetchone()
        if has_export_files:
            cols = {
                r[1] for r in conn.execute("PRAGMA table_info(export_files)")
            }
            if "sha256" in cols:
                exports_dir = resolve_exports_dir(path)
                if not exports_dir.is_dir():
                    problems.append(
                        f"static exports directory missing: {exports_dir}"
                    )
                else:
                    for rel_path, expected_size in conn.execute(
                        "SELECT path, size FROM export_files ORDER BY path"
                    ):
                        disk_file = exports_dir / rel_path
                        if not disk_file.is_file() or disk_file.is_symlink():
                            problems.append(
                                f"export_files entry missing or invalid on disk: {disk_file}"
                            )
                        elif disk_file.stat().st_size != expected_size:
                            problems.append(
                                f"export_files size mismatch for {rel_path}: "
                                f"disk={disk_file.stat().st_size}, db={expected_size}"
                            )
    finally:
        conn.close()

    meta_path = _sibling_db_path(path, "SSPSYGENE_META_DB", "-meta")
    if meta_path.is_file():
        mconn = sqlite3.connect(f"file:{meta_path}?mode=ro", uri=True)
        try:
            state = _has_rows(mconn, "combined_pvalue_groups")
            if state is None:
                problems.append(f"{meta_path.name}: 'combined_pvalue_groups' is missing")
            elif not state:
                problems.append(f"{meta_path.name}: 'combined_pvalue_groups' is empty")
            if main_build_uuid and _has_rows(mconn, "meta_analysis_info") is not None:
                row = mconn.execute(
                    "SELECT value FROM meta_analysis_info WHERE key = 'source_build_uuid'"
                ).fetchone()
                if row and row[0] and str(row[0]) != main_build_uuid:
                    problems.append(
                        f"{meta_path.name}: source_build_uuid {row[0]!r} != main build_uuid {main_build_uuid!r}"
                    )
        finally:
            mconn.close()

    for env_var, suffix_tag in (
        ("SSPSYGENE_OVERVIEW_DB", "-overview"),
        ("SSPSYGENE_OVERVIEW_ALL_DB", "-overview-all"),
    ):
        ov_path = _sibling_db_path(path, env_var, suffix_tag)
        if ov_path.is_file():
            oconn = sqlite3.connect(f"file:{ov_path}?mode=ro", uri=True)
            try:
                for tbl in ("overview_matrix_genes", "overview_matrix_info"):
                    state = _has_rows(oconn, tbl)
                    if state is None:
                        problems.append(f"{ov_path.name}: {tbl!r} is missing")
                    elif not state:
                        problems.append(f"{ov_path.name}: {tbl!r} is empty")
            finally:
                oconn.close()

    assert not problems, f"{len(problems)} problem(s) in {path}:\n" + "\n".join(
        f"  - {p}" for p in problems
    )
