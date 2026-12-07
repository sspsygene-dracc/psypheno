"""Build the pre-extracted static download directory and SQLite metadata.

After load-db has populated the data tables, `write_exports()` writes the
downloadable artifacts into a sibling `exports/` directory on disk (with
group-writable ``0o2775`` directories and ``0o664`` files) and records
lightweight metadata (no BLOBs) in SQLite:

    export_files                 SQLite metadata table — one row per file:
        path TEXT PRIMARY KEY,   "tables/foo.tsv", "metadata/foo.yaml",
                                 "preprocessing/foo.yaml", "manifest.tsv",
                                 "ensembl_to_symbol.tsv", "README.txt",
                                 "all-tables.zip"
        content_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        last_modified INTEGER NOT NULL

The `/api/download/[...path]` Next.js endpoint validates paths against
`export_files` and streams the corresponding file directly from disk.
The SQLite DB itself is downloaded via `/api/download/sspsygene.db`.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import os
import re
import shutil
import sqlite3
import time
import zipfile
from contextlib import closing
from pathlib import Path
from typing import Any, BinaryIO, Iterator, cast

import yaml

from processing.file_perms import chmod_if_owned, mkdir_group_writable
from processing.sql_utils import quote_identifier, sanitize_identifier

logger = logging.getLogger(__name__)

# Mirrors web/lib/ensembl-symbol-resolver.ts: standalone or embedded ENSG /
# ENSMUSG / ENSDARG IDs, with optional `.<version>` suffix stripped on lookup.
_ENSG_PATTERN = re.compile(r"\b(ENS(?:MUS|DAR)?G\d+)(?:\.\d+)?\b")

_HASH_CHUNK_BYTES = 1024 * 1024


def _rmtree_if_exists(path: Path) -> None:
    if path.is_symlink() or path.is_file():
        path.unlink(missing_ok=True)
    elif path.exists():
        shutil.rmtree(path)


def resolve_exports_dir(
    db_path: Path,
    explicit: Path | str | None = None,
    *,
    prefer_staged: bool = False,
) -> Path:
    """Resolve the static exports directory corresponding to ``db_path``.

    Resolution rules:
    - If ``explicit`` is given, return ``Path(explicit)`` verbatim.
    - Otherwise inspect ``db_path`` (stripping a trailing ``.new`` suffix for
      staged DBs to obtain ``live_db``):
      - Honor ``SSPSYGENE_EXPORTS_DIR`` ONLY when ``SSPSYGENE_DATA_DB`` is set,
        resolves to ``live_db.resolve()``, and ``live_db.stem`` does not end
        with ``-int`` or ``-prod`` (preventing subset/verify runs from
        inheriting dev's ``SSPSYGENE_EXPORTS_DIR``).
      - If ``live_db.stem`` ends with ``-int`` or ``-prod``, return
        ``live_db.parent / f"{live_db.stem}-exports"`` so subset artifacts
        living beside ``sspsygene.db`` do not overwrite dev's ``exports/``.
      - Otherwise return ``live_db.parent / "exports"``.
    - When ``prefer_staged`` is True and ``db_path.suffix == ".new"`` (with no
      explicit override), return ``<base>.new`` if it exists on disk, else
      ``<base>``.
    """
    if explicit is not None:
        return Path(explicit)

    live_db = db_path.with_suffix("") if db_path.suffix == ".new" else db_path
    env_exports = os.environ.get("SSPSYGENE_EXPORTS_DIR")
    env_db = os.environ.get("SSPSYGENE_DATA_DB")

    use_env = False
    if env_exports and env_db and not live_db.stem.endswith(("-int", "-prod")):
        try:
            use_env = Path(env_db).resolve() == live_db.resolve()
        except OSError:
            use_env = False

    if use_env and env_exports:
        base = Path(env_exports)
    elif live_db.stem.endswith(("-int", "-prod")):
        base = live_db.parent / f"{live_db.stem}-exports"
    else:
        base = live_db.parent / "exports"

    if prefer_staged and db_path.suffix == ".new":
        staged = base.with_name(base.name + ".new")
        if staged.exists():
            return staged
    return base


def staging_exports_path(exports_dir: Path) -> Path:
    """Return ``<exports_dir>.new`` after removing any stale leftover."""
    staged = exports_dir.with_name(exports_dir.name + ".new")
    _rmtree_if_exists(staged)
    return staged


def _ensure_exports_perms(root: Path) -> None:
    """Enforce ``0o2775`` on owned dirs and ``0o664`` on owned files."""
    if not root.exists() or root.is_symlink():
        return
    chmod_if_owned(root, 0o2775)
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        for d in dirnames:
            chmod_if_owned(base / d, 0o2775)
        for f in filenames:
            chmod_if_owned(base / f, 0o664)


def swap_exports_dir(
    staged: Path,
    target: Path,
    *,
    keep_prev: bool = False,
) -> Path | None:
    """Atomically swap ``staged`` directory onto ``target`` with group-writable perms.

    Backs up an existing ``target`` to ``<target>.prev`` before moving
    ``staged`` into place, restores ``.prev`` on exception, and removes
    ``.prev`` on success unless ``keep_prev=True``.
    """
    if target.is_symlink():
        raise RuntimeError(f"Refusing to swap over symlinked exports dir: {target}")
    mkdir_group_writable(target.parent, 0o2775)
    _ensure_exports_perms(staged)
    prev = target.with_name(target.name + ".prev")
    _rmtree_if_exists(prev)
    if target.exists():
        target.replace(prev)
    try:
        staged.replace(target)
    except BaseException:
        if prev.exists() and not target.exists():
            prev.replace(target)
        raise
    if not keep_prev:
        _rmtree_if_exists(prev)
        return None
    return prev


def restore_exports_dir(target: Path, prev: Path | None) -> None:
    """Restore ``target`` from ``prev`` after a failed paired swap.

    If ``prev`` exists, removes the newly-swapped ``target`` and moves ``prev``
    back into place. If ``prev`` does not exist (there was no prior
    ``target`` before the swap), removes the newly-swapped ``target``.
    """
    _rmtree_if_exists(target)
    if prev is not None and prev.exists():
        prev.replace(target)


def _link_or_copy(src: Path, dst: Path) -> tuple[int, int]:
    """Hardlink ``src`` to ``dst``, falling back to ``shutil.copy2`` on OSError.

    Returns ``(size, int(mtime))``. Ensures owned ``dst`` is ``0o664``.
    """
    mkdir_group_writable(dst.parent, 0o2775)
    dst.unlink(missing_ok=True)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)
    chmod_if_owned(dst, 0o664)
    st = dst.stat()
    return st.st_size, int(st.st_mtime)


def _file_sha256_and_size(path: Path) -> tuple[str, int]:
    """Return ``(lowercase_hex_sha256, byte_size)`` streaming in 1 MiB chunks."""
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        while True:
            chunk = f.read(_HASH_CHUNK_BYTES)
            if not chunk:
                break
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


class _HashingBinaryWriter(io.RawIOBase):
    """Binary stream adapter that hashes and counts bytes while writing to disk."""

    def __init__(self, fh: BinaryIO) -> None:
        self._fh = fh
        self.hasher = hashlib.sha256()
        self.size = 0

    def writable(self) -> bool:
        return True

    def write(self, b: Any) -> int:
        data = bytes(b)
        self.hasher.update(data)
        self.size += len(data)
        return self._fh.write(data)

    def flush(self) -> None:
        if not self._fh.closed:
            self._fh.flush()

    def close(self) -> None:
        # Underlying file handle is owned by the caller's `with open(...)` block.
        pass


def _load_ensembl_symbol_map(conn: sqlite3.Connection) -> dict[str, str]:
    try:
        rows = conn.execute(
            "SELECT ensembl_id, symbol FROM ensembl_to_symbol"
        ).fetchall()
    except sqlite3.OperationalError:
        return {}
    return {ensg: symbol for ensg, symbol in rows}


def _substitute_ensgs(value: object, symbol_map: dict[str, str]) -> object:
    if not symbol_map or not isinstance(value, str) or "ENS" not in value:
        return value
    if not _ENSG_PATTERN.search(value):
        return value
    return _ENSG_PATTERN.sub(lambda m: symbol_map.get(m.group(1), m.group(0)), value)


# Dataset-tag columns (dataset_tags.py) and optional hash column. Selected only
# when present so exports of a hand-built / older data_tables schema keep working.
_OPTIONAL_DATA_TABLE_COLUMNS = (
    "model_system",
    "anatomy",
    "anatomy_column",
    "anatomy_map",
    "stage",
    "stage_detail",
    "experiment_type",
    "export_input_hash",
)

_TAG_COLUMNS = (
    "model_system",
    "anatomy",
    "anatomy_column",
    "anatomy_map",
    "stage",
    "stage_detail",
    "experiment_type",
)


def _list_data_tables(conn: sqlite3.Connection) -> list[sqlite3.Row]:
    conn.row_factory = sqlite3.Row
    present = {r[1] for r in conn.execute("PRAGMA table_info(data_tables)")}
    opt_select = "".join(
        f", {c}" for c in _OPTIONAL_DATA_TABLE_COLUMNS if c in present
    )
    rows = conn.execute(
        f"""SELECT table_name, short_label, medium_label, long_label, description,
                  gene_columns, gene_species, display_columns, scalar_columns,
                  link_tables, links, categories, source, assay, condition,
                  field_labels, organism, organism_key,
                  publication_title,
                  publication_first_author, publication_last_author,
                  publication_author_count, publication_authors, publication_year,
                  publication_journal, publication_doi, publication_pmid,
                  publication_sspsygene_grants,
                  pvalue_column, fdr_column, effect_column,
                  preprocessing{opt_select}
           FROM data_tables
           ORDER BY table_name"""
    ).fetchall()
    return list(rows)


def _split_csv(s: str | None) -> list[str]:
    if not s:
        return []
    return [x for x in s.split(",") if x]


def _parse_link_tables(spec: str | None) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    if not spec:
        return out
    for entry in spec.split(","):
        parts = entry.split(":")
        if len(parts) != 3:
            continue
        col, link_name, direction = parts
        if direction not in ("perturbed", "target"):
            continue
        out.append({
            "gene_column": col,
            "link_table": link_name,
            "perturbed_or_target": direction,
        })
    return out


def _parse_json_list(s: str | None) -> list[Any]:
    if not s:
        return []
    try:
        parsed = json.loads(s)
        return parsed if isinstance(parsed, list) else []
    except (TypeError, ValueError):
        return []


def _parse_json_dict(s: str | None) -> dict[Any, Any]:
    if not s:
        return {}
    try:
        parsed = json.loads(s)
        return parsed if isinstance(parsed, dict) else {}
    except (TypeError, ValueError):
        return {}


def _stream_table_rows(
    conn: sqlite3.Connection,
    table: str,
    columns: list[str],
) -> Iterator[tuple[Any, ...]]:
    """Yield `(row, ...)` tuples for the given table.

    Uses a fresh cursor and selects only the requested columns; ordered by
    `id` for deterministic output. Identifiers are validated via
    `quote_identifier` before SQL interpolation.
    """
    safe_table = quote_identifier(table)
    quoted = ", ".join(quote_identifier(c) for c in columns)
    cur = conn.cursor()
    cur.execute(f"SELECT {quoted} FROM {safe_table} ORDER BY id")
    for row in cur:
        yield row


def _stream_table_tsv_to_file(
    conn: sqlite3.Connection,
    table_row: sqlite3.Row,
    symbol_map: dict[str, str],
    out_path: Path,
) -> tuple[int, str, int]:
    """Stream one table's TSV directly to ``out_path`` in O(1) memory.

    Returns ``(row_count, sha256_hex, size)``.
    """
    mkdir_group_writable(out_path.parent, 0o2775)
    columns = _split_csv(table_row["display_columns"])
    if not columns:
        out_path.write_bytes(b"")
        chmod_if_owned(out_path, 0o664)
        return 0, hashlib.sha256(b"").hexdigest(), 0

    count = 0
    with open(out_path, "wb") as raw_fh:
        hash_writer = _HashingBinaryWriter(raw_fh)
        tw = io.TextIOWrapper(cast(BinaryIO, hash_writer), encoding="utf-8", newline="")
        try:
            writer = csv.writer(
                tw, delimiter="\t", quoting=csv.QUOTE_MINIMAL, lineterminator="\n"
            )
            writer.writerow(columns)
            for row in _stream_table_rows(conn, table_row["table_name"], columns):
                out_row: list[str] = []
                for cell in row:
                    if cell is None:
                        out_row.append("")
                        continue
                    substituted = _substitute_ensgs(cell, symbol_map)
                    out_row.append(str(substituted))
                writer.writerow(out_row)
                count += 1
            tw.flush()
        finally:
            tw.detach()

    chmod_if_owned(out_path, 0o664)
    return count, hash_writer.hasher.hexdigest(), hash_writer.size


def _stream_ensembl_symbol_tsv(
    conn: sqlite3.Connection, out_path: Path
) -> tuple[int, str, int]:
    """Stream ``ensembl_to_symbol.tsv`` to ``out_path``; return ``(rows, sha256, size)``."""
    mkdir_group_writable(out_path.parent, 0o2775)
    count = 0
    with open(out_path, "wb") as raw_fh:
        hash_writer = _HashingBinaryWriter(raw_fh)
        tw = io.TextIOWrapper(cast(BinaryIO, hash_writer), encoding="utf-8", newline="")
        try:
            writer = csv.writer(
                tw, delimiter="\t", quoting=csv.QUOTE_MINIMAL, lineterminator="\n"
            )
            writer.writerow(["ensembl_id", "symbol", "central_gene_id", "species"])
            try:
                cur = conn.execute(
                    "SELECT ensembl_id, symbol, central_gene_id, species "
                    "FROM ensembl_to_symbol ORDER BY ensembl_id"
                )
            except sqlite3.OperationalError:
                cur = None
            if cur is not None:
                for row in cur:
                    writer.writerow(row)
                    count += 1
            tw.flush()
        finally:
            tw.detach()

    chmod_if_owned(out_path, 0o664)
    return count, hash_writer.hasher.hexdigest(), hash_writer.size


def _table_metadata_dict(table_row: sqlite3.Row) -> dict[str, object]:
    """Reconstruct a per-table metadata dict from the data_tables row.

    Mirrors the original config.yaml per-table entry shape so users see
    something familiar; omits keys that aren't populated.
    """
    md: dict[str, object] = {
        "table": table_row["table_name"],
        "short_label": table_row["short_label"],
        "medium_label": table_row["medium_label"],
        "long_label": table_row["long_label"],
        "description": table_row["description"],
        "source": table_row["source"],
        "organism": table_row["organism"],
        "organism_key": _split_csv(table_row["organism_key"]),
        "assay": _split_csv(table_row["assay"]),
        "condition": _split_csv(table_row["condition"]),
        "categories": _split_csv(table_row["categories"]),
        "links": _parse_json_list(table_row["links"]),
        "gene_species": table_row["gene_species"],
        "gene_columns": _split_csv(table_row["gene_columns"]),
        "display_columns": _split_csv(table_row["display_columns"]),
        "scalar_columns": _split_csv(table_row["scalar_columns"]),
        "field_labels": _parse_json_dict(table_row["field_labels"]),
        "link_tables": _parse_link_tables(table_row["link_tables"]),
        "pvalue_column": table_row["pvalue_column"],
        "fdr_column": table_row["fdr_column"],
        "effect_column": table_row["effect_column"],
    }
    keys = set(table_row.keys())
    for col in _TAG_COLUMNS:
        if col not in keys or table_row[col] is None:
            continue
        if col == "anatomy":
            md[col] = _parse_json_list(table_row[col])
        elif col == "anatomy_map":
            md[col] = _parse_json_dict(table_row[col])
        else:
            md[col] = table_row[col]
    publication: dict[str, object] = {}
    if table_row["publication_title"]:
        publication["title"] = table_row["publication_title"]
    if table_row["publication_first_author"]:
        publication["first_author"] = table_row["publication_first_author"]
    if table_row["publication_last_author"]:
        publication["last_author"] = table_row["publication_last_author"]
    if table_row["publication_author_count"] is not None:
        publication["author_count"] = table_row["publication_author_count"]
    authors = _parse_json_list(table_row["publication_authors"])
    if authors:
        publication["authors"] = authors
    if table_row["publication_year"] is not None:
        publication["year"] = table_row["publication_year"]
    if table_row["publication_journal"]:
        publication["journal"] = table_row["publication_journal"]
    if table_row["publication_doi"]:
        publication["doi"] = table_row["publication_doi"]
    if table_row["publication_pmid"]:
        publication["pmid"] = table_row["publication_pmid"]
    grants = _parse_json_list(table_row["publication_sspsygene_grants"])
    if grants:
        publication["sspsygene_grants"] = grants
    if publication:
        md["publication"] = publication
    return {
        k: v
        for k, v in md.items()
        if v not in (None, "", [], {})
    }


def _build_table_metadata_yaml(table_row: sqlite3.Row) -> bytes:
    md = _table_metadata_dict(table_row)
    return yaml.safe_dump(
        md, sort_keys=False, allow_unicode=True, width=100
    ).encode("utf-8")


def _build_preprocessing_yaml(table_row: sqlite3.Row) -> bytes | None:
    """Per-table preprocessing provenance (#150). Returns None if absent."""
    raw = table_row["preprocessing"]
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        logger.warning(
            "preprocessing JSON for %s is malformed; skipping",
            table_row["table_name"],
        )
        return None
    return yaml.safe_dump(
        parsed, sort_keys=False, allow_unicode=True, width=100
    ).encode("utf-8")


def _build_manifest(
    table_rows: list[sqlite3.Row],
    row_counts: dict[str, int],
) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(
        buf, delimiter="\t", quoting=csv.QUOTE_MINIMAL, lineterminator="\n"
    )
    writer.writerow([
        "table_name",
        "short_label",
        "medium_label",
        "row_count",
        "columns",
        "organism",
        "assay",
        "publication_doi",
        "tsv_path",
        "metadata_path",
        "preprocessing_path",
        "source_links",
    ])
    for r in table_rows:
        tn = r["table_name"]
        writer.writerow([
            tn,
            r["short_label"] or "",
            r["medium_label"] or "",
            row_counts.get(tn, 0),
            ",".join(_split_csv(r["display_columns"])),
            r["organism"] or "",
            r["assay"] or "",
            r["publication_doi"] or "",
            f"tables/{tn}.tsv",
            f"metadata/{tn}.yaml",
            f"preprocessing/{tn}.yaml" if r["preprocessing"] else "",
            ";".join(
                link["url"]
                for link in _parse_json_list(r["links"])
                if isinstance(link, dict) and "url" in link
            ),
        ])
    return buf.getvalue().encode("utf-8")


_README = """\
SSPsyGene Knowledge Base — data export bundle
=============================================

This bundle contains the processed data tables used by https://psypheno.gi.ucsc.edu/.
Gene identifiers have been resolved to gene symbols (HGNC for human, MGI for mouse)
where mappings exist; rows otherwise carry the raw identifier they were loaded with.

Layout
------
  manifest.tsv                Index: one row per data table, with row counts,
                              columns, and pointers to the per-table files.
  tables/{table}.tsv          Full per-table data dump, tab-separated.
  metadata/{table}.yaml       Per-table metadata: description, columns +
                              field labels, source, links, gene mappings,
                              and citation.
  preprocessing/{table}.yaml  Per-table preprocessing provenance: which
                              gene-symbol rescues fired, what was dropped,
                              row counts before/after each step. Only
                              present for tables whose dataset ships a
                              preprocessing.yaml.
  ensembl_to_symbol.tsv       Ensembl ID ↔ gene symbol mapping used by
                              the website.
  README.txt                  This file.

Loading in R
------------
  manifest <- read.delim("manifest.tsv", stringsAsFactors = FALSE)
  tbl      <- read.delim("tables/perturb_fish_astro.tsv", stringsAsFactors = FALSE)
  head(tbl)

Loading in Python (pandas)
--------------------------
  import pandas as pd
  manifest = pd.read_csv("manifest.tsv", sep="\\t")
  tbl      = pd.read_csv("tables/perturb_fish_astro.tsv", sep="\\t")

Citing a dataset
----------------
Each metadata/{table}.yaml file includes the underlying publication block
(first/last author, year, journal, DOI, PMID, SSPsyGene grants). Please cite
the original publication when using a dataset.
"""


_MIME_BY_EXT: dict[str, str] = {
    ".tsv": "text/tab-separated-values; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".yaml": "application/x-yaml; charset=utf-8",
    ".yml": "application/x-yaml; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".zip": "application/zip",
}


def _content_type_for(path: str) -> str:
    _, ext = os.path.splitext(path)
    return _MIME_BY_EXT.get(ext.lower(), "application/octet-stream")


def _ensure_export_files_table(conn: sqlite3.Connection) -> None:
    # Use transactional DDL (not executescript, which auto-commits) so a
    # recording or commit failure rolls back to the previous export_files table.
    if not conn.in_transaction:
        conn.execute("BEGIN")
    conn.execute("DROP TABLE IF EXISTS export_files")
    conn.execute(
        """
        CREATE TABLE export_files (
            path TEXT PRIMARY KEY,
            content_type TEXT NOT NULL,
            size INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            last_modified INTEGER NOT NULL
        ) WITHOUT ROWID
        """
    )


def _load_prev_state(
    prev_db_path: Path | None,
    prev_exports_dir: Path | None,
) -> tuple[
    dict[str, tuple[int, str, int]],
    dict[str, str],
    dict[str, int],
]:
    """Best-effort load of previous export metadata, input hashes, and row counts.

    Fails open to empty dicts if the prior DB/dir is absent or uses an older
    schema without ``sha256`` / ``export_input_hash``.
    """
    prev_meta: dict[str, tuple[int, str, int]] = {}
    prev_input_hashes: dict[str, str] = {}
    prev_row_counts: dict[str, int] = {}

    if prev_db_path is not None and prev_db_path.is_file():
        try:
            with closing(
                sqlite3.connect(f"{prev_db_path.resolve().as_uri()}?mode=ro", uri=True)
            ) as conn:
                tables = {
                    r[0]
                    for r in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type='table'"
                    )
                }
                if "export_files" in tables:
                    cols = {
                        r[1] for r in conn.execute("PRAGMA table_info(export_files)")
                    }
                    if {"path", "size", "sha256", "last_modified"} <= cols:
                        for path, size, sha, mtime in conn.execute(
                            "SELECT path, size, sha256, last_modified FROM export_files"
                        ):
                            prev_meta[str(path)] = (int(size), str(sha), int(mtime))
                if "data_tables" in tables:
                    dt_cols = {
                        r[1] for r in conn.execute("PRAGMA table_info(data_tables)")
                    }
                    if "export_input_hash" in dt_cols:
                        for tn, h in conn.execute(
                            "SELECT table_name, export_input_hash FROM data_tables "
                            "WHERE export_input_hash IS NOT NULL"
                        ):
                            prev_input_hashes[str(tn)] = str(h)
        except sqlite3.Error:
            prev_meta = {}
            prev_input_hashes = {}

    if prev_exports_dir is not None:
        manifest_path = prev_exports_dir / "manifest.tsv"
        if manifest_path.is_file() and not manifest_path.is_symlink():
            try:
                with open(manifest_path, "r", encoding="utf-8", newline="") as f:
                    reader = csv.DictReader(f, delimiter="\t")
                    for row in reader:
                        tn = row.get("table_name")
                        rc = row.get("row_count")
                        if tn and rc is not None and rc != "":
                            prev_row_counts[tn] = int(rc)
            except (OSError, ValueError, csv.Error):
                prev_row_counts = {}

    return prev_meta, prev_input_hashes, prev_row_counts


def _write_or_link_bytes(
    stage_dir: Path,
    prev_dir: Path | None,
    prev_meta: dict[str, tuple[int, str, int]],
    rel: str,
    data: bytes,
    now: int,
) -> tuple[int, str, int]:
    """Write ``data`` to ``stage_dir / rel`` or hardlink ``prev_dir / rel`` if identical."""
    sha = hashlib.sha256(data).hexdigest()
    size = len(data)
    dst = stage_dir / rel

    if prev_dir is not None and rel in prev_meta and prev_meta[rel][1] == sha:
        prev_file = prev_dir / rel
        if (
            prev_file.is_file()
            and not prev_file.is_symlink()
            and prev_file.stat().st_size == size
            and _file_sha256_and_size(prev_file) == (sha, size)
        ):
            linked_size, linked_mtime = _link_or_copy(prev_file, dst)
            return linked_size, sha, linked_mtime

    mkdir_group_writable(dst.parent, 0o2775)
    dst.write_bytes(data)
    chmod_if_owned(dst, 0o664)
    return size, sha, now


def _build_or_reuse_zip(
    stage_dir: Path,
    entries: dict[str, tuple[int, str, int]],
    prev_dir: Path | None,
    prev_meta: dict[str, tuple[int, str, int]],
    now: int,
) -> tuple[int, str, int]:
    """Hardlink ``all-tables.zip`` if members match ``prev_meta``; else stream-build."""
    current_member_hashes = {rel: meta[1] for rel, meta in entries.items()}
    prev_member_hashes = {
        p: m[1] for p, m in prev_meta.items() if p != "all-tables.zip"
    }

    if (
        prev_dir is not None
        and "all-tables.zip" in prev_meta
        and current_member_hashes == prev_member_hashes
    ):
        prev_zip = prev_dir / "all-tables.zip"
        prev_size, prev_sha, _ = prev_meta["all-tables.zip"]
        if (
            prev_zip.is_file()
            and not prev_zip.is_symlink()
            and prev_zip.stat().st_size == prev_size
            and _file_sha256_and_size(prev_zip) == (prev_sha, prev_size)
        ):
            linked_size, linked_mtime = _link_or_copy(
                prev_zip, stage_dir / "all-tables.zip"
            )
            return linked_size, prev_sha, linked_mtime

    stage_zip = stage_dir / "all-tables.zip"
    with zipfile.ZipFile(
        stage_zip, "w", zipfile.ZIP_DEFLATED, compresslevel=6
    ) as zf:
        for rel in sorted(current_member_hashes):
            zf.write(stage_dir / rel, arcname=rel)
    chmod_if_owned(stage_zip, 0o664)
    zip_sha, zip_size = _file_sha256_and_size(stage_zip)
    return zip_size, zip_sha, now


def _record_export_files(
    conn: sqlite3.Connection,
    entries: dict[str, tuple[int, str, int]],
) -> None:
    _ensure_export_files_table(conn)
    conn.executemany(
        "INSERT INTO export_files "
        "(path, content_type, size, sha256, last_modified) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (rel, _content_type_for(rel), size, sha, mtime)
            for rel, (size, sha, mtime) in sorted(entries.items())
        ],
    )


def write_exports(
    db_path: Path | str,
    exports_dir: Path | str | None = None,
    *,
    prev_exports_dir: Path | str | None = None,
    prev_db_path: Path | str | None = None,
    swap: bool | None = None,
) -> None:
    """Write static download artifacts to disk and metadata into ``export_files``.

    When ``exports_dir`` is omitted, resolves the sibling directory via
    ``resolve_exports_dir(Path(db_path))``, stages into ``<dir>.new``, and
    atomically swaps into place unless ``swap=False``. When callers pass an
    explicit ``exports_dir`` (e.g. ``sq_load`` passing a pre-staged directory),
    artifacts are written directly into ``exports_dir`` and swapping is left to
    the caller unless ``swap=True``.
    """
    db_p = Path(db_path)
    do_swap = (exports_dir is None) if swap is None else swap

    if exports_dir is None:
        target_dir = resolve_exports_dir(db_p)
    else:
        target_dir = Path(exports_dir)

    if do_swap and target_dir.is_symlink():
        raise RuntimeError(
            f"Refusing to swap over symlinked exports dir: {target_dir}"
        )

    stage_dir = (
        staging_exports_path(target_dir)
        if (exports_dir is None or do_swap)
        else target_dir
    )

    if prev_exports_dir is not None:
        p_dir = Path(prev_exports_dir)
        resolved_prev_dir: Path | None = (
            p_dir if p_dir.is_dir() and not p_dir.is_symlink() else None
        )
    elif exports_dir is None and target_dir.is_dir() and not target_dir.is_symlink():
        resolved_prev_dir = target_dir
    else:
        resolved_prev_dir = None

    if prev_db_path is not None:
        p_db = Path(prev_db_path)
        resolved_prev_db: Path | None = p_db if p_db.exists() else None
    elif exports_dir is None and db_p.exists():
        resolved_prev_db = db_p
    else:
        resolved_prev_db = None

    # Load previous metadata/hashes BEFORE _ensure_export_files_table drops export_files
    # (critical when db_p == resolved_prev_db). When db_p and resolved_prev_db
    # are the same file (in-place write_exports call), data_tables.export_input_hash
    # already reflects any in-place mutations, so ignore prev_input_hashes and
    # rely on streamed content sha256 matching against prev_meta instead.
    prev_meta, prev_input_hashes, prev_row_counts = _load_prev_state(
        resolved_prev_db, resolved_prev_dir
    )
    if resolved_prev_db is not None and resolved_prev_db.resolve() == db_p.resolve():
        prev_input_hashes = {}

    now = int(time.time())
    mkdir_group_writable(stage_dir, 0o2775)
    for sub in ("tables", "metadata", "preprocessing"):
        mkdir_group_writable(stage_dir / sub, 0o2775)

    try:
        with closing(sqlite3.connect(str(db_p))) as conn, conn:  # pylint: disable=confusing-with-statement
            conn.row_factory = sqlite3.Row
            symbol_map = _load_ensembl_symbol_map(conn)
            logger.info("Loaded %d ensembl-to-symbol mappings", len(symbol_map))

            entries: dict[str, tuple[int, str, int]] = {}

            # 1. ensembl_to_symbol.tsv
            stage_ens = stage_dir / "ensembl_to_symbol.tsv"
            ensembl_rows, ens_sha, ens_size = _stream_ensembl_symbol_tsv(
                conn, stage_ens
            )
            prev_ens_meta = prev_meta.get("ensembl_to_symbol.tsv")
            ensembl_unchanged = (
                prev_ens_meta is not None and ens_sha == prev_ens_meta[1]
            )
            ens_mtime = now
            if (
                ensembl_unchanged
                and resolved_prev_dir is not None
                and prev_ens_meta is not None
            ):
                prev_ens = resolved_prev_dir / "ensembl_to_symbol.tsv"
                if (
                    prev_ens.is_file()
                    and not prev_ens.is_symlink()
                    and prev_ens.stat().st_size == prev_ens_meta[0]
                    and _file_sha256_and_size(prev_ens)
                    == (prev_ens_meta[1], prev_ens_meta[0])
                ):
                    ens_size, ens_mtime = _link_or_copy(prev_ens, stage_ens)
            entries["ensembl_to_symbol.tsv"] = (ens_size, ens_sha, ens_mtime)
            logger.info("Wrote ensembl_to_symbol.tsv with %d rows", ensembl_rows)

            # 2. Per-table TSVs, metadata YAMLs, preprocessing YAMLs
            table_rows = _list_data_tables(conn)
            logger.info("Exporting %d data tables", len(table_rows))

            row_counts: dict[str, int] = {}
            preprocessing_count = 0
            reused_tsvs = 0
            for r in table_rows:
                tn = r["table_name"]
                tsv_rel = f"tables/{tn}.tsv"
                stage_tsv = stage_dir / tsv_rel
                keys = set(r.keys())
                cur_input_hash = (
                    r["export_input_hash"] if "export_input_hash" in keys else None
                )

                reused = False
                if (
                    resolved_prev_dir is not None
                    and ensembl_unchanged
                    and cur_input_hash is not None
                    and cur_input_hash == prev_input_hashes.get(tn)
                    and tn in prev_row_counts
                    and tsv_rel in prev_meta
                ):
                    prev_size, prev_sha, _ = prev_meta[tsv_rel]
                    prev_tsv = resolved_prev_dir / tsv_rel
                    if (
                        prev_tsv.is_file()
                        and not prev_tsv.is_symlink()
                        and prev_tsv.stat().st_size == prev_size
                        and _file_sha256_and_size(prev_tsv) == (prev_sha, prev_size)
                    ):
                        size, mtime = _link_or_copy(prev_tsv, stage_tsv)
                        entries[tsv_rel] = (size, prev_sha, mtime)
                        row_counts[tn] = prev_row_counts[tn]
                        reused = True
                        reused_tsvs += 1

                if not reused:
                    row_count, sha, size = _stream_table_tsv_to_file(
                        conn, r, symbol_map, stage_tsv
                    )
                    row_counts[tn] = row_count
                    mtime = now
                    if (
                        resolved_prev_dir is not None
                        and tsv_rel in prev_meta
                        and sha == prev_meta[tsv_rel][1]
                    ):
                        prev_tsv = resolved_prev_dir / tsv_rel
                        prev_size = prev_meta[tsv_rel][0]
                        if (
                            prev_tsv.is_file()
                            and not prev_tsv.is_symlink()
                            and prev_tsv.stat().st_size == prev_size
                            and _file_sha256_and_size(prev_tsv) == (sha, prev_size)
                        ):
                            size, mtime = _link_or_copy(prev_tsv, stage_tsv)
                    entries[tsv_rel] = (size, sha, mtime)

                metadata_bytes = _build_table_metadata_yaml(r)
                entries[f"metadata/{tn}.yaml"] = _write_or_link_bytes(
                    stage_dir,
                    resolved_prev_dir,
                    prev_meta,
                    f"metadata/{tn}.yaml",
                    metadata_bytes,
                    now,
                )

                preprocessing_bytes = _build_preprocessing_yaml(r)
                if preprocessing_bytes is not None:
                    entries[f"preprocessing/{tn}.yaml"] = _write_or_link_bytes(
                        stage_dir,
                        resolved_prev_dir,
                        prev_meta,
                        f"preprocessing/{tn}.yaml",
                        preprocessing_bytes,
                        now,
                    )
                    preprocessing_count += 1

            logger.info(
                "Exported %d tables (%d reused via hardlink); preprocessing YAML for %d",
                len(table_rows),
                reused_tsvs,
                preprocessing_count,
            )

            # 3. manifest.tsv & README.txt
            manifest_bytes = _build_manifest(table_rows, row_counts)
            entries["manifest.tsv"] = _write_or_link_bytes(
                stage_dir,
                resolved_prev_dir,
                prev_meta,
                "manifest.tsv",
                manifest_bytes,
                now,
            )
            entries["README.txt"] = _write_or_link_bytes(
                stage_dir,
                resolved_prev_dir,
                prev_meta,
                "README.txt",
                _README.encode("utf-8"),
                now,
            )

            # 4. Selective all-tables.zip
            entries["all-tables.zip"] = _build_or_reuse_zip(
                stage_dir, entries, resolved_prev_dir, prev_meta, now
            )

            # 5. Swap staged exports into place before committing SQLite metadata
            # so a swap failure never leaves export_files pointing at unswapped
            # files, and roll back both if recording/commit fails.
            prev_backup: Path | None = None
            if do_swap:
                prev_backup = swap_exports_dir(
                    stage_dir, target_dir, keep_prev=True
                )
            try:
                _record_export_files(conn, entries)
                conn.commit()
            except BaseException:
                conn.rollback()
                if do_swap:
                    restore_exports_dir(target_dir, prev_backup)
                raise
            if prev_backup is not None:
                _rmtree_if_exists(prev_backup)
    except BaseException:
        if exports_dir is None or do_swap:
            _rmtree_if_exists(stage_dir)
        raise

    logger.info(
        "Static exports written to %s and metadata recorded in %s",
        target_dir if do_swap else stage_dir,
        db_p,
    )


def write_subset_exports(
    db_path: Path,
    exports_dir: Path,
    *,
    source_exports_dir: Path | None = None,
    prev_exports_dir: Path | None = None,
    prev_db_path: Path | None = None,
) -> None:
    """Write static exports for a subsetted DB into ``exports_dir``.

    Hardlinks allowed per-table TSV, metadata YAML, and preprocessing YAML
    artifacts from ``source_exports_dir`` when available (falling back to
    SQLite generation when ``source_exports_dir`` lacks a file), generates
    filtered ``ensembl_to_symbol.tsv``, ``manifest.tsv``, and ``README.txt``,
    builds a filtered ``all-tables.zip`` (reusing ``prev_exports_dir`` if
    unchanged), and records lightweight metadata in ``export_files``.
    """
    src_dir = (
        source_exports_dir
        if source_exports_dir is not None
        and source_exports_dir.is_dir()
        and not source_exports_dir.is_symlink()
        else None
    )
    prev_dir = (
        prev_exports_dir
        if prev_exports_dir is not None
        and prev_exports_dir.is_dir()
        and not prev_exports_dir.is_symlink()
        else None
    )
    prev_meta, _, _ = _load_prev_state(prev_db_path, prev_dir)
    src_row_counts = _load_prev_state(None, src_dir)[2]

    now = int(time.time())
    mkdir_group_writable(exports_dir, 0o2775)
    for sub in ("tables", "metadata", "preprocessing"):
        mkdir_group_writable(exports_dir / sub, 0o2775)

    with closing(sqlite3.connect(str(db_path))) as conn, conn:  # pylint: disable=confusing-with-statement
        conn.row_factory = sqlite3.Row
        symbol_map = _load_ensembl_symbol_map(conn)
        table_rows = _list_data_tables(conn)

        entries: dict[str, tuple[int, str, int]] = {}
        row_counts: dict[str, int] = {}

        # Subsetted ensembl_to_symbol.tsv (only surviving genes)
        stage_ens = exports_dir / "ensembl_to_symbol.tsv"
        _, ens_sha, ens_size = _stream_ensembl_symbol_tsv(conn, stage_ens)
        entries["ensembl_to_symbol.tsv"] = (ens_size, ens_sha, now)

        for r in table_rows:
            tn = r["table_name"]
            tsv_rel = f"tables/{tn}.tsv"
            stage_tsv = exports_dir / tsv_rel
            src_tsv = (src_dir / tsv_rel) if src_dir is not None else None
            if (
                src_tsv is not None
                and src_tsv.is_file()
                and not src_tsv.is_symlink()
            ):
                size, mtime = _link_or_copy(src_tsv, stage_tsv)
                sha, _ = _file_sha256_and_size(stage_tsv)
                if tn in src_row_counts:
                    row_counts[tn] = src_row_counts[tn]
                else:
                    safe_tn = sanitize_identifier(tn)
                    row_counts[tn] = int(
                        conn.execute(f'SELECT COUNT(*) FROM "{safe_tn}"').fetchone()[0]
                    )
                entries[tsv_rel] = (size, sha, mtime)
            else:
                row_count, sha, size = _stream_table_tsv_to_file(
                    conn, r, symbol_map, stage_tsv
                )
                row_counts[tn] = row_count
                entries[tsv_rel] = (size, sha, now)

            md_rel = f"metadata/{tn}.yaml"
            src_md = (src_dir / md_rel) if src_dir is not None else None
            if src_md is not None and src_md.is_file() and not src_md.is_symlink():
                size, mtime = _link_or_copy(src_md, exports_dir / md_rel)
                sha, _ = _file_sha256_and_size(exports_dir / md_rel)
                entries[md_rel] = (size, sha, mtime)
            else:
                entries[md_rel] = _write_or_link_bytes(
                    exports_dir,
                    None,
                    {},
                    md_rel,
                    _build_table_metadata_yaml(r),
                    now,
                )

            if r["preprocessing"]:
                pp_rel = f"preprocessing/{tn}.yaml"
                src_pp = (src_dir / pp_rel) if src_dir is not None else None
                if (
                    src_pp is not None
                    and src_pp.is_file()
                    and not src_pp.is_symlink()
                ):
                    size, mtime = _link_or_copy(src_pp, exports_dir / pp_rel)
                    sha, _ = _file_sha256_and_size(exports_dir / pp_rel)
                    entries[pp_rel] = (size, sha, mtime)
                else:
                    pp_bytes = _build_preprocessing_yaml(r)
                    if pp_bytes is not None:
                        entries[pp_rel] = _write_or_link_bytes(
                            exports_dir, None, {}, pp_rel, pp_bytes, now
                        )

        manifest_bytes = _build_manifest(table_rows, row_counts)
        entries["manifest.tsv"] = _write_or_link_bytes(
            exports_dir, prev_dir, prev_meta, "manifest.tsv", manifest_bytes, now
        )

        readme_bytes = _README.encode("utf-8")
        readme_sha = hashlib.sha256(readme_bytes).hexdigest()
        src_readme = (src_dir / "README.txt") if src_dir is not None else None
        if (
            src_readme is not None
            and src_readme.is_file()
            and not src_readme.is_symlink()
            and _file_sha256_and_size(src_readme) == (readme_sha, len(readme_bytes))
        ):
            size, mtime = _link_or_copy(src_readme, exports_dir / "README.txt")
            entries["README.txt"] = (size, readme_sha, mtime)
        else:
            entries["README.txt"] = _write_or_link_bytes(
                exports_dir, prev_dir, prev_meta, "README.txt", readme_bytes, now
            )

        entries["all-tables.zip"] = _build_or_reuse_zip(
            exports_dir, entries, prev_dir, prev_meta, now
        )
        _record_export_files(conn, entries)
        conn.commit()
