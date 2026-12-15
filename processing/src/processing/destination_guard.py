"""The machine check standing between any DB and production (#225).

Answers one question: *does this file contain anything belonging to a dataset
that is not allowed on this destination?*

Two properties make it a real check rather than a restatement of the build:

1. **Independent source of truth.** The allowed set is re-read from the target
   checkout's `data/datasets/*/config.yaml`, and cross-checked against the DB's
   own `dataset_destinations`. A disagreement between the two is itself a
   failure — that is what catches a DB built from a different revision of the
   configs than the one the operator is looking at.

2. **Deny-scan, not allow-list.** For every table that must *not* be present it
   searches each place a table name can hide. Scanning for what must not be
   there means the check does not need updating every time a new table is added
   to the build — the new table's contents are still swept for forbidden names.

The equality assertion is deliberately two-directional: the DB's table set must
*equal* the labelled set, not merely be contained in it. That catches both "int
data leaked to prod" and the converse, "prod-labelled data silently missing
from prod".

The meta / overview rule is destination-independent: those DBs are computed
once from prod-labelled inputs and copied verbatim to every instance, so on
*any* instance they may reference prod-labelled tables only.

On failure this raises DestinationGuardError. Callers abort the whole
promotion, leave the target untouched, and exit non-zero. There is no --force.
"""

from __future__ import annotations

import csv
import io
import logging
import os
import re
import sqlite3
import zipfile
from collections.abc import Collection, Mapping
from dataclasses import dataclass
from pathlib import Path

import yaml

from processing.build_info import read_build_uuid
from processing.exports import resolve_exports_dir
from processing.instances import INSTANCE_ORDER
from processing.sql_utils import quote_identifier, sanitize_identifier

logger = logging.getLogger(__name__)

_ABORT_BANNER = (
    "PROMOTION ABORTED — possible embargoed-data leak. Do not retry. "
    "Email psygene@ucsc.edu with this full error message."
)

# The prod-only rule for derived DBs (see module docstring).
_DERIVED_DESTINATION = "prod"


# A derived DB from a different main-DB build is stale, not leaked: it was
# computed from prod-labelled inputs either way. Telling the operator "possible
# leak, do not retry" for that sends them to email about a routine refresh.
_STALE_BANNER = (
    "PROMOTION ABORTED — dev's meta / overview DB is out of date with its main "
    "DB (usually `load-db` was re-run on dev without refreshing them). This is "
    "NOT a data leak. Re-run the promotion — it rebuilds dev's stale meta / "
    "overview DBs before promoting. (With --no-meta-analysis, the target's "
    "own meta DB is the stale one; drop that flag.)"
)


class DestinationGuardError(RuntimeError):
    """A destination check failed. The message is meant to be printed whole."""


def _fail(
    destination: str, db: Path, findings: list[str], stale: list[str]
) -> None:
    detail = "\n".join(f"  - {f}" for f in findings + stale)
    # Any leak-class finding gets the leak banner, even alongside stale ones.
    banner = _ABORT_BANNER if findings else _STALE_BANNER
    raise DestinationGuardError(
        f"\n{'=' * 78}\n"
        f"DESTINATION CHECK FAILED for {destination!r}\n"
        f"  database: {db}\n"
        f"{'=' * 78}\n"
        f"{detail}\n"
        f"{'=' * 78}\n"
        f"{banner}\n"
        f"{'=' * 78}"
    )


def _derived_db_path(
    db: Path,
    kind: str,
    *,
    staged_derived: Collection[str] | Mapping[str, Path] | None = None,
) -> Path:
    """The `-meta` / `-overview` DB that would be served beside `db`.

    For a live `sspsygene.db` that is `sspsygene-<kind>.db`. For a promotion's
    staged `sspsygene.db.new` (or `sspsygene.db.new.<pid>`), a staged derived
    file is inspected ONLY when `staged_derived` explicitly indicates that this
    run staged `kind` (either as a mapping ``{kind: path}`` or a collection
    containing ``kind``). Otherwise the live `sspsygene-<kind>.db` is checked,
    so a leftover `.new` from a prior aborted run never misleads the guard when
    `--no-meta-analysis` or `--no-overview` is used.
    """
    if isinstance(staged_derived, Mapping) and kind in staged_derived:
        return Path(staged_derived[kind])

    live = db
    if db.suffix == ".new":
        live = db.with_suffix("")
    elif ".new." in db.name:
        base, _, tail = db.name.rpartition(".new.")
        if tail.isdigit() and base:
            live = db.with_name(base)

    live_derived = live.with_name(f"{live.stem}-{kind}{live.suffix}")
    if staged_derived is not None and kind in staged_derived:
        return live_derived.with_name(live_derived.name + ".new")
    return live_derived


@dataclass(frozen=True)
class ConfigManifest:
    table_destinations: dict[str, set[str]]
    link_only_destinations: dict[str, set[str]]


def load_config_manifest(config_root: Path) -> ConfigManifest:
    """Read `deployTo` once from every on-disk dataset config under `config_root`.

    Deliberately an independent parse rather than a call into
    processing.config: this is the value the *checkout* declares, which is what
    we are cross-checking the DB against.
    """
    table_destinations: dict[str, set[str]] = {}
    link_only_destinations: dict[str, set[str]] = {}
    for yaml_path in sorted(config_root.rglob("config.yaml")):
        loaded = yaml.safe_load(yaml_path.read_text())
        if not loaded:
            continue
        deploy_to = loaded.get("deployTo")
        if not isinstance(deploy_to, list):
            raise DestinationGuardError(
                f"{yaml_path}: missing or malformed `deployTo`; cannot verify a "
                f"destination against configs that do not declare one."
            )
        dests = {d for d in deploy_to if d in INSTANCE_ORDER}
        tables = loaded.get("tables", []) or []
        if tables:
            for table in tables:
                name = table.get("table")
                if name:
                    table_destinations[name] = dests
        elif "links" in loaded:
            link_only_destinations[yaml_path.parent.name] = dests
    return ConfigManifest(
        table_destinations=table_destinations,
        link_only_destinations=link_only_destinations,
    )


def destinations_from_configs(config_root: Path) -> dict[str, set[str]]:
    """Read `deployTo` straight from the on-disk dataset configs."""
    return load_config_manifest(config_root).table_destinations


def link_only_destinations_from_configs(config_root: Path) -> dict[str, set[str]]:
    """`deployTo` of every link-only dataset (#242), keyed by dataset directory.

    A link-only dataset has dataset-level `links:` and no tables, so it never
    shows up in `destinations_from_configs`. Same independent parse."""
    return load_config_manifest(config_root).link_only_destinations


def _check_link_only(
    conn: sqlite3.Connection,
    destination: str,
    config_root: Path | None,
    findings: list[str],
    *,
    link_only_labels: dict[str, set[str]] | None = None,
) -> None:
    """Every link-only row must be labelled for `destination`, in the DB and in
    the checkout's configs; every link-only dataset labelled for it must be
    present (#242)."""
    rows: dict[str, set[str]] = {}
    if "link_only_publications" in _table_names(conn):
        rows = {
            dataset: set((deploy_to or "").split(","))
            for dataset, deploy_to in conn.execute(
                "SELECT dataset, deploy_to FROM link_only_publications"
            )
        }
    if link_only_labels is not None:
        config_labels: dict[str, set[str]] | None = link_only_labels
    elif config_root is not None:
        config_labels = link_only_destinations_from_configs(config_root)
    else:
        config_labels = None
    for dataset, in_db in sorted(rows.items()):
        if destination not in in_db:
            findings.append(
                f"link_only_publications contains dataset {dataset!r}, labelled "
                f"deployTo={sorted(in_db)} — NOT labelled for {destination}"
            )
        if config_labels is None:
            continue
        in_cfg = config_labels.get(dataset)
        if in_cfg is None:
            findings.append(
                f"link_only_publications names dataset {dataset!r}, which no "
                f"link-only config.yaml in {config_root} declares — the DB was "
                f"built from different configs than this checkout"
            )
        elif in_cfg != in_db:
            findings.append(
                f"link-only dataset {dataset!r}: DB says deployTo="
                f"{sorted(in_db)} but {config_root} says {sorted(in_cfg)} — the "
                f"DB was built from different configs than this checkout"
            )
    if config_labels is not None:
        missing = sorted(
            d for d, dests in config_labels.items()
            if destination in dests and d not in rows
        )
        if missing:
            findings.append(
                f"link_only_publications is MISSING {len(missing)} dataset(s) "
                f"labelled for {destination}: {missing}"
            )


def _table_names(conn: sqlite3.Connection, schema: str = "main") -> set[str]:
    safe_schema = quote_identifier(schema)
    return {
        row[0]
        for row in conn.execute(
            f"SELECT name FROM {safe_schema}.sqlite_master WHERE type='table'"
        )
    }


def _column_names(conn: sqlite3.Connection, table: str) -> set[str]:
    safe_table = quote_identifier(table)
    return {
        row[1]
        for row in conn.execute(f"PRAGMA table_info({safe_table})")
    }


def _compile_forbidden_patterns(
    forbidden: set[str],
) -> list[tuple[str, re.Pattern[str]]]:
    return [
        (
            name,
            re.compile(
                rf"(?<![A-Za-z0-9_-]){re.escape(name)}(?![A-Za-z0-9_-])"
            ),
        )
        for name in sorted(forbidden)
    ]


def _scan_column(
    conn: sqlite3.Connection,
    table: str,
    column: str,
    forbidden: set[str],
    findings: list[str],
    *,
    split: bool = False,
) -> None:
    """Flag any row of `table.column` naming a forbidden table.

    `split` handles the comma-joined columns (central_gene.dataset_names,
    overview_matrix_expansions.source_tables), where one cell can carry many
    table names.
    """
    safe_table = sanitize_identifier(table)
    safe_column = sanitize_identifier(column)
    if safe_table not in _table_names(conn):
        return
    if safe_column not in _column_names(conn, safe_table):
        return  # column absent in an older DB — nothing to scan
    rows = conn.execute(
        f'SELECT DISTINCT "{safe_column}" FROM "{safe_table}"'
    ).fetchall()
    for (value,) in rows:
        if not value:
            continue
        text = str(value)
        candidates = (
            {p.strip() for p in text.split(",")} if split else {text}
        )
        for hit in sorted(candidates & forbidden):
            findings.append(
                f"{table}.{column} references non-member table {hit!r}"
            )


def _scan_substring(
    conn: sqlite3.Connection,
    table: str,
    column: str,
    forbidden: set[str],
    findings: list[str],
) -> None:
    """Flag rows whose value *contains* a forbidden table name token.

    For paths and JSON blobs (export_files.path,
    overview_matrix_info.expanded_source_tables) where the name is embedded
    rather than being the whole cell. Uses boundary-aware matching so
    ``foo_bar`` or ``foo-v2`` does not false-positive for ``foo``.
    """
    safe_table = sanitize_identifier(table)
    safe_column = sanitize_identifier(column)
    if safe_table not in _table_names(conn):
        return
    if safe_column not in _column_names(conn, safe_table):
        return
    patterns = _compile_forbidden_patterns(forbidden)
    rows = conn.execute(
        f'SELECT DISTINCT "{safe_column}" FROM "{safe_table}"'
    ).fetchall()
    for (value,) in rows:
        if not value:
            continue
        text = str(value)
        for name, pattern in patterns:
            if pattern.search(text):
                findings.append(
                    f"{table}.{column} value {text!r} contains non-member "
                    f"table {name!r}"
                )


def _scan_export_zip_blob(
    conn: sqlite3.Connection, forbidden: set[str], findings: list[str]
) -> None:
    """Legacy fallback: inspect `all-tables.zip` BLOB when `export_files.content` exists."""
    if "export_files" not in _table_names(conn):
        return
    row = conn.execute(
        "SELECT content FROM export_files WHERE path = 'all-tables.zip'"
    ).fetchone()
    if not row or not row[0]:
        return
    try:
        with zipfile.ZipFile(io.BytesIO(row[0])) as zf:
            members = zf.namelist()
    except zipfile.BadZipFile:
        findings.append("export_files: all-tables.zip is not a readable zip")
        return
    patterns = _compile_forbidden_patterns(forbidden)
    for member in members:
        for name, pattern in patterns:
            if pattern.search(member):
                findings.append(
                    f"all-tables.zip contains {member!r}, which names "
                    f"non-member table {name!r}"
                )


def _scan_disk_exports(
    target_exports: Path,
    allowed: set[str],
    forbidden: set[str],
    findings: list[str],
    *,
    db_exports: dict[str, int] | None,
    require_dir: bool,
) -> None:
    """Verify the static exports directory and on-disk ``all-tables.zip``."""
    if target_exports.is_symlink():
        findings.append(f"exports directory must not be a symlink: {target_exports}")
        return
    if not target_exports.is_dir():
        if require_dir:
            findings.append(f"exports directory missing: {target_exports}")
        return

    patterns = _compile_forbidden_patterns(forbidden)
    disk_files: dict[str, int] = {}

    for dirpath, dirnames, filenames in os.walk(target_exports, followlinks=False):
        base = Path(dirpath)
        for d in dirnames:
            dp = base / d
            if dp.is_symlink():
                rel = dp.relative_to(target_exports).as_posix()
                findings.append(f"symlink not allowed in exports dir: {rel}")
        for f in filenames:
            fp = base / f
            rel = fp.relative_to(target_exports).as_posix()
            if fp.is_symlink():
                findings.append(f"symlink not allowed in exports dir: {rel}")
                continue
            for name, pattern in patterns:
                if pattern.search(rel):
                    findings.append(
                        f"exports dir contains {rel!r}, which names non-member table {name!r}"
                    )
            disk_files[rel] = fp.stat().st_size

    if db_exports is not None:
        extra = sorted(set(disk_files) - set(db_exports))
        missing = sorted(set(db_exports) - set(disk_files))
        if extra:
            findings.append(
                f"exports dir contains untracked file(s) not in export_files: {extra}"
            )
        if missing:
            findings.append(
                f"exports dir is missing file(s) listed in export_files: {missing}"
            )
        for p in sorted(set(disk_files) & set(db_exports)):
            if disk_files[p] != db_exports[p]:
                findings.append(
                    f"exports dir size mismatch for {p!r}: "
                    f"disk={disk_files[p]}, export_files={db_exports[p]}"
                )

    if require_dir:
        for table_name in sorted(allowed):
            if f"tables/{table_name}.tsv" not in disk_files:
                findings.append(
                    f"exports dir is missing allowed table TSV: tables/{table_name}.tsv"
                )
            if f"metadata/{table_name}.yaml" not in disk_files:
                findings.append(
                    f"exports dir is missing allowed table metadata: metadata/{table_name}.yaml"
                )

    if require_dir or "manifest.tsv" in disk_files:
        manifest_path = target_exports / "manifest.tsv"
        if "manifest.tsv" not in disk_files:
            findings.append("exports dir is missing manifest.tsv")
        else:
            try:
                with open(manifest_path, "r", encoding="utf-8", newline="") as mf:
                    reader = csv.DictReader(mf, delimiter="\t")
                    if reader.fieldnames is None or "table_name" not in reader.fieldnames:
                        findings.append("exports dir: manifest.tsv is missing table_name column")
                    else:
                        manifest_tables = {
                            row["table_name"]
                            for row in reader
                            if row.get("table_name")
                        }
                        for hit in sorted(manifest_tables & forbidden):
                            findings.append(
                                f"manifest.tsv references non-member table {hit!r}"
                            )
                        if require_dir:
                            extra_m = sorted(manifest_tables - allowed)
                            missing_m = sorted(allowed - manifest_tables)
                            if extra_m:
                                findings.append(
                                    f"manifest.tsv contains unexpected table(s): {extra_m}"
                                )
                            if missing_m:
                                findings.append(
                                    f"manifest.tsv is missing allowed table(s): {missing_m}"
                                )
            except (OSError, csv.Error) as err:
                findings.append(f"exports dir: failed to read manifest.tsv: {err}")

    zip_path = target_exports / "all-tables.zip"
    if zip_path.is_symlink():
        findings.append("symlink not allowed in exports dir: all-tables.zip")
    elif not zip_path.is_file():
        if require_dir:
            findings.append("exports dir: all-tables.zip is missing")
    else:
        try:
            with zipfile.ZipFile(zip_path, "r") as zf:
                members = zf.namelist()
        except (zipfile.BadZipFile, OSError):
            findings.append("exports dir: all-tables.zip is not a readable zip")
        else:
            for member in members:
                if member.startswith("/") or ".." in Path(member).parts:
                    findings.append(
                        f"all-tables.zip contains unsafe member path {member!r}"
                    )
                for name, pattern in patterns:
                    if pattern.search(member):
                        findings.append(
                            f"all-tables.zip contains {member!r}, which names "
                            f"non-member table {name!r}"
                        )
            if db_exports is not None:
                expected_members = set(db_exports) - {"all-tables.zip"}
                actual_members = set(members)
                extra_zip = sorted(actual_members - expected_members)
                missing_zip = sorted(expected_members - actual_members)
                if extra_zip:
                    findings.append(
                        f"all-tables.zip contains unexpected member(s): {extra_zip}"
                    )
                if missing_zip:
                    findings.append(
                        f"all-tables.zip is missing expected member(s): {missing_zip}"
                    )


def _scan_exports_and_zip(
    conn: sqlite3.Connection,
    target_exports: Path,
    allowed: set[str],
    forbidden: set[str],
    findings: list[str],
) -> None:
    """Verify ``export_files`` metadata, static exports dir, and ``all-tables.zip``."""
    has_export_files = "export_files" in _table_names(conn)
    if has_export_files:
        cols = _column_names(conn, "export_files")
        if "content" not in cols:
            db_exports = {
                str(path): int(size)
                for path, size in conn.execute("SELECT path, size FROM export_files")
            }
            _scan_disk_exports(
                target_exports,
                allowed,
                forbidden,
                findings,
                db_exports=db_exports,
                require_dir=True,
            )
            return
        # Legacy BLOB schema
        if target_exports.exists() or target_exports.is_symlink():
            _scan_disk_exports(
                target_exports,
                allowed,
                forbidden,
                findings,
                db_exports=None,
                require_dir=False,
            )
        if forbidden:
            _scan_export_zip_blob(conn, forbidden, findings)
        return

    # No export_files table, but exports dir exists on disk: still scan it
    if target_exports.exists() or target_exports.is_symlink():
        _scan_disk_exports(
            target_exports,
            allowed,
            forbidden,
            findings,
            db_exports=None,
            require_dir=False,
        )


def _verify_derived_db(
    path: Path,
    label: str,
    columns: list[tuple[str, str, bool]],
    allowed: set[str],
    all_known: set[str],
    findings: list[str],
    stale: list[str],
    main_uuid: str | None,
) -> None:
    """Check a `-meta` / `-overview` sibling, if present.

    Same rule on every instance: these are computed once from prod-labelled
    inputs and copied verbatim, so they may name prod-labelled tables only.
    """
    if not path.exists():
        return
    forbidden = all_known - allowed
    # Collect into a local list so this pass's findings can be labelled with the
    # file they came from without touching findings from earlier passes.
    local: list[str] = []
    conn = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    try:
        for table, column, split in columns:
            _scan_column(conn, table, column, forbidden, local, split=split)
        # expanded_source_tables is a JSON list, so the name is embedded in the
        # cell rather than being the whole of it.
        _scan_substring(conn, "overview_matrix_info", "value", forbidden, local)
        derived_uuid = None
        for info_table in ("meta_analysis_info", "overview_matrix_info"):
            if info_table in _table_names(conn):
                row = conn.execute(
                    f'SELECT value FROM "{info_table}" '
                    f"WHERE key = 'source_build_uuid'"
                ).fetchone()
                if row:
                    derived_uuid = row[0]
        if main_uuid and (not derived_uuid or derived_uuid != main_uuid):
            if not derived_uuid:
                stale.append(
                    f"{label}: records no source_build_uuid, while this "
                    f"main DB is build {main_uuid!r} — cannot verify the "
                    f"two describe the same dataset set"
                )
            else:
                stale.append(
                    f"{label}: built from main DB build {derived_uuid!r} but this "
                    f"main DB is build {main_uuid!r} — the two would be served "
                    f"together while describing different dataset sets"
                )
    finally:
        conn.close()
    findings.extend(f"{label}: {finding}" for finding in local)


def verify_destination(
    db: Path,
    destination: str,
    *,
    config_root: Path | None = None,
    context: str = "verify",
    check_derived: bool = True,
    exports_dir: Path | None = None,
    staged_derived: Collection[str] | Mapping[str, Path] | None = None,
) -> None:
    """Raise DestinationGuardError unless `db` is exactly right for `destination`.

    `config_root` is the checkout's data/datasets directory; when given, its
    `deployTo` lists are the source of truth and the DB's own
    `dataset_destinations` is cross-checked against them. When omitted (e.g.
    verifying a DB whose checkout isn't reachable) the DB's own labels are used
    alone, which is a weaker check — it can still catch a leak, but not a DB
    built from stale configs.
    """
    if destination not in INSTANCE_ORDER:
        raise DestinationGuardError(
            f"unknown destination {destination!r}; expected one of "
            f"{', '.join(INSTANCE_ORDER)}"
        )
    if not db.exists():
        raise DestinationGuardError(f"database not found: {db}")

    findings: list[str] = []
    stale: list[str] = []
    manifest = load_config_manifest(config_root) if config_root is not None else None
    conn = sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True)
    try:
        if "dataset_destinations" not in _table_names(conn):
            raise DestinationGuardError(
                f"{db} has no `dataset_destinations` table — it predates #225 "
                f"and its contents cannot be attributed to a destination. "
                f"Rebuild it with `sspsygene load-db` before promoting.\n"
                f"{_ABORT_BANNER}"
            )

        db_labels: dict[str, set[str]] = {}
        for table_name, dest in conn.execute(
            "SELECT table_name, destination FROM dataset_destinations"
        ):
            db_labels.setdefault(table_name, set()).add(dest)

        built = {
            row[0] for row in conn.execute("SELECT table_name FROM data_tables")
        }

        # ── Source of truth, and the cross-check that makes it independent ──
        if manifest is not None:
            config_labels = manifest.table_destinations
            all_known = set(config_labels)
            allowed = {t for t, d in config_labels.items() if destination in d}

            for table_name in sorted(set(db_labels) | set(config_labels)):
                in_db = db_labels.get(table_name)
                in_cfg = config_labels.get(table_name)
                if in_db is None:
                    # A dataset declared on disk but absent from this DB is only
                    # a problem if it should be here; the equality check below
                    # reports that with a clearer message.
                    continue
                if in_cfg is None:
                    findings.append(
                        f"dataset_destinations names table {table_name!r}, "
                        f"which no config.yaml in {config_root} declares — the "
                        f"DB was built from different configs than this checkout"
                    )
                elif in_db != in_cfg:
                    findings.append(
                        f"table {table_name!r}: DB says deployTo="
                        f"{sorted(in_db)} but {config_root} says "
                        f"{sorted(in_cfg)} — the DB was built from different "
                        f"configs than this checkout"
                    )
        else:
            all_known = set(db_labels)
            allowed = {t for t, d in db_labels.items() if destination in d}

        # ── Equality, in both directions ───────────────────────────────────
        leaked = built - allowed
        missing = allowed - built
        if leaked:
            findings.append(
                f"data_tables contains {len(leaked)} table(s) NOT labelled for "
                f"{destination}: {sorted(leaked)}"
            )
        if missing:
            findings.append(
                f"data_tables is MISSING {len(missing)} table(s) labelled for "
                f"{destination}: {sorted(missing)}"
            )

        # ── Deny-scan every place a table name can hide ─────────────────────
        forbidden = all_known - allowed
        if forbidden:
            present_objects = _table_names(conn)
            for hit in sorted(forbidden & present_objects):
                findings.append(
                    f"sqlite_master: the data table {hit!r} is physically "
                    f"present in the file"
                )
            for hit in sorted(
                name
                for name in forbidden
                for obj in present_objects
                if obj.startswith(f"{name}__")
            ):
                findings.append(
                    f"sqlite_master: a link table of non-member {hit!r} is "
                    f"physically present in the file"
                )

            _scan_column(conn, "data_tables", "table_name", forbidden, findings)
            _scan_column(
                conn, "changelog_entries", "table_name", forbidden, findings
            )
            _scan_column(
                conn, "dataset_destinations", "table_name", forbidden, findings
            )
            _scan_column(
                conn,
                "central_gene",
                "dataset_names",
                forbidden,
                findings,
                split=True,
            )
            _scan_column(
                conn, "central_gene_usage", "table_name", forbidden, findings
            )
            _scan_substring(conn, "export_files", "path", forbidden, findings)

        target_exports = resolve_exports_dir(db, exports_dir, prefer_staged=True)
        _scan_exports_and_zip(conn, target_exports, allowed, forbidden, findings)

        _check_link_only(
            conn,
            destination,
            config_root,
            findings,
            link_only_labels=(
                manifest.link_only_destinations if manifest is not None else None
            ),
        )

        main_uuid = read_build_uuid(conn)
    finally:
        conn.close()

    # ── The derived DBs, under the destination-independent prod-only rule ───
    if check_derived:
        prod_allowed = {
            t
            for t, d in (
                manifest.table_destinations if manifest is not None else db_labels
            ).items()
            if _DERIVED_DESTINATION in d
        }
        _verify_derived_db(
            _derived_db_path(db, "meta", staged_derived=staged_derived),
            "meta DB",
            [("combined_pvalue_groups", "source_table_names", True)],
            prod_allowed,
            all_known,
            findings,
            stale,
            main_uuid,
        )
        _verify_derived_db(
            _derived_db_path(db, "overview", staged_derived=staged_derived),
            "overview DB",
            [
                ("overview_matrix_expansions", "source_tables", True),
                ("overview_matrix_expanded_columns", "source_table", False),
                ("overview_matrix_expanded_cells", "source_table", False),
                ("overview_matrix_summary_columns", "source_table", False),
                ("overview_matrix_summary_cells", "source_table", False),
                ("overview_matrix_condition_columns", "source_table", False),
                ("overview_matrix_condition_cells", "source_table", False),
                ("overview_matrix_inferred_cells", "source_table", False),
                ("overview_matrix_shared_cells", "source_table", False),
                ("overview_matrix_shared_cells", "shared_with_table", False),
                ("overview_matrix_collated_contrib", "source_tables", True),
                ("overview_matrix_phenotype_tests", "source_table", False),
            ],
            prod_allowed,
            all_known,
            findings,
            stale,
            main_uuid,
        )

    if findings or stale:
        _fail(destination, db, findings, stale)

    logger.info(
        "%s: %s is valid for destination %r (%d data tables)",
        context,
        db.name,
        destination,
        len(built),
    )
