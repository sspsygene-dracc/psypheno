"""Collated by-readout view of the overview matrix.

The expanded matrix groups its columns by study: each source table fans out
into its own block of target-gene columns. This view collapses those blocks:
one column per **readout gene** (joined on `central_gene` id, so a mouse and a
human readout of the same gene meet in one column), and each cell answers

    across the studies that measured this (perturbed gene, readout) pair,
    how many found a significant effect?

as k/n, plus how many of the k went up vs. down.

Counting rules (deliberately simple defaults; revisit on concrete feedback):

- **The unit is the study** — one experiment, not one paper: the table's
  ``evidence_source`` if it declares one, else its dataset directory. Two tables
  from one paper count once, and so does one experiment published twice.
- **A study is significant for a pair if any of its tests is**: ``min(FDR) <
  0.05`` over the cell types / conditions / methods it tested the pair in. A
  cell-type-specific hit is a real finding and must count; the price is that a
  study testing many contexts gets more chances. ``n_tests`` (how often the study
  tested the pair) is kept and shown in the click-through so readers can weigh
  that.
- **Direction** is the sign of the effect on the study's most significant row
  for the pair, counted only for significant studies.
- **Significant-only sources** (`significant_only` in config) contribute their
  inferred tested-not-significant pairs to n, with ``n_tests`` = the number of
  contexts where the pair was measured (see `infer_measured_readouts`).

Only RNA readouts are collated for now (`COLLATE_GROUPS`): Perturb-seq,
perturb-FISH and the expression tables all measure a readout gene's RNA.
Phenotype columns have no shared vocabulary across studies yet, and protein
interactions come from a single study, so collating them adds nothing.
"""

from __future__ import annotations

import json
import sqlite3
from collections import defaultdict
from dataclasses import dataclass

import click

from processing.sql_utils import (
    finite_numeric_sql,
    quote_identifier,
)
from processing.types.link_spec import target_link_for as target_link_for

# Modality key → collate group. Modalities not listed aren't collated.
COLLATE_GROUPS = {
    "expression": "rna",
    "perturb_seq": "rna",
    "perturb_fish": "rna",
}
COLLATE_GROUP_LABELS = {"rna": "RNA response across studies"}

# Readout columns materialized per collate group (the UI offers up to this).
COLLATED_TOP_M = 500

SIG_ALPHA = 0.05

COLLATED_TABLES = (
    "overview_matrix_collated_groups",
    "overview_matrix_collated_columns",
    "overview_matrix_collated_cells",
    "overview_matrix_collated_contrib",
)


@dataclass(frozen=True)
class CollateSource:
    """One gene-target source table feeding the collated view."""

    collate_group: str
    table_name: str
    study: str
    study_label: str
    base_table: str
    group_column: str
    perturbed_link: str
    target_link: str
    p_col: str
    fdr_col: str
    effect_col: str | None
    context_columns: list[str] | None  # None = not significant-only
    library_gene_ids: frozenset[int] = frozenset()


def create_collated_schema(conn: sqlite3.Connection) -> None:
    conn.execute(
        """CREATE TABLE overview_matrix_collated_groups (
        collate_group TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        studies TEXT NOT NULL,
        n_columns_total INTEGER NOT NULL)"""
    )
    conn.execute(
        """CREATE TABLE overview_matrix_collated_columns (
        collate_group TEXT NOT NULL,
        target_gene_id INTEGER NOT NULL,
        label TEXT NOT NULL,
        n_convergent INTEGER NOT NULL,
        sum_k INTEGER NOT NULL,
        sum_n INTEGER NOT NULL,
        n_studies INTEGER NOT NULL,
        sort_rank INTEGER NOT NULL,
        PRIMARY KEY (collate_group, target_gene_id)) WITHOUT ROWID"""
    )
    # Column-major like the expanded cells: the read path fetches every gene's
    # cell for a set of columns.
    conn.execute(
        """CREATE TABLE overview_matrix_collated_cells (
        collate_group TEXT NOT NULL,
        target_gene_id INTEGER NOT NULL,
        central_gene_id INTEGER NOT NULL,
        k INTEGER NOT NULL,
        n INTEGER NOT NULL,
        n_up INTEGER NOT NULL,
        n_down INTEGER NOT NULL,
        n_inferred INTEGER NOT NULL,
        PRIMARY KEY (collate_group, target_gene_id, central_gene_id)) WITHOUT ROWID"""
    )
    # One row per study behind a cell, for the click-through. `inferred_basis`
    # is set when the study never reported the pair (significant-only source).
    conn.execute(
        """CREATE TABLE overview_matrix_collated_contrib (
        collate_group TEXT NOT NULL,
        target_gene_id INTEGER NOT NULL,
        central_gene_id INTEGER NOT NULL,
        study TEXT NOT NULL,
        study_label TEXT NOT NULL,
        source_tables TEXT NOT NULL,
        n_tests INTEGER NOT NULL,
        min_fdr REAL,
        best_p REAL,
        effect REAL,
        significant INTEGER NOT NULL,
        inferred_basis TEXT,
        PRIMARY KEY (collate_group, target_gene_id, central_gene_id, study))
        WITHOUT ROWID"""
    )


@dataclass
class _SignificantOnlyIndex:
    """Compact per-source context index for significant-only tables.

    Avoids materializing the full O(genes × targets) inferred Cartesian product
    (millions of rows for screens like shi_2026_deseq2) before `LIMIT 500` picks
    the winning readout columns.
    """

    source: CollateSource
    reported_pairs: set[tuple[int, int]]
    gene_contexts: dict[int, set[str]]
    target_contexts: dict[int, set[str]]
    context_genes: dict[str, set[int]]
    library_only: set[int]
    _measured_genes_cache: dict[int, set[int]]

    def measured_genes_for_target(self, target: int) -> set[int]:
        """Exact set of perturbed genes inferred or reported to measure `target`."""
        cached = self._measured_genes_cache.get(target)
        if cached is not None:
            return cached
        ctxs = self.target_contexts.get(target)
        if not ctxs:
            res: set[int] = set()
        else:
            res = set()
            for ctx in ctxs:
                res.update(self.context_genes[ctx])
        self._measured_genes_cache[target] = res
        return res


def _create_temp_tables(conn: sqlite3.Connection) -> None:
    for name in (
        "collate_tests",
        "collate_pairs",
        "collate_group_gene",
        "collate_target",
    ):
        conn.execute(f"DROP TABLE IF EXISTS temp.{name}")
    # Untyped `grp`: compared against the source column with its own type.
    conn.execute("CREATE TEMP TABLE collate_group_gene (grp, gene INTEGER NOT NULL)")
    conn.execute("CREATE TEMP TABLE collate_target (id INTEGER NOT NULL, target INTEGER NOT NULL)")
    # Holds ONE source table at a time (cleared after each source) so no
    # multi-million-row index is ever maintained across sources.
    conn.execute(
        """CREATE TEMP TABLE collate_tests (
        gene INTEGER NOT NULL, target INTEGER NOT NULL,
        ctx TEXT NOT NULL, p REAL, fdr REAL, effect REAL)"""
    )
    conn.execute(
        """CREATE TEMP TABLE collate_pairs (
        collate_group TEXT NOT NULL, study TEXT NOT NULL, study_label TEXT NOT NULL,
        source_table TEXT NOT NULL, gene INTEGER NOT NULL, target INTEGER NOT NULL,
        n_rows INTEGER NOT NULL, n_ctx INTEGER NOT NULL,
        min_fdr REAL, best_p REAL, effect REAL, inferred_basis TEXT)"""
    )


def _load_source_tests(
    conn: sqlite3.Connection,
    source: CollateSource,
    group_genes: dict[object, list[int]],
    context_expr: str,
    src_schema: str,
) -> None:
    """Reported rows of one table → temp.collate_tests (panel genes only)."""
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(source.base_table)
    safe_target_link = quote_identifier(source.target_link)
    safe_group_col = quote_identifier(source.group_column)
    safe_p = quote_identifier(source.p_col)
    safe_fdr = quote_identifier(source.fdr_col)

    conn.execute("DELETE FROM temp.collate_tests")
    conn.execute("DELETE FROM temp.collate_group_gene")
    conn.executemany(
        "INSERT INTO temp.collate_group_gene (grp, gene) VALUES (?, ?)",
        [(grp, gene) for grp, genes in group_genes.items() for gene in genes],
    )
    conn.execute("DROP INDEX IF EXISTS temp.collate_target_id_idx")
    conn.execute("DELETE FROM temp.collate_target")
    conn.execute(
        f"INSERT INTO temp.collate_target (id, target) "
        f"SELECT id, central_gene_id FROM {safe_schema}.{safe_target_link}"
    )
    conn.execute("CREATE INDEX temp.collate_target_id_idx ON collate_target (id)")
    conn.execute("DROP INDEX IF EXISTS temp.collate_group_gene_idx")
    conn.execute("CREATE INDEX temp.collate_group_gene_idx ON collate_group_gene (grp)")
    p_expr = finite_numeric_sql(f"t.{safe_p}")
    fdr_expr = finite_numeric_sql(f"t.{safe_fdr}")
    effect_expr = (
        finite_numeric_sql(f"t.{quote_identifier(source.effect_col)}")
        if source.effect_col
        else "NULL"
    )
    conn.execute(
        f"""INSERT INTO temp.collate_tests
                (gene, target, ctx, p, fdr, effect)
            SELECT gg.gene, ct.target, {context_expr}, {p_expr},
                   {fdr_expr}, {effect_expr}
              FROM {safe_schema}.{safe_base} t
              JOIN temp.collate_group_gene gg ON gg.grp = t.{safe_group_col}
              JOIN temp.collate_target ct ON ct.id = t.id""",
    )


def _write_source_pairs(
    conn: sqlite3.Connection, source: CollateSource
) -> _SignificantOnlyIndex | None:
    """Collapse one table's reported tests to per-(gene, target) pairs.

    For significant-only sources, updates `n_ctx` on reported pairs immediately
    and returns a compact `_SignificantOnlyIndex` so unreported inferred rows
    are only materialized later for the winning top-M targets.
    """
    if source.context_columns is None:
        conn.execute(
            """INSERT INTO temp.collate_pairs
                   (collate_group, study, study_label, source_table, gene, target,
                    n_rows, n_ctx, min_fdr, best_p, effect, inferred_basis)
               SELECT ?, ?, ?, ?, a.gene, a.target, a.n_rows, a.n_ctx, a.min_fdr,
                      b.best_p, b.effect, NULL
                 FROM (SELECT gene, target, COUNT(*) AS n_rows,
                              COUNT(DISTINCT ctx) AS n_ctx, MIN(fdr) AS min_fdr
                         FROM temp.collate_tests
                        GROUP BY gene, target) a
                 -- SQLite: with a single MIN() aggregate, the bare `effect` comes
                 -- from the row holding that minimum, i.e. the best row.
                 JOIN (SELECT gene, target, MIN(COALESCE(p, fdr)) AS best_p, effect
                         FROM temp.collate_tests
                        GROUP BY gene, target) b
                   ON b.gene = a.gene AND b.target = a.target""",
            (
                source.collate_group,
                source.study,
                source.study_label,
                source.table_name,
            ),
        )
        return None

    # Significant-only: build compact context maps directly from the reported
    # (gene, ctx, target) triples, adjust n_ctx on reported pairs in Python,
    # and defer unreported pair expansion until after top-M target ranking.
    test_rows: list[tuple[int, str, int]] = conn.execute(
        "SELECT DISTINCT gene, ctx, target FROM temp.collate_tests"
    ).fetchall()
    gene_contexts: dict[int, set[str]] = defaultdict(set)
    target_contexts: dict[int, set[str]] = defaultdict(set)
    all_contexts: set[str] = set()
    reported_pairs: set[tuple[int, int]] = set()
    for gene, ctx, target in test_rows:
        reported_pairs.add((gene, target))
        gene_contexts[gene].add(ctx)
        target_contexts[target].add(ctx)
        all_contexts.add(ctx)

    library_only = set(source.library_gene_ids) - set(gene_contexts)
    for gene in library_only:
        gene_contexts[gene] = set(all_contexts)

    context_genes: dict[str, set[int]] = defaultdict(set)
    for gene, ctxs in gene_contexts.items():
        for ctx in ctxs:
            context_genes[ctx].add(gene)

    reported_agg = conn.execute(
        """SELECT a.gene, a.target, a.n_rows, a.n_ctx, a.min_fdr,
                  b.best_p, b.effect
             FROM (SELECT gene, target, COUNT(*) AS n_rows,
                          COUNT(DISTINCT ctx) AS n_ctx, MIN(fdr) AS min_fdr
                     FROM temp.collate_tests
                    GROUP BY gene, target) a
             JOIN (SELECT gene, target, MIN(COALESCE(p, fdr)) AS best_p, effect
                     FROM temp.collate_tests
                    GROUP BY gene, target) b
               ON b.gene = a.gene AND b.target = a.target"""
    ).fetchall()

    rows_to_insert = []
    for gene, target, n_rows, n_ctx, min_fdr, best_p, effect in reported_agg:
        inferred_n_ctx = len(gene_contexts[gene] & target_contexts[target])
        rows_to_insert.append(
            (
                source.collate_group,
                source.study,
                source.study_label,
                source.table_name,
                gene,
                target,
                n_rows,
                max(n_ctx, inferred_n_ctx),
                min_fdr,
                best_p,
                effect,
                None,
            )
        )
    if rows_to_insert:
        conn.executemany(
            """INSERT INTO temp.collate_pairs
                   (collate_group, study, study_label, source_table, gene,
                    target, n_rows, n_ctx, min_fdr, best_p, effect,
                    inferred_basis)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            rows_to_insert,
        )

    return _SignificantOnlyIndex(
        source=source,
        reported_pairs=reported_pairs,
        gene_contexts=dict(gene_contexts),
        target_contexts=dict(target_contexts),
        context_genes=dict(context_genes),
        library_only=library_only,
        _measured_genes_cache={},
    )


def materialize_collated(
    conn: sqlite3.Connection,
    sources: list[CollateSource],
    group_genes_by_table: dict[str, dict[object, list[int]]],
    context_exprs: dict[str, str],
    src_schema: str,
) -> None:
    """Build the overview_matrix_collated_* tables from the gene-axis sources."""
    if not sources:
        return
    _create_temp_tables(conn)
    sig_only_indexes: list[_SignificantOnlyIndex] = []
    for source in sources:
        _load_source_tests(
            conn,
            source,
            group_genes_by_table[source.table_name],
            context_exprs[source.table_name],
            src_schema,
        )
        idx = _write_source_pairs(conn, source)
        if idx is not None:
            sig_only_indexes.append(idx)
    conn.execute("DELETE FROM temp.collate_tests")

    # Step 1: rank candidate targets (HAVING SUM(k) >= 1) using reported pairs
    # plus exact per-target inferred pair counts — without materializing the
    # multi-million-row unreported Cartesian product for non-winning targets.
    conn.execute("DROP TABLE IF EXISTS temp.collate_reported_study")
    conn.execute(
        f"""CREATE TEMP TABLE collate_reported_study AS
            SELECT collate_group, study, gene, target,
                   CASE WHEN MIN(min_fdr) IS NOT NULL AND MIN(min_fdr) < {SIG_ALPHA}
                        THEN 1 ELSE 0 END AS significant
              FROM temp.collate_pairs
             GROUP BY collate_group, study, gene, target"""
    )

    # Index significant-only sources by (collate_group, study).
    sig_by_group_study: dict[tuple[str, str], list[_SignificantOnlyIndex]] = defaultdict(
        list
    )
    for sidx in sig_only_indexes:
        sig_by_group_study[(sidx.source.collate_group, sidx.source.study)].append(sidx)

    # For studies that have significant-only tables, collect reported genes per
    # (collate_group, study, target) so we don't double-count pairs already
    # reported in that study when adding inferred counts to sum_n.
    reported_genes_for_sig_study: dict[
        tuple[str, str, int], set[int]
    ] = defaultdict(set)
    if sig_by_group_study:
        sig_studies = sorted({st for _grp, st in sig_by_group_study})
        placeholders = ",".join("?" for _ in sig_studies)
        for grp, study, gene, target in conn.execute(
            f"SELECT collate_group, study, gene, target "
            f"FROM temp.collate_reported_study WHERE study IN ({placeholders})",
            sig_studies,
        ):
            if (grp, study) in sig_by_group_study:
                reported_genes_for_sig_study[(grp, study, target)].add(gene)

    groups = sorted({s.collate_group for s in sources})
    ranked_by_group: dict[str, list[tuple[int, int, int, int]]] = {}
    selected_targets_by_group: dict[str, set[int]] = {}
    for group in groups:
        # Base stats from reported pairs only. An unreported inferred pair has
        # k = 0, so it never changes HAVING SUM(k) >= 1, n_conv, or sum_k —
        # only sum_n (the 3rd tie-breaker).
        reported_stats = conn.execute(
            """SELECT target, SUM(k >= 2) AS n_conv, SUM(k) AS sum_k,
                      SUM(n) AS sum_n
                 FROM (SELECT target, gene, SUM(significant) AS k, COUNT(*) AS n
                         FROM temp.collate_reported_study
                        WHERE collate_group = ?
                        GROUP BY target, gene)
                GROUP BY target HAVING SUM(k) >= 1""",
            (group,),
        ).fetchall()

        group_sig_studies = [
            (study, idxs)
            for (g, study), idxs in sig_by_group_study.items()
            if g == group
        ]
        scored: list[tuple[int, int, int, int]] = []
        for target, n_conv, sum_k, sum_n in reported_stats:
            extra_n = 0
            for study, idxs in group_sig_studies:
                if len(idxs) == 1:
                    measured_genes = idxs[0].measured_genes_for_target(target)
                else:
                    measured_genes = set()
                    for sidx in idxs:
                        measured_genes.update(sidx.measured_genes_for_target(target))
                if measured_genes:
                    rep = reported_genes_for_sig_study.get((group, study, target))
                    if rep:
                        extra_n += len(measured_genes - rep)
                    else:
                        extra_n += len(measured_genes)
            scored.append((target, n_conv, sum_k, sum_n + extra_n))

        scored.sort(key=lambda r: (-r[1], -r[2], -r[3], r[0]))
        top_ranked = scored[:COLLATED_TOP_M]
        ranked_by_group[group] = top_ranked
        selected_targets_by_group[group] = {r[0] for r in top_ranked}

    conn.execute("DROP TABLE IF EXISTS temp.collate_reported_study")

    # Step 2: restrict temp.collate_pairs to winning targets and materialize
    # unreported inferred pairs ONLY for those top-M targets.
    conn.execute("DROP TABLE IF EXISTS temp.collate_top_targets")
    conn.execute(
        "CREATE TEMP TABLE collate_top_targets ("
        "collate_group TEXT NOT NULL, target INTEGER NOT NULL, "
        "PRIMARY KEY (collate_group, target)) WITHOUT ROWID"
    )
    conn.executemany(
        "INSERT INTO temp.collate_top_targets (collate_group, target) VALUES (?, ?)",
        [
            (group, target)
            for group, targets in selected_targets_by_group.items()
            for target in targets
        ],
    )
    conn.execute(
        """DELETE FROM temp.collate_pairs
            WHERE NOT EXISTS (
                SELECT 1 FROM temp.collate_top_targets t
                 WHERE t.collate_group = temp.collate_pairs.collate_group
                   AND t.target = temp.collate_pairs.target
            )"""
    )

    for sidx in sig_only_indexes:
        source = sidx.source
        top_targets = selected_targets_by_group.get(source.collate_group, set())
        insert_rows: list[
            tuple[str, str, str, str, int, int, int, int, None, None, None, str]
        ] = []
        for target in top_targets:
            t_ctxs = sidx.target_contexts.get(target)
            if not t_ctxs:
                continue
            measured_genes = sidx.measured_genes_for_target(target)
            for gene in measured_genes:
                if (gene, target) in sidx.reported_pairs:
                    continue
                n_ctx = len(sidx.gene_contexts[gene] & t_ctxs)
                basis = "library" if gene in sidx.library_only else "screen"
                insert_rows.append(
                    (
                        source.collate_group,
                        source.study,
                        source.study_label,
                        source.table_name,
                        gene,
                        target,
                        0,
                        n_ctx,
                        None,
                        None,
                        None,
                        basis,
                    )
                )
        if insert_rows:
            conn.executemany(
                """INSERT INTO temp.collate_pairs
                       (collate_group, study, study_label, source_table, gene,
                        target, n_rows, n_ctx, min_fdr, best_p, effect,
                        inferred_basis)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                insert_rows,
            )

    # Step 3: study-level and cell-level aggregation over ONLY the winning
    # top-M targets.
    conn.execute("DROP TABLE IF EXISTS temp.collate_study_pairs")
    conn.execute(
        f"""CREATE TEMP TABLE collate_study_pairs AS
            SELECT a.collate_group, a.study, a.study_label, a.gene, a.target,
                   a.source_tables, a.n_tests, a.min_fdr, b.best_p, b.effect,
                   a.inferred_basis,
                   CASE WHEN a.min_fdr IS NOT NULL AND a.min_fdr < {SIG_ALPHA}
                        THEN 1 ELSE 0 END AS significant
              FROM (SELECT collate_group, study, MIN(study_label) AS study_label,
                           gene, target,
                           GROUP_CONCAT(DISTINCT source_table) AS source_tables,
                           SUM(MAX(n_rows, n_ctx)) AS n_tests,
                           MIN(min_fdr) AS min_fdr,
                           -- inferred only if no table of the study reported it
                           CASE WHEN SUM(n_rows) = 0 THEN MIN(inferred_basis) END
                             AS inferred_basis
                      FROM temp.collate_pairs
                     GROUP BY collate_group, study, gene, target) a
              LEFT JOIN (SELECT collate_group, study, gene, target,
                                MIN(best_p) AS best_p, effect
                           FROM temp.collate_pairs WHERE best_p IS NOT NULL
                          GROUP BY collate_group, study, gene, target) b
                ON b.collate_group = a.collate_group AND b.study = a.study
               AND b.gene = a.gene AND b.target = a.target"""
    )
    conn.execute("DROP TABLE IF EXISTS temp.collate_cells")
    conn.execute(
        """CREATE TEMP TABLE collate_cells AS
           SELECT collate_group, target, gene,
                  SUM(significant) AS k, COUNT(*) AS n,
                  COALESCE(SUM(significant AND effect > 0), 0) AS n_up,
                  COALESCE(SUM(significant AND effect < 0), 0) AS n_down,
                  SUM(inferred_basis IS NOT NULL) AS n_inferred
             FROM temp.collate_study_pairs
            GROUP BY collate_group, target, gene"""
    )

    safe_schema = quote_identifier(src_schema)
    gene_columns = {
        row[1] for row in conn.execute(f"PRAGMA {safe_schema}.table_info(central_gene)")
    }
    label_expr = (
        "COALESCE(NULLIF(human_symbol, ''), NULLIF(TRIM(SUBSTR(mouse_symbols || ',', "
        "1, INSTR(mouse_symbols || ',', ',') - 1)), ''))"
        if "mouse_symbols" in gene_columns
        else "human_symbol"
    )
    for group in groups:
        ranked = ranked_by_group[group]
        n_studies = dict(
            conn.execute(
                """SELECT target, COUNT(DISTINCT study) FROM temp.collate_study_pairs
                    WHERE collate_group = ? GROUP BY target""",
                (group,),
            ).fetchall()
        )
        labels = dict(
            conn.execute(
                # No human symbol (a mouse gene without a mapped human
                # ortholog, e.g. Pmch): label it by its first mouse symbol.
                f"SELECT id, {label_expr} FROM {safe_schema}.central_gene "
                f"WHERE id IN ({','.join('?' for _ in ranked)})",
                [r[0] for r in ranked],
            ).fetchall()
        ) if ranked else {}
        conn.executemany(
            "INSERT INTO overview_matrix_collated_columns "
            "(collate_group, target_gene_id, label, n_convergent, sum_k, sum_n, "
            " n_studies, sort_rank) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [
                (
                    group,
                    target,
                    labels.get(target) or f"#{target}",
                    n_conv,
                    sum_k,
                    sum_n,
                    n_studies.get(target, 0),
                    rank,
                )
                for rank, (target, n_conv, sum_k, sum_n) in enumerate(ranked)
            ],
        )
        conn.execute(
            """INSERT INTO overview_matrix_collated_cells
                   (collate_group, target_gene_id, central_gene_id, k, n, n_up,
                    n_down, n_inferred)
               SELECT collate_group, target, gene, k, n, n_up, n_down, n_inferred
                 FROM temp.collate_cells
                WHERE collate_group = ?""",
            (group,),
        )
        conn.execute(
            """INSERT INTO overview_matrix_collated_contrib
                   (collate_group, target_gene_id, central_gene_id, study,
                    study_label, source_tables, n_tests, min_fdr, best_p, effect,
                    significant, inferred_basis)
               SELECT collate_group, target, gene, study, study_label,
                      source_tables, n_tests, min_fdr, best_p, effect,
                      significant, inferred_basis
                 FROM temp.collate_study_pairs
                WHERE collate_group = ?""",
            (group,),
        )
        studies = sorted(
            {(s.study, s.study_label) for s in sources if s.collate_group == group}
        )
        conn.execute(
            "INSERT INTO overview_matrix_collated_groups "
            "(collate_group, label, studies, n_columns_total) VALUES (?, ?, ?, ?)",
            (
                group,
                COLLATE_GROUP_LABELS.get(group, group),
                json.dumps([{"study": s, "label": label} for s, label in studies]),
                len(ranked),
            ),
        )
        (n_cells,) = conn.execute(
            "SELECT COUNT(*) FROM overview_matrix_collated_cells WHERE collate_group = ?",
            (group,),
        ).fetchone()
        click.echo(
            f"  Overview matrix: collated '{group}' → {len(ranked)} readout columns / "
            f"{n_cells} cells over {len(studies)} studies"
        )

    for name in (
        "collate_tests",
        "collate_pairs",
        "collate_group_gene",
        "collate_target",
        "collate_top_targets",
        "collate_study_pairs",
        "collate_cells",
    ):
        conn.execute(f"DROP TABLE IF EXISTS temp.{name}")
