"""The destination guard must catch a planted leak in every place it scans (#225).

Each test plants one forbidden table name in one location and asserts the guard
finds it. The point is coverage of the *locations*: a leak that only shows up in
`central_gene.dataset_names` is just as much a disclosure as one that leaves a
whole table in the file, and a check that only looked at `data_tables` would
miss it.

The fixture is a hand-built miniature DB rather than the real loader's output,
so a test can plant exactly one thing and nothing else moves.
"""

from __future__ import annotations

import hashlib
import io
import sqlite3
import zipfile
from pathlib import Path

import pytest
import yaml

from processing.destination_guard import (
    DestinationGuardError,
    verify_destination,
)

MEMBER = "public_degs"
EMBARGOED = "secret_degs"


def _write_configs(root: Path) -> Path:
    """Two datasets: one prod-promotable, one dev-only."""
    for name, table, deploy_to in (
        ("public", MEMBER, ["dev", "prod"]),
        ("secret", EMBARGOED, ["dev"]),
    ):
        d = root / name
        d.mkdir(parents=True)
        (d / "config.yaml").write_text(
            yaml.safe_dump(
                {
                    "deployTo": deploy_to,
                    "tables": [{"table": table, "description": "d"}],
                }
            )
        )
    return root


def _make_db(path: Path, *, tables: list[str], labels: dict[str, list[str]]) -> None:
    """A minimal DB with the shape the guard scans."""
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE data_tables (table_name TEXT, dataset TEXT, link_tables TEXT);
        CREATE TABLE dataset_destinations (
            dataset TEXT, table_name TEXT, destination TEXT);
        CREATE TABLE changelog_entries (table_name TEXT, date TEXT, message TEXT);
        CREATE TABLE central_gene (id INTEGER PRIMARY KEY, dataset_names TEXT);
        CREATE TABLE central_gene_usage (
            central_gene_id INTEGER, table_name TEXT, species TEXT,
            matched_name TEXT);
        CREATE TABLE export_files (
            path TEXT PRIMARY KEY, content_type TEXT, content BLOB,
            size INTEGER, last_modified INTEGER);
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        """
    )
    for table in tables:
        conn.execute(
            "INSERT INTO data_tables (table_name, dataset, link_tables) VALUES (?,?,?)",
            (table, table.split("_")[0], ""),
        )
        conn.execute(f'CREATE TABLE "{table}" (id INTEGER)')
        conn.execute(
            "INSERT INTO changelog_entries VALUES (?, '2026-01-01', 'note')",
            (table,),
        )
        conn.execute(
            "INSERT INTO central_gene_usage VALUES (1, ?, 'human', 'TCF4')",
            (table,),
        )
    for dataset, destinations in labels.items():
        table = MEMBER if dataset == "public" else EMBARGOED
        for destination in destinations:
            conn.execute(
                "INSERT INTO dataset_destinations VALUES (?, ?, ?)",
                (dataset, table, destination),
            )
    conn.execute(
        "INSERT INTO central_gene VALUES (1, ?)", (",".join(tables),)
    )
    conn.execute(
        "INSERT INTO build_info VALUES ('build_uuid', 'test-uuid')"
    )
    _write_zip(conn, [f"tables/{t}.tsv" for t in tables])
    conn.commit()
    conn.close()


def _write_zip(conn: sqlite3.Connection, members: list[str]) -> None:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for member in members:
            zf.writestr(member, "gene\tp\n")
    conn.execute("DELETE FROM export_files WHERE path = 'all-tables.zip'")
    conn.execute(
        "INSERT INTO export_files VALUES ('all-tables.zip', 'application/zip',"
        " ?, ?, 0)",
        (buf.getvalue(), len(buf.getvalue())),
    )


@pytest.fixture
def clean(tmp_path: Path) -> tuple[Path, Path]:
    """A prod DB that passes: only the prod-labelled table, everywhere."""
    config_root = _write_configs(tmp_path / "datasets")
    db = tmp_path / "prod.db"
    # Only the member dataset gets destination rows: subset-db scopes
    # dataset_destinations by member *table*, so a prod DB never carries a row
    # naming a dev-only dataset (and the guard flags it if one does).
    _make_db(db, tables=[MEMBER], labels={"public": ["dev", "prod"]})
    return db, config_root


def _expect_leak(db: Path, config_root: Path, needle: str) -> None:
    with pytest.raises(DestinationGuardError) as excinfo:
        verify_destination(db, "prod", config_root=config_root)
    message = str(excinfo.value)
    assert needle in message, message
    assert EMBARGOED in message
    # The banner is the operator's instruction; it must always be present.
    assert "PROMOTION ABORTED" in message
    assert "psygene@ucsc.edu" in message


def test_clean_db_passes(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    verify_destination(db, "prod", config_root=config_root)


# ── one planted leak per scanned location ────────────────────────────────────


def test_catches_a_whole_table_left_in_the_file(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(f'CREATE TABLE "{EMBARGOED}" (id INTEGER)')
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "sqlite_master")


def test_catches_a_link_table_left_in_the_file(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(f'CREATE TABLE "{EMBARGOED}__gene" (central_gene_id INTEGER)')
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "link table")


def test_catches_a_data_tables_row(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO data_tables (table_name, dataset, link_tables) "
        "VALUES (?, 'secret', '')",
        (EMBARGOED,),
    )
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "data_tables")


def test_catches_a_changelog_row(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO changelog_entries VALUES (?, '2026-01-01', 'leaky note')",
        (EMBARGOED,),
    )
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "changelog_entries.table_name")


def test_catches_a_central_gene_dataset_names_mention(
    clean: tuple[Path, Path],
) -> None:
    """The comma-joined column is a real disclosure route: it names every table
    a gene appeared in, so a stale value leaks an embargoed dataset's name even
    when its rows are gone."""
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(
        "UPDATE central_gene SET dataset_names = ?", (f"{MEMBER},{EMBARGOED}",)
    )
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "central_gene.dataset_names")


def test_catches_a_central_gene_usage_row(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO central_gene_usage VALUES (1, ?, 'human', 'TCF4')",
        (EMBARGOED,),
    )
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "central_gene_usage.table_name")


def test_catches_an_export_files_path(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(
        "INSERT INTO export_files VALUES (?, 'text/tab-separated-values',"
        " X'00', 1, 0)",
        (f"tables/{EMBARGOED}.tsv",),
    )
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "export_files.path")


def test_catches_a_member_inside_all_tables_zip(clean: tuple[Path, Path]) -> None:
    """The zip is what a user actually downloads, so it is opened and its
    member list checked rather than trusted to follow from the blobs."""
    db, config_root = clean
    conn = sqlite3.connect(db)
    _write_zip(conn, [f"tables/{MEMBER}.tsv", f"tables/{EMBARGOED}.tsv"])
    conn.commit()
    conn.close()
    _expect_leak(db, config_root, "all-tables.zip")


# ── the independence property ────────────────────────────────────────────────


def test_catches_db_labels_disagreeing_with_the_configs(
    clean: tuple[Path, Path],
) -> None:
    """A DB built from a different revision of the configs than the checkout
    the operator is looking at. Nothing has leaked yet, but the labels can no
    longer be trusted, so the promotion stops."""
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute(
        "UPDATE dataset_destinations SET destination = 'int' "
        "WHERE destination = 'prod'"
    )
    conn.commit()
    conn.close()
    with pytest.raises(DestinationGuardError, match="different configs"):
        verify_destination(db, "prod", config_root=config_root)


def test_catches_prod_labelled_data_missing_from_prod(
    clean: tuple[Path, Path],
) -> None:
    """Equality is asserted in both directions — the converse leak is a prod
    instance silently serving less than it should."""
    db, config_root = clean
    conn = sqlite3.connect(db)
    conn.execute("DELETE FROM data_tables WHERE table_name = ?", (MEMBER,))
    conn.commit()
    conn.close()
    with pytest.raises(DestinationGuardError, match="MISSING"):
        verify_destination(db, "prod", config_root=config_root)


def test_refuses_a_db_with_no_dataset_destinations(tmp_path: Path) -> None:
    """A pre-#225 DB cannot have its contents attributed to a destination, so
    it must not be promotable."""
    config_root = _write_configs(tmp_path / "datasets")
    db = tmp_path / "old.db"
    conn = sqlite3.connect(db)
    conn.execute("CREATE TABLE data_tables (table_name TEXT)")
    conn.commit()
    conn.close()
    with pytest.raises(DestinationGuardError, match="predates #225"):
        verify_destination(db, "prod", config_root=config_root)


def test_rejects_an_unknown_destination(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    with pytest.raises(DestinationGuardError, match="unknown destination"):
        verify_destination(db, "staging", config_root=config_root)


def test_config_without_deploy_to_is_an_error(clean: tuple[Path, Path]) -> None:
    """The guard's source of truth must actually declare destinations."""
    db, config_root = clean
    (config_root / "public" / "config.yaml").write_text(
        yaml.safe_dump({"tables": [{"table": MEMBER}]})
    )
    with pytest.raises(DestinationGuardError, match="malformed `deployTo`"):
        verify_destination(db, "prod", config_root=config_root)


# ── the derived DBs, under the destination-independent prod-only rule ────────


def _make_meta(path: Path, source_tables: str, source_uuid: str) -> None:
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        CREATE TABLE combined_pvalue_groups (source_table_names TEXT);
        CREATE TABLE meta_analysis_info (key TEXT PRIMARY KEY, value TEXT);
        """
    )
    conn.execute(
        "INSERT INTO combined_pvalue_groups VALUES (?)", (source_tables,)
    )
    conn.execute(
        "INSERT INTO meta_analysis_info VALUES ('source_build_uuid', ?)",
        (source_uuid,),
    )
    conn.commit()
    conn.close()


def test_catches_a_non_prod_table_in_the_meta_db(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    _make_meta(
        db.with_name("prod-meta.db"), f"{MEMBER},{EMBARGOED}", "test-uuid"
    )
    _expect_leak(db, config_root, "meta DB")


def test_meta_db_referencing_only_prod_tables_passes(
    clean: tuple[Path, Path],
) -> None:
    db, config_root = clean
    _make_meta(db.with_name("prod-meta.db"), MEMBER, "test-uuid")
    verify_destination(db, "prod", config_root=config_root)


def test_catches_a_meta_db_from_a_different_build(clean: tuple[Path, Path]) -> None:
    """Promotion copies main + meta + overview together. A meta DB carrying a
    different build UUID describes a different dataset set than the main DB it
    would be served beside."""
    db, config_root = clean
    _make_meta(db.with_name("prod-meta.db"), MEMBER, "some-other-build")
    with pytest.raises(DestinationGuardError, match="different dataset sets"):
        verify_destination(db, "prod", config_root=config_root)


def test_derived_check_can_be_skipped(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    _make_meta(db.with_name("prod-meta.db"), f"{MEMBER},{EMBARGOED}", "test-uuid")
    verify_destination(db, "prod", config_root=config_root, check_derived=False)


def test_stale_meta_gets_the_stale_banner_not_the_leak_banner(
    clean: tuple[Path, Path],
) -> None:
    """A build-UUID mismatch is a routine refresh, not a leak — telling the
    operator "possible leak, do not retry" for it is wrong."""
    db, config_root = clean
    _make_meta(db.with_name("prod-meta.db"), MEMBER, "some-other-build")
    with pytest.raises(DestinationGuardError) as excinfo:
        verify_destination(db, "prod", config_root=config_root)
    message = str(excinfo.value)
    assert "NOT a data leak" in message
    assert "Re-run the promotion" in message
    assert "possible embargoed-data leak" not in message


def test_leak_banner_wins_over_stale_banner(clean: tuple[Path, Path]) -> None:
    db, config_root = clean
    _make_meta(
        db.with_name("prod-meta.db"), f"{MEMBER},{EMBARGOED}", "some-other-build"
    )
    with pytest.raises(DestinationGuardError) as excinfo:
        verify_destination(db, "prod", config_root=config_root)
    assert "possible embargoed-data leak" in str(excinfo.value)


def _stage(db: Path) -> Path:
    """Rename `db` to the `.new` name a promotion stages it under."""
    staged = db.with_name(db.name + ".new")
    db.rename(staged)
    return staged


def test_staged_main_db_is_checked_against_the_staged_meta_db(
    clean: tuple[Path, Path],
) -> None:
    """The pre-swap check runs on `prod.db.new` with `staged_derived` naming
    the derived DBs actually staged by this promotion run."""
    db, config_root = clean
    staged = _stage(db)
    staged_meta = staged.with_name("prod-meta.db.new")
    _make_meta(staged_meta, MEMBER, "some-other-build")
    with pytest.raises(DestinationGuardError, match="different dataset sets"):
        verify_destination(
            staged, "prod", config_root=config_root, staged_derived={"meta"}
        )
    with pytest.raises(DestinationGuardError, match="different dataset sets"):
        verify_destination(
            staged,
            "prod",
            config_root=config_root,
            staged_derived={"meta": staged_meta},
        )


def test_staged_main_db_falls_back_to_the_live_meta_db(
    clean: tuple[Path, Path],
) -> None:
    """When no meta DB is staged, the swap leaves the live one in place, so
    that is the one the new main DB would be served beside."""
    db, config_root = clean
    staged = _stage(db)
    _make_meta(staged.with_name("prod-meta.db"), MEMBER, "some-other-build")
    with pytest.raises(DestinationGuardError, match="different dataset sets"):
        verify_destination(staged, "prod", config_root=config_root)


def test_staged_meta_db_is_preferred_over_the_live_one(
    clean: tuple[Path, Path],
) -> None:
    db, config_root = clean
    staged = _stage(db)
    _make_meta(staged.with_name("prod-meta.db"), MEMBER, "some-other-build")
    _make_meta(staged.with_name("prod-meta.db.new"), MEMBER, "test-uuid")
    verify_destination(
        staged, "prod", config_root=config_root, staged_derived={"meta"}
    )


def test_leftover_staged_derived_new_does_not_mislead_guard(
    clean: tuple[Path, Path],
) -> None:
    """A leftover `.new` derived DB from a prior aborted run must NOT be
    inspected when that derived DB was not staged in the current run."""
    db, config_root = clean
    staged = _stage(db)
    live_meta = staged.with_name("prod-meta.db")
    leftover_meta_new = staged.with_name("prod-meta.db.new")

    # Case 1: live meta is stale, leftover .new has the current build UUID.
    # Because meta is NOT in staged_derived (e.g. --no-meta-analysis), the
    # guard must inspect the live meta DB and catch the staleness.
    _make_meta(live_meta, MEMBER, "some-other-build")
    _make_meta(leftover_meta_new, MEMBER, "test-uuid")
    with pytest.raises(DestinationGuardError, match="different dataset sets"):
        verify_destination(
            staged,
            "prod",
            config_root=config_root,
            staged_derived={"overview"},
        )
    with pytest.raises(DestinationGuardError, match="different dataset sets"):
        verify_destination(staged, "prod", config_root=config_root)

    # Case 2: live meta is current, leftover .new is leaky/stale.
    # Because meta is NOT in staged_derived, the leftover .new is ignored.
    live_meta.unlink()
    leftover_meta_new.unlink()
    _make_meta(live_meta, MEMBER, "test-uuid")
    _make_meta(leftover_meta_new, f"{MEMBER},{EMBARGOED}", "some-other-build")
    verify_destination(
        staged,
        "prod",
        config_root=config_root,
        staged_derived={"overview"},
    )


def test_derived_db_without_source_uuid_fails_closed_as_stale(
    clean: tuple[Path, Path],
) -> None:
    db, config_root = clean
    meta = db.with_name("prod-meta.db")
    conn = sqlite3.connect(meta)
    conn.execute("CREATE TABLE combined_pvalue_groups (source_table_names TEXT)")
    conn.execute("INSERT INTO combined_pvalue_groups VALUES (?)", (MEMBER,))
    conn.commit()
    conn.close()

    with pytest.raises(DestinationGuardError) as excinfo:
        verify_destination(db, "prod", config_root=config_root)
    msg = str(excinfo.value)
    assert "records no source_build_uuid" in msg
    assert "NOT a data leak" in msg


def test_corrupt_table_in_scan_fails_closed_instead_of_swallowing_sqlite_error(
    clean: tuple[Path, Path],
) -> None:
    from processing.destination_guard import _scan_column, _scan_substring

    db, _ = clean

    class _CorruptConn:
        def execute(self, sql: str, *args, **kwargs):
            if "sqlite_master" in sql:
                return [("data_tables",)]
            if "PRAGMA table_info" in sql:
                return [(0, "table_name", "TEXT", 0, None, 0)]
            raise sqlite3.DatabaseError("database disk image is malformed")

    with pytest.raises(sqlite3.DatabaseError, match="malformed"):
        _scan_column(_CorruptConn(), "data_tables", "table_name", {EMBARGOED}, [])  # type: ignore[arg-type]
    with pytest.raises(sqlite3.DatabaseError, match="malformed"):
        _scan_substring(_CorruptConn(), "data_tables", "table_name", {EMBARGOED}, [])  # type: ignore[arg-type]

    # Genuine missing column in an older DB still returns cleanly without error.
    conn = sqlite3.connect(db)
    try:
        findings: list[str] = []
        _scan_column(conn, "data_tables", "nonexistent_col", {EMBARGOED}, findings)
        _scan_substring(conn, "data_tables", "nonexistent_col", {EMBARGOED}, findings)
        assert findings == []
    finally:
        conn.close()


def test_boundary_aware_substring_matching_avoids_prefix_false_positives(
    tmp_path: Path,
) -> None:
    config_root = tmp_path / "datasets"
    for name, table, deploy_to in (
        ("public_v2", f"{EMBARGOED}_v2", ["dev", "prod"]),
        ("public_dash", f"{EMBARGOED}-v2", ["dev", "prod"]),
        ("secret", EMBARGOED, ["dev"]),
    ):
        d = config_root / name
        d.mkdir(parents=True)
        (d / "config.yaml").write_text(
            yaml.safe_dump(
                {
                    "deployTo": deploy_to,
                    "tables": [{"table": table, "description": "d"}],
                }
            )
        )

    db = tmp_path / "prod.db"
    conn = sqlite3.connect(db)
    conn.executescript(
        """
        CREATE TABLE data_tables (table_name TEXT, dataset TEXT, link_tables TEXT);
        CREATE TABLE dataset_destinations (dataset TEXT, table_name TEXT, destination TEXT);
        CREATE TABLE changelog_entries (table_name TEXT, date TEXT, message TEXT);
        CREATE TABLE central_gene (id INTEGER PRIMARY KEY, dataset_names TEXT);
        CREATE TABLE central_gene_usage (
            central_gene_id INTEGER, table_name TEXT, species TEXT, matched_name TEXT);
        CREATE TABLE export_files (
            path TEXT PRIMARY KEY, content_type TEXT, content BLOB,
            size INTEGER, last_modified INTEGER);
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        """
    )
    allowed_tables = [f"{EMBARGOED}_v2", f"{EMBARGOED}-v2"]
    for ds, table in (("public_v2", allowed_tables[0]), ("public_dash", allowed_tables[1])):
        conn.execute("INSERT INTO data_tables VALUES (?, ?, '')", (table, ds))
        conn.execute(f'CREATE TABLE "{table}" (id INTEGER)')
        for dest in ("dev", "prod"):
            conn.execute("INSERT INTO dataset_destinations VALUES (?, ?, ?)", (ds, table, dest))
        conn.execute(
            "INSERT INTO export_files VALUES (?, 'text/tab-separated-values', X'00', 1, 0)",
            (f"tables/{table}.tsv",),
        )
    conn.execute("INSERT INTO build_info VALUES ('build_uuid', 'u1')")
    _write_zip(conn, [f"tables/{t}.tsv" for t in allowed_tables])
    conn.commit()
    conn.close()

    # Neither secret_degs_v2 nor secret_degs-v2 triggers a false positive for secret_degs.
    verify_destination(db, "prod", config_root=config_root)

    # Exact token secret_degs in overview_matrix_info or export_files still fails closed.
    overview = db.with_name("prod-overview.db")
    oconn = sqlite3.connect(overview)
    oconn.execute("CREATE TABLE overview_matrix_info (key TEXT PRIMARY KEY, value TEXT)")
    oconn.execute(
        "INSERT INTO overview_matrix_info VALUES ('source_build_uuid', 'u1')"
    )
    oconn.execute(
        "INSERT INTO overview_matrix_info VALUES ('expanded_source_tables', ?)",
        (f'["{EMBARGOED}_v2"]',),
    )
    oconn.commit()
    oconn.close()
    verify_destination(db, "prod", config_root=config_root)

    oconn = sqlite3.connect(overview)
    oconn.execute(
        "INSERT OR REPLACE INTO overview_matrix_info VALUES ('expanded_source_tables', ?)",
        (f'["{EMBARGOED}"]',),
    )
    oconn.commit()
    oconn.close()
    _expect_leak(db, config_root, "overview DB")


def test_verify_destination_handles_hash_and_question_mark_in_path(
    tmp_path: Path,
) -> None:
    config_root = _write_configs(tmp_path / "datasets")
    special_dir = tmp_path / "dir#frag?q"
    special_dir.mkdir()
    db = special_dir / "sspsygene.db"
    _make_db(db, tables=[MEMBER], labels={"public": ["dev", "prod"]})
    _make_meta(db.with_name("sspsygene-meta.db"), MEMBER, "test-uuid")

    verify_destination(db, "prod", config_root=config_root)


# ── M2C static exports directory + disk zip verification ─────────────────────


def _make_static_export_fixture(
    root: Path,
    *,
    tables: list[str],
    labels: dict[str, list[str]],
    db_name: str = "prod.db",
) -> tuple[Path, Path, Path]:
    config_root = _write_configs(root / "datasets")
    db = root / db_name
    exports_dir = root / "exports"
    (exports_dir / "tables").mkdir(parents=True)
    (exports_dir / "metadata").mkdir(parents=True)

    conn = sqlite3.connect(db)
    conn.executescript(
        """
        CREATE TABLE data_tables (table_name TEXT, dataset TEXT, link_tables TEXT);
        CREATE TABLE dataset_destinations (
            dataset TEXT, table_name TEXT, destination TEXT);
        CREATE TABLE changelog_entries (table_name TEXT, date TEXT, message TEXT);
        CREATE TABLE central_gene (id INTEGER PRIMARY KEY, dataset_names TEXT);
        CREATE TABLE central_gene_usage (
            central_gene_id INTEGER, table_name TEXT, species TEXT,
            matched_name TEXT);
        CREATE TABLE export_files (
            path TEXT PRIMARY KEY, content_type TEXT NOT NULL,
            size INTEGER NOT NULL, sha256 TEXT NOT NULL,
            last_modified INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        """
    )

    files_to_record: dict[str, tuple[str, bytes]] = {}
    manifest_lines = ["table_name\trow_count"]
    for table in tables:
        conn.execute(
            "INSERT INTO data_tables (table_name, dataset, link_tables) VALUES (?,?,?)",
            (table, table.split("_")[0], ""),
        )
        conn.execute(f'CREATE TABLE "{table}" (id INTEGER)')
        conn.execute(
            "INSERT INTO changelog_entries VALUES (?, '2026-01-01', 'note')",
            (table,),
        )
        conn.execute(
            "INSERT INTO central_gene_usage VALUES (1, ?, 'human', 'TCF4')",
            (table,),
        )
        tsv_bytes = b"id\tgene\n1\tTCF4\n"
        yaml_bytes = f"table: {table}\n".encode("utf-8")
        (exports_dir / "tables" / f"{table}.tsv").write_bytes(tsv_bytes)
        (exports_dir / "metadata" / f"{table}.yaml").write_bytes(yaml_bytes)
        files_to_record[f"tables/{table}.tsv"] = (
            "text/tab-separated-values; charset=utf-8",
            tsv_bytes,
        )
        files_to_record[f"metadata/{table}.yaml"] = (
            "application/x-yaml; charset=utf-8",
            yaml_bytes,
        )
        manifest_lines.append(f"{table}\t1")

    for dataset, destinations in labels.items():
        table = MEMBER if dataset == "public" else EMBARGOED
        for destination in destinations:
            conn.execute(
                "INSERT INTO dataset_destinations VALUES (?, ?, ?)",
                (dataset, table, destination),
            )
    conn.execute("INSERT INTO central_gene VALUES (1, ?)", (",".join(tables),))
    conn.execute("INSERT INTO build_info VALUES ('build_uuid', 'test-uuid')")

    manifest_bytes = ("\n".join(manifest_lines) + "\n").encode("utf-8")
    (exports_dir / "manifest.tsv").write_bytes(manifest_bytes)
    files_to_record["manifest.tsv"] = (
        "text/tab-separated-values; charset=utf-8",
        manifest_bytes,
    )

    zip_path = exports_dir / "all-tables.zip"
    with zipfile.ZipFile(zip_path, "w") as zf:
        for rel in sorted(files_to_record):
            zf.writestr(rel, files_to_record[rel][1])
    files_to_record["all-tables.zip"] = ("application/zip", zip_path.read_bytes())

    for rel, (ctype, raw) in sorted(files_to_record.items()):
        conn.execute(
            "INSERT INTO export_files VALUES (?, ?, ?, ?, 1)",
            (rel, ctype, len(raw), hashlib.sha256(raw).hexdigest()),
        )
    conn.commit()
    conn.close()
    return db, config_root, exports_dir


@pytest.fixture
def clean_static(tmp_path: Path) -> tuple[Path, Path, Path]:
    return _make_static_export_fixture(
        tmp_path, tables=[MEMBER], labels={"public": ["dev", "prod"]}
    )


def test_static_exports_clean_passes(
    clean_static: tuple[Path, Path, Path],
) -> None:
    db, config_root, exports_dir = clean_static
    verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)


def test_static_exports_missing_dir_fails_closed(
    clean_static: tuple[Path, Path, Path],
) -> None:
    import shutil

    db, config_root, exports_dir = clean_static
    shutil.rmtree(exports_dir)
    with pytest.raises(DestinationGuardError, match="exports directory missing"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)


def test_static_exports_planted_embargoed_file_and_untracked_file_fail(
    clean_static: tuple[Path, Path, Path],
) -> None:
    db, config_root, exports_dir = clean_static
    (exports_dir / "tables" / f"{EMBARGOED}.tsv").write_text("id\n1\n")
    _expect_leak(db, config_root, "untracked file")

    (exports_dir / "tables" / f"{EMBARGOED}.tsv").unlink()
    (exports_dir / "extra.txt").write_text("oops\n")
    with pytest.raises(DestinationGuardError, match="untracked file"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)


def test_static_exports_symlink_escape_fails_closed(
    clean_static: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    db, config_root, exports_dir = clean_static
    outside = tmp_path / "outside.txt"
    outside.write_text("secret\n")
    (exports_dir / "escape.txt").symlink_to(outside)
    with pytest.raises(DestinationGuardError, match="symlink not allowed"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)


def test_static_exports_size_mismatch_and_missing_file_fail(
    clean_static: tuple[Path, Path, Path],
) -> None:
    db, config_root, exports_dir = clean_static
    tsv = exports_dir / "tables" / f"{MEMBER}.tsv"
    tsv.write_text("tampered\n")
    with pytest.raises(DestinationGuardError, match="size mismatch"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)

    tsv.unlink()
    with pytest.raises(DestinationGuardError, match="missing file"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)


def test_static_exports_corrupt_or_leaky_zip_and_manifest_fail(
    clean_static: tuple[Path, Path, Path],
) -> None:
    db, config_root, exports_dir = clean_static
    zip_path = exports_dir / "all-tables.zip"
    orig_zip = zip_path.read_bytes()

    # Corrupt zip
    zip_path.write_bytes(b"not-a-zip")
    with pytest.raises(DestinationGuardError, match="not a readable zip"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)

    # Embargoed member in zip
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr(f"tables/{MEMBER}.tsv", "a\n")
        zf.writestr(f"tables/{EMBARGOED}.tsv", "b\n")
    _expect_leak(db, config_root, "all-tables.zip")

    # Traversal entry in zip
    with zipfile.ZipFile(zip_path, "w") as zf:
        zf.writestr("../evil.tsv", "x\n")
    with pytest.raises(DestinationGuardError, match="unsafe member path"):
        verify_destination(db, "prod", config_root=config_root, exports_dir=exports_dir)

    # Restore valid zip, plant embargoed row in manifest.tsv
    zip_path.write_bytes(orig_zip)
    (exports_dir / "manifest.tsv").write_text(
        f"table_name\trow_count\n{MEMBER}\t1\n{EMBARGOED}\t1\n"
    )
    _expect_leak(db, config_root, "manifest.tsv")


def test_staged_main_db_prefers_staged_exports_dir(
    clean_static: tuple[Path, Path, Path],
) -> None:
    import shutil

    db, config_root, exports_dir = clean_static
    staged_db = db.with_name(db.name + ".new")
    db.rename(staged_db)
    staged_exports = exports_dir.with_name(exports_dir.name + ".new")
    shutil.copytree(exports_dir, staged_exports)

    # Break live exports_dir, keep staged_exports clean -> staged DB passes
    shutil.rmtree(exports_dir)
    verify_destination(staged_db, "prod", config_root=config_root)

    # Corrupt staged_exports -> staged DB fails
    (staged_exports / "all-tables.zip").write_bytes(b"corrupt")
    with pytest.raises(DestinationGuardError, match="not a readable zip"):
        verify_destination(staged_db, "prod", config_root=config_root)


def test_load_config_manifest_and_single_pass_verify(
    clean: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from processing.destination_guard import (
        ConfigManifest,
        destinations_from_configs,
        link_only_destinations_from_configs,
        load_config_manifest,
    )

    db, config_root = clean
    link_only_dir = config_root / "paper_only"
    link_only_dir.mkdir()
    (link_only_dir / "config.yaml").write_text(
        yaml.safe_dump(
            {
                "deployTo": ["dev", "prod"],
                "links": ["https://example.org/browser"],
            }
        )
    )
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE link_only_publications (dataset TEXT, deploy_to TEXT)"
    )
    conn.execute(
        "INSERT INTO link_only_publications VALUES ('paper_only', 'dev,prod')"
    )
    conn.commit()
    conn.close()
    _make_meta(db.with_name("prod-meta.db"), MEMBER, "test-uuid")

    manifest = load_config_manifest(config_root)
    assert isinstance(manifest, ConfigManifest)
    assert manifest.table_destinations == {
        MEMBER: {"dev", "prod"},
        EMBARGOED: {"dev"},
    }
    assert manifest.link_only_destinations == {"paper_only": {"dev", "prod"}}
    assert destinations_from_configs(config_root) == manifest.table_destinations
    assert link_only_destinations_from_configs(config_root) == manifest.link_only_destinations

    real_safe_load = yaml.safe_load
    parse_calls = 0

    def counting_safe_load(stream: object) -> object:
        nonlocal parse_calls
        parse_calls += 1
        return real_safe_load(stream)  # type: ignore[arg-type]

    monkeypatch.setattr(yaml, "safe_load", counting_safe_load)
    verify_destination(db, "prod", config_root=config_root, check_derived=True)
    # 3 config.yaml files (public, secret, paper_only) parsed once total.
    assert parse_calls == 3
