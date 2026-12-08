"""Top-level orchestration for the combined-p-values pipeline.

`MetaAnalysisRun.run()` wires the seven stages together:
  1. load source-table catalog
  2. load gene-flag reference data (`GeneFlagger`)
  3. enumerate `ComputeGroup` specs (`ComputeGroupBuilder`)
  4. master scan: collect p-values per direction once
  5. derive each group's `CollectedPvalues` by filtering, applying min_tables
  6. submit non-empty groups to a thread pool calling `call_r_combine`
  7. create per-group output tables + the `combined_pvalue_groups` index

`compute_combined_pvalues` is a thin wrapper kept for backwards compatibility
with `sq_load.py` and the test suite.
"""

import datetime
import json
import logging
import os
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import click
from tqdm import tqdm

from processing.build_info import read_build_uuid
from processing.file_perms import mkdir_group_writable
from processing.new_sqlite3 import NewSqlite3
from processing.ops.db_swap import (
    build_context,
    checkpoint_and_swap,
    cleanup_staging,
    staging_path,
)
from processing.sql_utils import quote_identifier, sanitize_identifier

from . import r_cache, r_runner
from .collection import collect_pvalues_all_regulations, filter_collected
from .data import (
    CollectedGroup,
    CollectedPvalues,
    ComputeGroup,
    GeneCombinedPvalues,
    Regulation,
    RJobInput,
    SourceTableQuad,
    SourceTableRow,
)
from .fingerprint import compute_fingerprint, fingerprint_digest
from .flags import GeneFlagger
from .groups import ComputeGroupBuilder
from .reuse import restamp_meta_db, reuse_decision
from .writer import write_combined_results

# Master scans are keyed by (direction, regulation) — 2 directions × 3
# regulations = 6 scans, each producing one CollectedPvalues that derived
# groups filter down from.
MasterKey = tuple[str, Regulation]


class MetaAnalysisRun:
    """One end-to-end run of the combined-p-values pipeline.

    Stages, each its own private method:
      1. `_load_source_tables` — query data_tables for tables with a
         pvalue_column.
      2. `_load_gene_flagger` — load HGNC / TF / NIMH reference data.
      3. `_build_compute_groups` — enumerate the global / assay / condition /
         organism / pairwise / 3-way ComputeGroup specs per direction.
      4. `_collect_master_pvalues` — two SQLite scans (one per direction)
         producing master CollectedPvalues that all groups derive from.
      5. `_derive_collected_groups` — filter the masters down to each group's
         table subset, dropping groups below their `min_tables` threshold.
      6. `_run_r_jobs` — submit non-empty groups to a thread pool, each
         calling `call_r_combine`.
      7. `_write_all_results` — create per-group output tables and the
         `combined_pvalue_groups` index.
    """

    def __init__(
        self,
        conn: sqlite3.Connection,
        *,
        hgnc_path: Path | None = None,
        no_index: bool = False,
        nimh_csv_path: Path | None = None,
        tf_list_path: Path | None = None,
        use_r_cache: bool = True,
        src_schema: str = "main",
        deg_assays: set[str] | None = None,
    ):
        self.conn = conn
        self.hgnc_path = hgnc_path
        self.no_index = no_index
        self.nimh_csv_path = nimh_csv_path
        self.tf_list_path = tf_list_path
        self.use_r_cache = use_r_cache
        # `src_schema` is the SQLite schema holding the dataset tables read from
        # ("main" in-process, or an ATTACH alias when writing to a separate meta
        # DB — issue #176). `deg_assays`, when set, restricts the meta-analysis
        # to source tables whose assay is one of these keys — keeping the
        # combined ranking interpretable across comparable (differential-
        # expression) assays only (issue #187). None means "combine every
        # p-value table", the legacy behavior the test suite exercises.
        self.src_schema = sanitize_identifier(src_schema)
        self.deg_assays = deg_assays
        # False once any R job returned no result (R unavailable / failed). The
        # caller must then not record an input fingerprint: the output is
        # missing its combined columns, and a matching fingerprint would
        # re-stamp that broken DB forever instead of recomputing it.
        self.r_complete = True
        self._t0 = time.monotonic()

    def _echo(self, msg: str) -> None:
        """Progress line prefixed with seconds since the run started, so the
        cost of each stage is visible in deploy logs."""
        click.echo(f"[{time.monotonic() - self._t0:7.1f}s] {msg}")

    # -- top-level pipeline --------------------------------------------------

    def run(self) -> bool:
        """Run the pipeline; returns `self.r_complete`."""
        self._t0 = time.monotonic()
        click.echo("")
        self._echo("Computing combined p-values...")

        # Re-evaluate R availability fresh each run (and only once across this
        # run's parallel R jobs — see r_runner.prepare_r). If R can't be set up,
        # the jobs short-circuit to None and the DB loads with empty combined
        # columns rather than every job re-attempting a failing install.
        r_runner.reset_r_prep()

        source_tables = self._load_source_tables()
        if not source_tables:
            click.echo("  No tables with pvalue_column configured, skipping.")
            return self.r_complete

        flagger = self._load_gene_flagger()
        self._echo(f"Found {len(source_tables)} tables with p-value columns")

        groups = self._build_compute_groups(source_tables)

        tables_4col: list[SourceTableQuad] = [
            (t[0], t[1], t[2], t[6]) for t in source_tables
        ]
        masters = self._collect_master_pvalues(tables_4col)

        collected = self._derive_collected_groups(groups, masters, tables_4col)

        self._echo(f"Derived {len(collected)} groups")

        r_results_by_idx = self._run_r_jobs(collected, masters=masters)
        self._echo("R jobs done")

        self._write_all_results(collected, r_results_by_idx, flagger)
        self._echo("Wrote combined p-value tables")
        return self.r_complete

    # -- stages --------------------------------------------------------------

    def _has_data_tables_column(self, column: str) -> bool:
        """Whether data_tables (in the source schema) has `column`. Lets the
        runner stay compatible with older DBs and the in-memory test fixtures
        that predate a column (e.g. include_in_meta_analysis)."""
        schema = quote_identifier(self.src_schema)
        info = self.conn.execute(
            f"PRAGMA {schema}.table_info(data_tables)"
        ).fetchall()
        return any(r[1] == column for r in info)

    def _has_table(self, name: str) -> bool:
        schema = quote_identifier(self.src_schema)
        row = self.conn.execute(
            f"SELECT 1 FROM {schema}.sqlite_master "
            f"WHERE type='table' AND name=?",
            (name,),
        ).fetchone()
        return row is not None

    def _load_source_tables(self) -> list[SourceTableRow]:
        schema = quote_identifier(self.src_schema)
        # Per-table opt-out (#187): exclude tables flagged
        # `meta_analysis: false`. Guarded so DBs/fixtures without the column
        # (treat every table as included) still load.
        exclude_clause = ""
        if self._has_data_tables_column("include_in_meta_analysis"):
            exclude_clause = " AND COALESCE(include_in_meta_analysis, 1) = 1"
        # Prod-labelled inputs only (#225), whichever main DB we are reading.
        #
        # The meta DB records contributing table names in
        # combined_pvalue_groups.source_table_names, and its combined
        # statistics are derived from those tables' p-values. Run against dev's
        # superset it would leak int-only names and int-derived numbers into
        # every copy of itself. Restricting to prod-labelled inputs makes the
        # output destination-independent by construction, which is what lets us
        # compute it once on dev and copy the file verbatim to prod and int
        # rather than re-running the R jobs per site (r_cache keys on the
        # p-value bytes, so a per-site rebuild would miss every entry).
        #
        # Guarded on the table existing so DBs predating #225 and the
        # hand-built test fixtures still load every p-value table.
        if self._has_table("dataset_destinations"):
            exclude_clause += (
                f" AND table_name IN (SELECT table_name FROM "
                f"{schema}.dataset_destinations "
                f"WHERE destination = 'prod')"
            )
        rows = self.conn.execute(
            "SELECT table_name, pvalue_column, link_tables, assay, condition, "
            f"organism_key, effect_column FROM {schema}.data_tables "
            f"WHERE pvalue_column IS NOT NULL{exclude_clause} "
            f"ORDER BY table_name"
        ).fetchall()
        if self.deg_assays is None:
            return rows
        # Keep only tables whose (comma-separated) assay set intersects the
        # configured meta-analysis assays. Done in Python so the multi-valued
        # assay column doesn't need to be unpacked in SQL.
        kept = [
            r for r in rows
            if self.deg_assays
            & {k.strip() for k in (r[3] or "").split(",") if k.strip()}
        ]
        dropped = len(rows) - len(kept)
        click.echo(
            f"  Restricting meta-analysis to assays "
            f"{sorted(self.deg_assays)}: kept {len(kept)} of {len(rows)} "
            f"p-value table(s) ({dropped} excluded)."
        )
        return kept

    def _load_gene_flagger(self) -> GeneFlagger:
        return GeneFlagger.from_db(
            self.conn,
            hgnc_path=self.hgnc_path,
            nimh_csv_path=self.nimh_csv_path,
            tf_list_path=self.tf_list_path,
            src_schema=self.src_schema,
        )

    def _build_compute_groups(
        self, source_tables: list[SourceTableRow]
    ) -> list[ComputeGroup]:
        return ComputeGroupBuilder(source_tables).build()

    def _collect_master_pvalues(
        self, tables_4col: list[SourceTableQuad]
    ) -> dict[MasterKey, CollectedPvalues]:
        """Collect master p-value sets for every (direction × regulation).

        Scans each table once per direction (2 scans total: target, perturbed),
        partitioning rows into any/up/down in a single pass. Each filtered group
        downstream is derived from its matching master via `filter_collected`.
        """
        click.echo("")
        self._echo(
            "Collecting p-values (2 master scans by direction, splitting any/up/down)..."
        )
        masters: dict[MasterKey, CollectedPvalues] = {}
        regulations: tuple[Regulation, ...] = ("any", "up", "down")
        for direction in ("target", "perturbed"):
            by_reg = collect_pvalues_all_regulations(
                self.conn,
                tables_4col,
                direction=direction,
                src_schema=self.src_schema,
            )
            for regulation in regulations:
                masters[(direction, regulation)] = by_reg[regulation]
                rlbl = "" if regulation == "any" else f", reg={regulation}"
                self._echo(
                    f"Master scan done: direction={direction}{rlbl} "
                    f"({len(by_reg[regulation].all_pvalues)} genes)"
                )
        return masters

    def _derive_collected_groups(
        self,
        groups: list[ComputeGroup],
        masters: dict[MasterKey, CollectedPvalues],
        tables_4col: list[SourceTableQuad],
    ) -> list[CollectedGroup]:
        # Precompute which tables actually contributed rows to each master so we
        # can check `min_tables` and deduplicate `filter_collected()` calls
        # BEFORE scanning millions of gene entries.
        master_tables: dict[MasterKey, set[str]] = {}
        for mkey, master in masters.items():
            present: set[str] = set()
            for gene_tbls in master.per_table.values():
                present.update(gene_tbls.keys())
            master_tables[mkey] = present

        # Memoize filtered CollectedPvalues by (direction, regulation, contributing)
        # so duplicate filter combinations share one object without re-copying.
        filtered_cache: dict[
            tuple[str, Regulation, frozenset[str]], CollectedPvalues
        ] = {}

        out: list[CollectedGroup] = []
        for group in groups:
            mkey: MasterKey = (group.direction, group.regulation)
            master = masters[mkey]
            requested = {t[0] for t in group.tables}
            contributing = requested & master_tables[mkey]

            if len(contributing) < group.min_tables:
                click.echo(
                    f"  {group.label}Skipping — only {len(contributing)} source "
                    f"table(s) contribute in direction={group.direction}"
                    f", regulation={group.regulation}"
                )
                final_pvalues: CollectedPvalues = CollectedPvalues()
            else:
                if contributing == master_tables[mkey]:
                    final_pvalues = master
                else:
                    ckey = (group.direction, group.regulation, frozenset(contributing))
                    cached = filtered_cache.get(ckey)
                    if cached is None:
                        cached = filter_collected(master, contributing, copy=False)
                        filtered_cache[ckey] = cached
                    final_pvalues = cached
                    click.echo(
                        f"  {group.label}Derived from "
                        f"direction={group.direction}, "
                        f"regulation={group.regulation} master "
                        f"({len(contributing)} tables)"
                    )

            out.append(CollectedGroup(
                pvalues=final_pvalues,
                out_table=group.out_table,
                label=group.label,
                direction=group.direction,
                regulation=group.regulation,
                assay_filter=group.assay_filter,
                condition_filter=group.condition_filter,
                organism_filter=group.organism_filter,
                use_gene_flags=group.use_gene_flags,
                num_contributing_tables=len(contributing),
                source_table_names=sorted(contributing),
            ))
        return out

    def _run_r_jobs(
        self,
        collected: list[CollectedGroup],
        masters: dict[MasterKey, CollectedPvalues] | None = None,
    ) -> dict[int, dict[int, GeneCombinedPvalues]]:
        # Two groups produce byte-identical R inputs (and the same cache key)
        # iff they share `(direction, regulation)` and the same set of source
        # tables that actually contribute rows after filtering. Bucket by that
        # key so each unique input runs Rscript exactly once; fan the result
        # back out to every member. Without this, two threads could both miss
        # the cache for the same key and race on `<key>.csv.tmp`.
        def _bucket_key(cg: CollectedGroup) -> tuple[str, str, frozenset[str]]:
            contributing = frozenset(
                tbl
                for gene_tbls in cg.pvalues.per_table.values()
                for tbl in gene_tbls
            )
            return (cg.direction, cg.regulation, contributing)

        bucket_owner: dict[tuple[str, str, frozenset[str]], int] = {}
        bucket_members: dict[tuple[str, str, frozenset[str]], list[int]] = {}
        for i, cg in enumerate(collected):
            if cg.pvalues.is_empty():
                continue
            key = _bucket_key(cg)
            bucket_members.setdefault(key, []).append(i)
            bucket_owner.setdefault(key, i)

        r_jobs: list[RJobInput] = [
            RJobInput(
                idx=owner_idx,
                pvalues=collected[owner_idx].pvalues,
                label=collected[owner_idx].label,
            )
            for owner_idx in bucket_owner.values()
        ]
        # Cap workers so high-core hosts don't spawn 100+ concurrent Python
        # threads contending on the GIL during CSV serialization + 100+ cold
        # Rscript startups. When `r_runner.call_r_combine` isn't monkey-patched
        # (production runs), pre-format each master ONCE and partition jobs into
        # balanced batches so each worker invokes Rscript once across its batch.
        max_workers = min(len(r_jobs), os.cpu_count() or 4, 48) if r_jobs else 1
        use_batch = (
            r_runner.call_r_combine is r_runner._DEFAULT_CALL_R_COMBINE
            and len(r_jobs) > max_workers
        )
        total_groups = sum(1 for cg in collected if not cg.pvalues.is_empty())
        dedup_note = (
            f" ({total_groups - len(r_jobs)} duplicate(s) deduplicated)"
            if total_groups > len(r_jobs) else ""
        )
        batch_note = f" in {max_workers} R batch(es)" if use_batch else ""
        click.echo("")
        self._echo(
            f"Launching {len(r_jobs)} R meta-analysis job(s) "
            f"with {max_workers} parallel workers{batch_note}{dedup_note}..."
        )

        r_results_by_idx: dict[int, dict[int, GeneCombinedPvalues]] = {}

        if use_batch:
            preformatted_by_idx: dict[
                int, tuple[r_cache.PreformattedMaster, frozenset[str]]
            ] = {}
            if masters is not None:
                needed_masters: set[MasterKey] = {
                    (collected[j.idx].direction, collected[j.idx].regulation)
                    for j in r_jobs
                }
                fmt_masters = {
                    mkey: r_cache.PreformattedMaster(masters[mkey])
                    for mkey in needed_masters
                    if mkey in masters
                }
                for j in r_jobs:
                    cg = collected[j.idx]
                    mkey: MasterKey = (cg.direction, cg.regulation)
                    if mkey in fmt_masters:
                        preformatted_by_idx[j.idx] = (
                            fmt_masters[mkey],
                            frozenset(cg.source_table_names),
                        )

            # Sort heaviest jobs first and deal round-robin across workers so
            # every R batch has a balanced total gene count (no straggler tail).
            sorted_jobs = sorted(
                r_jobs, key=lambda j: len(j.pvalues.all_pvalues), reverse=True
            )
            batches: list[list[RJobInput]] = [[] for _ in range(max_workers)]
            for pos, job in enumerate(sorted_jobs):
                batches[pos % max_workers].append(job)

            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_to_batch: dict[Any, list[RJobInput]] = {}
                for batch in batches:
                    for job in batch:
                        key = _bucket_key(collected[job.idx])
                        members = bucket_members[key]
                        extra = (
                            f" (+{len(members) - 1} duplicate group(s))"
                            if len(members) > 1 else ""
                        )
                        click.echo(f"  {job.label}Submitting R job{extra}...")
                    future = executor.submit(
                        r_runner.call_r_combine_batch,
                        [(j.idx, j.pvalues) for j in batch],
                        self.use_r_cache,
                        preformatted_by_idx,
                    )
                    future_to_batch[future] = batch

                with tqdm(
                    total=len(r_jobs),
                    desc="  R jobs",
                    unit="job",
                    dynamic_ncols=True,
                ) as pbar:
                    for future in as_completed(future_to_batch):
                        batch = future_to_batch[future]
                        try:
                            batch_results = future.result()
                        except Exception as e:  # pylint: disable=broad-exception-caught
                            tqdm.write(click.style(
                                f"  R batch failed ({len(batch)} jobs): {e}",
                                fg="red",
                            ))
                            self.r_complete = False
                            batch_results = {}
                        for job in batch:
                            key = _bucket_key(collected[job.idx])
                            members = bucket_members[key]
                            result = batch_results.get(job.idx)
                            if result is None:
                                self.r_complete = False
                            fanout = result if result is not None else {}
                            for m in members:
                                r_results_by_idx[m] = fanout
                            pbar.update(1)
        else:
            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_to_idx: dict[Any, tuple[int, str]] = {}
                for job in r_jobs:
                    key = _bucket_key(collected[job.idx])
                    members = bucket_members[key]
                    extra = (
                        f" (+{len(members) - 1} duplicate group(s))"
                        if len(members) > 1 else ""
                    )
                    click.echo(f"  {job.label}Submitting R job{extra}...")
                    future = executor.submit(
                        r_runner.call_r_combine, job.pvalues, self.use_r_cache,
                    )
                    future_to_idx[future] = (job.idx, job.label)

                with tqdm(
                    total=len(future_to_idx),
                    desc="  R jobs",
                    unit="job",
                    dynamic_ncols=True,
                ) as pbar:
                    for future in as_completed(future_to_idx):
                        owner_idx, label = future_to_idx[future]
                        key = _bucket_key(collected[owner_idx])
                        members = bucket_members[key]
                        try:
                            result = future.result()
                            if result is None:
                                self.r_complete = False
                            fanout = result if result is not None else {}
                        except Exception as e:  # pylint: disable=broad-exception-caught
                            tqdm.write(click.style(
                                f"  {label}R job failed: {e}", fg="red",
                            ))
                            self.r_complete = False
                            fanout = {}
                        for m in members:
                            r_results_by_idx[m] = fanout
                        pbar.update(1)

        return r_results_by_idx

    def _write_all_results(
        self,
        collected: list[CollectedGroup],
        r_results_by_idx: dict[int, dict[int, GeneCombinedPvalues]],
        flagger: GeneFlagger,
    ) -> None:
        click.echo("")
        self._echo("Writing results to database...")
        self._ensure_groups_metadata_table()

        for i, cg in enumerate(collected):
            if cg.pvalues.is_empty():
                # Group was skipped (< min_tables source tables). We still
                # record the real contributing count so the frontend can
                # distinguish "0 tables match" from "1 table matches".
                self._record_group_metadata(
                    cg, table_name=None,
                    num_source_tables=cg.num_contributing_tables,
                )
                continue

            r_results = r_results_by_idx.get(i, {})
            flags_fn = flagger.flags_for if cg.use_gene_flags else None

            write_combined_results(
                self.conn, cg.out_table, cg.pvalues, r_results,
                self.no_index, flags_fn, cg.label,
            )

            self._record_group_metadata(
                cg, table_name=cg.out_table,
                num_source_tables=cg.num_contributing_tables,
            )

    # -- low-level helpers ---------------------------------------------------

    def _ensure_groups_metadata_table(self) -> None:
        self.conn.execute(
            """CREATE TABLE IF NOT EXISTS combined_pvalue_groups (
            assay_filter TEXT,
            condition_filter TEXT,
            organism_filter TEXT,
            direction TEXT,
            regulation TEXT NOT NULL DEFAULT 'any',
            table_name TEXT,
            num_source_tables INTEGER,
            source_table_names TEXT,
            PRIMARY KEY (
                assay_filter, condition_filter, organism_filter,
                direction, regulation
            )
            )"""
        )

    def _record_group_metadata(
        self,
        cg: CollectedGroup,
        *,
        table_name: str | None,
        num_source_tables: int,
    ) -> None:
        self.conn.execute(
            "INSERT INTO combined_pvalue_groups "
            "(assay_filter, condition_filter, organism_filter, direction, "
            "regulation, table_name, num_source_tables, source_table_names) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                cg.assay_filter,
                cg.condition_filter,
                cg.organism_filter,
                cg.direction,
                cg.regulation,
                table_name,
                num_source_tables,
                ",".join(cg.source_table_names) or None,
            ),
        )
        self.conn.commit()


def compute_combined_pvalues(
    conn: sqlite3.Connection,
    hgnc_path: Path | None = None,
    no_index: bool = False,
    nimh_csv_path: Path | None = None,
    tf_list_path: Path | None = None,
    use_r_cache: bool = True,
    src_schema: str = "main",
    deg_assays: set[str] | None = None,
) -> bool:
    """Compute and store combined p-values per gene across the meta-analysis
    datasets, then separately per assay / condition / organism (and their
    combinations). Returns False if any R job produced no result.

    `src_schema` selects where the dataset tables are read from ("main", or an
    ATTACH alias when writing to a separate meta DB). `deg_assays`, when set,
    restricts the combination to those assay keys (see `MetaAnalysisRun`)."""
    return MetaAnalysisRun(
        conn,
        hgnc_path=hgnc_path,
        no_index=no_index,
        nimh_csv_path=nimh_csv_path,
        tf_list_path=tf_list_path,
        use_r_cache=use_r_cache,
        src_schema=src_schema,
        deg_assays=deg_assays,
    ).run()


def load_meta_source_tables(
    conn: sqlite3.Connection,
    *,
    src_schema: str = "main",
    deg_assays: set[str] | None = None,
) -> list[SourceTableRow]:
    """The exact source-table catalog a `MetaAnalysisRun` with these settings
    would combine. Used by the input fingerprint so it and the build can never
    disagree on which tables count."""
    return MetaAnalysisRun(
        conn, src_schema=src_schema, deg_assays=deg_assays
    )._load_source_tables()


# Schema version of the meta DB layout. Bump if the combined_pvalue_groups /
# per-group table shape changes in a way the web app must notice.
#
# 2 (#225): the source-DB fingerprint is a build UUID read from the main DB's
# `build_info` table rather than the main DB file's (mtime, size).
META_SCHEMA_VERSION = "2"


def _write_meta_analysis_info(
    conn: sqlite3.Connection,
    deg_assays: set[str] | None,
    fingerprint: dict[str, Any] | None = None,
) -> None:
    """Record provenance + a fingerprint of the source dataset DB into the meta
    DB, so the web app can detect when the meta-analysis has drifted from the
    underlying datasets and show a stale-meta banner (issue #176).

    The fingerprint is the source DB's `build_info.build_uuid` (#225). It used
    to be the source file's (mtime, size), which was wrong the moment we
    started *copying* built DBs between instances: `cp` gives the target's main
    DB a fresh mtime, so a correctly-promoted meta DB read as permanently
    stale. The UUID is a property of the build, not the file, so it survives
    both the promotion copy and `subset-db`.

    Advisory only — the banner never blocks rendering, and a source DB with no
    build_info (predating #225) records no fingerprint rather than failing.

    `fingerprint` (combined_pvalues/fingerprint.py) describes the meta DB's
    *inputs*; a later `meta-analysis` whose inputs match re-stamps this file
    instead of recomputing it. Pass None when the run is incomplete (an R job
    failed) so the next run recomputes rather than reuses."""
    built_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    info: dict[str, str] = {
        "schema_version": META_SCHEMA_VERSION,
        "built_at": built_at,
        "meta_assays": ",".join(sorted(deg_assays)) if deg_assays else "",
    }
    source_uuid = read_build_uuid(conn, "src")
    if source_uuid is not None:
        info["source_build_uuid"] = source_uuid
    if fingerprint is not None:
        info["input_fingerprint"] = fingerprint_digest(fingerprint)
        info["input_fingerprint_detail"] = json.dumps(fingerprint, sort_keys=True)
    conn.execute(
        "CREATE TABLE meta_analysis_info (key TEXT PRIMARY KEY, value TEXT)"
    )
    conn.executemany(
        "INSERT INTO meta_analysis_info (key, value) VALUES (?, ?)",
        list(info.items()),
    )
    conn.commit()


def run_meta_analysis(
    main_db: Path,
    meta_db: Path,
    *,
    hgnc_path: Path | None = None,
    no_index: bool = False,
    nimh_csv_path: Path | None = None,
    tf_list_path: Path | None = None,
    use_r_cache: bool = True,
    deg_assays: set[str] | None = None,
    force: bool = False,
) -> None:
    """Compute the combined-p-value meta-analysis into a standalone meta DB.

    Reads the already-built dataset DB at `main_db` (ATTACHed read-only as
    `src`), computes the combined p-values restricted to `deg_assays`, and
    atomically swaps the result onto `meta_db`. Never touches `main_db`.

    Unless `force`, first compares the inputs' fingerprint with the one the
    existing meta DB records: if they match, the existing file is what a
    rebuild would produce, so it is only re-stamped with the dataset DB's new
    build UUID (seconds instead of a full rebuild).

    The dataset DB must already exist — this is the second of the two
    independent command chains in issue #176 (`load-db` then `meta-analysis`)."""
    logger = logging.getLogger(__name__)
    if not main_db.exists():
        raise ValueError(
            f"Dataset DB not found at {main_db}; run `sspsygene load-db` first."
        )
    t0 = time.monotonic()

    def echo(msg: str, **style: Any) -> None:
        click.echo(click.style(f"[{time.monotonic() - t0:7.1f}s] {msg}", **style))

    def fingerprint_of(conn: sqlite3.Connection) -> dict[str, Any] | None:
        source_tables = load_meta_source_tables(
            conn, src_schema="src", deg_assays=deg_assays
        )
        return compute_fingerprint(
            conn,
            source_tables,
            src_schema="src",
            deg_assays=deg_assays,
            hgnc_path=hgnc_path,
            nimh_csv_path=nimh_csv_path,
            tf_list_path=tf_list_path,
            no_index=no_index,
        )

    # Fingerprint + build UUID read through one ATTACH, so they describe the
    # same dataset DB file even if load-db swaps a new one in meanwhile.
    probe = sqlite3.connect(":memory:", uri=True)
    try:
        probe.execute(
            "ATTACH DATABASE ? AS src",
            (f"{main_db.resolve().as_uri()}?mode=ro",),
        )
        fingerprint = fingerprint_of(probe)
        fingerprint_uuid = read_build_uuid(probe, "src")
    finally:
        probe.close()
    echo("Computed meta-analysis input fingerprint")

    if force:
        echo("--force: rebuilding the meta DB regardless of its inputs")
    else:
        reusable, reason = reuse_decision(meta_db, fingerprint, META_SCHEMA_VERSION)
        if reusable:
            with build_context(meta_db):
                changed = restamp_meta_db(
                    meta_db,
                    fingerprint_uuid,
                    staging_path=staging_path,
                    checkpoint_and_swap=checkpoint_and_swap,
                )
            echo(
                "Meta-analysis inputs unchanged — "
                + (
                    f"re-stamped {meta_db} for dataset build {fingerprint_uuid}"
                    if changed
                    else f"{meta_db} is already current"
                )
                + " (no recomputation; use --force to rebuild)",
                fg="green",
                bold=True,
            )
            return
        echo(f"Rebuilding the meta DB: {reason}")

    mkdir_group_writable(meta_db.parent)
    with build_context(meta_db):
        staging = staging_path(meta_db)
        try:
            with NewSqlite3(staging, logger) as new_sqlite3:
                conn = new_sqlite3.conn
                # ATTACH the dataset DB read-only so the meta build can read its tables
                # without ever locking or mutating the file the web app serves. URI
                # attach is honored because NewSqlite3 opens the connection with uri=True.
                conn.execute(
                    "ATTACH DATABASE ? AS src",
                    (f"{main_db.resolve().as_uri()}?mode=ro",),
                )
                if read_build_uuid(conn, "src") != fingerprint_uuid:
                    # The dataset DB was swapped since the probe: fingerprint the file
                    # this build actually reads.
                    fingerprint = fingerprint_of(conn)
                complete = compute_combined_pvalues(
                    conn,
                    hgnc_path=hgnc_path,
                    no_index=no_index,
                    nimh_csv_path=nimh_csv_path,
                    tf_list_path=tf_list_path,
                    use_r_cache=use_r_cache,
                    src_schema="src",
                    deg_assays=deg_assays,
                )
                if not complete:
                    echo(
                        "Some R jobs produced no result — not recording an input "
                        "fingerprint, so the next run recomputes instead of reusing "
                        "this meta DB.",
                        fg="yellow",
                        bold=True,
                    )
                # Must run while `src` is still ATTACHed — it reads the source's
                # build_info.build_uuid through it.
                _write_meta_analysis_info(
                    conn, deg_assays, fingerprint if complete else None
                )
                # Detach before the context manager's PRAGMA optimize / commit so those
                # never reach across into the read-only source DB.
                conn.execute("DETACH DATABASE src")
                echo("Optimizing meta DB")

            checkpoint_and_swap(staging, meta_db)
        except BaseException:
            cleanup_staging(staging)
            raise
    echo(f"Wrote meta-analysis to {meta_db}", fg="green", bold=True)
