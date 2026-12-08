"""Content-addressed cache for R meta-analysis results.

The R script (`compute_combined.R`) is deterministic given its CSV inputs,
so when the same inputs recur across `load-db` runs we can skip Rscript
entirely. Cache key = SHA-256 over `{collapsed_pvalues.csv bytes,
raw_pvalues.csv bytes, compute_combined.R bytes}` — including the script
auto-invalidates when the R logic changes. Cached entries are stored as
flat files: `<cache_dir>/<sha>.csv`.

Test/production isolation is enforced by the hash itself: `--test` runs
filter genes upstream, producing strictly different input bytes from
production runs, so their hashes never collide.
"""

import hashlib
import os
import shutil
import tempfile
from pathlib import Path

from processing.file_perms import mkdir_group_writable

from .collection import precollapse
from .data import CollectedPvalues

_DEFAULT_CACHE_DIR = (
    Path(__file__).resolve().parent.parent.parent.parent / "r-cache"
)


def cache_dir() -> Path:
    """Resolve the cache directory, honoring SSPSYGENE_R_CACHE_DIR.

    Defaults to `processing/r-cache/` (sibling of `src/`). Created on first
    call; safe to invoke repeatedly.
    """
    override = os.environ.get("SSPSYGENE_R_CACHE_DIR")
    out = Path(override) if override else _DEFAULT_CACHE_DIR
    mkdir_group_writable(out)
    return out


def collapsed_csv_bytes(pvalues: CollectedPvalues) -> bytes:
    """Build the bytes of the collapsed_pvalues.csv R input in memory.

    Byte-for-byte identical to `csv.writer` output: CRLF line terminators,
    same row order (genes sorted, per-table buckets sorted by table name),
    same scientific formatting `:.17e`.
    """
    per_table = pvalues.per_table
    lines = ["gene_id,pvalue"]
    append = lines.append
    for gene_id in sorted(per_table.keys()):
        per_tbl = per_table[gene_id]
        for tbl_name in sorted(per_tbl.keys()):
            append(f"{gene_id},{precollapse(per_tbl[tbl_name]):.17e}")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")


def raw_csv_bytes(pvalues: CollectedPvalues) -> bytes:
    """Build the bytes of the raw_pvalues.csv R input in memory.

    See `collapsed_csv_bytes` for the byte-equivalence guarantee.
    """
    all_pvalues = pvalues.all_pvalues
    lines = ["gene_id,pvalue"]
    append = lines.append
    for gene_id in sorted(all_pvalues.keys()):
        prefix = f"{gene_id},"
        for pval in all_pvalues[gene_id]:
            append(f"{prefix}{pval:.17e}")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")


def _frame(h: "hashlib._Hash", name: str, data: bytes) -> None:
    """Length-prefixed framing so concat (a, b) cannot collide with (a', b')."""
    h.update(name.encode("utf-8"))
    h.update(b"\0")
    h.update(len(data).to_bytes(8, "big"))
    h.update(data)


def compute_key(tmp_dir: Path, r_script: Path) -> str:
    """SHA-256 key derived from R input CSVs already on disk.

    `tmp_dir` is the directory `write_r_inputs` populated; we hash the two
    input CSVs in a fixed order with length-prefix separators so that no
    pair of (csv_a_bytes, csv_b_bytes) can collide with a different pair
    by concatenation.
    """
    h = hashlib.sha256()
    for name in ("collapsed_pvalues.csv", "raw_pvalues.csv"):
        _frame(h, name, (tmp_dir / name).read_bytes())
    _frame(h, "compute_combined.R", r_script.read_bytes())
    return h.hexdigest()


def compute_key_from_bytes(
    collapsed_bytes: bytes,
    raw_bytes: bytes,
    r_script_bytes: bytes,
) -> str:
    """SHA-256 key from already-serialized R input CSV bytes and script bytes."""
    h = hashlib.sha256()
    _frame(h, "collapsed_pvalues.csv", collapsed_bytes)
    _frame(h, "raw_pvalues.csv", raw_bytes)
    _frame(h, "compute_combined.R", r_script_bytes)
    return h.hexdigest()


class PreformattedMaster:
    """Pre-formatted CSV fragments for one master `CollectedPvalues`.

    Formatting `f"{gene_id},{pval:.17e}"` across 6M+ floats takes ~3.5s per job
    under the Python GIL — doing it ~40 times across derived filter groups
    accounts for ~100s of wall time. Pre-formatting each `(gene_id, table)`
    fragment ONCE per master lets every derived group assemble byte-identical
    `collapsed_pvalues.csv` and `raw_pvalues.csv` via string joins in ~0.05s.
    """

    def __init__(self, master: CollectedPvalues) -> None:
        self.sorted_genes: list[int] = sorted(master.per_table.keys())
        # Per gene: ordered list of (table_name, raw_block) matching
        # master.per_table[gene_id] insertion order (== all_pvalues order),
        # plus sorted list of (table_name, collapsed_line) for collapsed_csv.
        self.raw_by_gene: dict[int, list[tuple[str, str]]] = {}
        self.collapsed_by_gene: dict[int, list[tuple[str, str]]] = {}
        for gene_id in self.sorted_genes:
            per_tbl = master.per_table[gene_id]
            prefix = f"{gene_id},"
            raw_list: list[tuple[str, str]] = []
            col_list: list[tuple[str, str]] = []
            for tbl_name, pvals in per_tbl.items():
                raw_list.append(
                    (tbl_name, "".join(f"{prefix}{p:.17e}\r\n" for p in pvals))
                )
            for tbl_name in sorted(per_tbl.keys()):
                col_list.append(
                    (tbl_name, f"{prefix}{precollapse(per_tbl[tbl_name]):.17e}\r\n")
                )
            self.raw_by_gene[gene_id] = raw_list
            self.collapsed_by_gene[gene_id] = col_list

    def csv_bytes(self, table_names: frozenset[str] | set[str]) -> tuple[bytes, bytes]:
        """Assemble `(collapsed_csv_bytes, raw_csv_bytes)` for `table_names`."""
        col_parts = ["gene_id,pvalue\r\n"]
        raw_parts = ["gene_id,pvalue\r\n"]
        col_append = col_parts.append
        raw_append = raw_parts.append
        col_by_gene = self.collapsed_by_gene
        raw_by_gene = self.raw_by_gene
        for gene_id in self.sorted_genes:
            for tbl_name, line in col_by_gene[gene_id]:
                if tbl_name in table_names:
                    col_append(line)
            for tbl_name, block in raw_by_gene[gene_id]:
                if tbl_name in table_names:
                    raw_append(block)
        return (
            "".join(col_parts).encode("utf-8"),
            "".join(raw_parts).encode("utf-8"),
        )


def prepare_r_payload(
    pvalues: CollectedPvalues,
    r_script: Path,
    r_script_bytes: bytes | None = None,
    preformatted: tuple[PreformattedMaster, frozenset[str]] | None = None,
) -> tuple[str, bytes, bytes]:
    """Serialize R input CSVs once and return `(cache_key, collapsed, raw)`."""
    if preformatted is not None:
        master_fmt, tables = preformatted
        collapsed, raw = master_fmt.csv_bytes(tables)
    else:
        collapsed = collapsed_csv_bytes(pvalues)
        raw = raw_csv_bytes(pvalues)
    script_bytes = (
        r_script_bytes if r_script_bytes is not None else r_script.read_bytes()
    )
    key = compute_key_from_bytes(collapsed, raw, script_bytes)
    return key, collapsed, raw


def compute_key_from_pvalues(
    pvalues: CollectedPvalues, r_script: Path
) -> str:
    """Same hash as `compute_key`, but built without writing CSVs to disk.

    Used on the cache-check path so a cache hit avoids `mkdtemp` + the disk
    round-trip. The byte sequence fed into SHA-256 is byte-identical to
    what `compute_key` would produce over freshly-written input CSVs.
    """
    key, _, _ = prepare_r_payload(pvalues, r_script)
    return key


def lookup(key: str) -> Path | None:
    """Return the cached results.csv path if present, else None."""
    candidate = cache_dir() / f"{key}.csv"
    return candidate if candidate.exists() else None


def store(key: str, results_csv: Path) -> None:
    """Atomically copy `results_csv` into the cache as `<key>.csv`.

    Uses a unique tmp filename per call (via `tempfile.mkstemp`) so that
    concurrent writers targeting the same key cannot clobber each other's
    in-flight tmp file. The `os.replace` at the end is atomic, so the worst
    case under a same-key race is "last writer wins" with byte-identical
    content rather than a corrupted destination.
    """
    dst_dir = cache_dir()
    dest = dst_dir / f"{key}.csv"
    fd, tmp_str = tempfile.mkstemp(prefix=f"{key}.", suffix=".csv.tmp", dir=dst_dir)
    os.close(fd)
    tmp = Path(tmp_str)
    try:
        shutil.copyfile(results_csv, tmp)
        # mkstemp creates with mode 0o600 (owner-only). On a shared checkout
        # that breaks cache reads for other users, and combined with the
        # cache dir's default POSIX ACL we'd actually see mode 620 land
        # (rw--w----). Set 0o664 explicitly so other group members can read.
        os.chmod(tmp, 0o664)
        os.replace(tmp, dest)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
