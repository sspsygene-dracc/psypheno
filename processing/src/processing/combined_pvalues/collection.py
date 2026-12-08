"""P-value collection from SQLite + the small pure helpers it depends on.

`collect_pvalues_for_tables` is the SQL-heavy stage; `filter_collected`
re-uses a master scan to derive each filtered group's CollectedPvalues.
`parse_link_tables_for_direction` and `precollapse` are pure helpers
shared by collection and the R writer.
"""

import sqlite3
import time
from collections import defaultdict

import click

from processing.sql_utils import quote_identifier, sanitize_identifier
from processing.types.link_spec import parse_link_tables_for_direction

from .data import CollectedPvalues, Regulation, SourceTableQuad

__all__ = [
    "collect_pvalues_all_regulations",
    "collect_pvalues_for_tables",
    "filter_collected",
    "parse_link_tables_for_direction",
    "precollapse",
]


def precollapse(pvalues: list[float]) -> float:
    """Bonferroni pre-collapse: min(p) * n, capped at 1.0.

    Native float is sufficient: `n` is bounded by the rows of one source
    table (always small), and the smallest realistic p-value sits well
    above the IEEE 754 normal range, so the multiply cannot under/overflow.
    """
    return min(min(pvalues) * len(pvalues), 1.0)


def collect_pvalues_for_tables(
    conn: sqlite3.Connection,
    tables_with_pvalues: list[SourceTableQuad],
    label: str = "",
    direction: str = "target",
    regulation: Regulation = "any",
    src_schema: str = "main",
) -> CollectedPvalues:
    """Collect p-values from the database for the given tables.

    direction must be "target" or "perturbed"; tables whose link-table entries
    don't include the matching direction are silently skipped.

    regulation:
      - "any" — collect every row that passes the standard filters (current
        default behavior).
      - "up" / "down" — restrict to rows whose table-declared effect_column is
        > 0 (up) or < 0 (down). Tables without an effect_column are skipped
        entirely under up/down (since signed direction is undefined for them).

    src_schema: SQLite schema that holds the source data tables, link tables,
    and central_gene. Defaults to "main" (same DB as the write target — the
    legacy in-process behavior). When the meta-analysis runs against a separate
    output file with the dataset DB ATTACHed read-only, pass the attach alias
    (e.g. "src") so reads resolve to the attached file rather than the empty
    output DB. Both "main.<tbl>" and "src.<tbl>" are valid SQLite.
    """
    collected = CollectedPvalues()
    schema = quote_identifier(src_schema)

    for table_name, pvalue_cols_raw, link_tables_raw, effect_col_raw in (
        tables_with_pvalues
    ):
        table_started = time.monotonic()
        n_rows = 0
        table_name = sanitize_identifier(table_name)
        pvalue_cols = [sanitize_identifier(c) for c in pvalue_cols_raw.split(",")]
        link_table_names = parse_link_tables_for_direction(
            link_tables_raw or "", direction
        )

        if not link_table_names:
            continue

        # Up/down regulation requires the table to declare an effect_column.
        if regulation != "any" and not effect_col_raw:
            continue
        effect_col = (
            sanitize_identifier(effect_col_raw) if effect_col_raw else None
        )
        sign_clause = ""
        if regulation == "up" and effect_col is not None:
            sign_clause = f" AND t.{effect_col} > 0"
        elif regulation == "down" and effect_col is not None:
            sign_clause = f" AND t.{effect_col} < 0"

        for pvalue_col in pvalue_cols:
            for lt_name in link_table_names:
                # Exclude rows linked to a kind='control' central_gene
                # (NonTarget1, SafeTarget, GFP, …). Without this, the
                # combined-p meta-analysis would compute a "p-value for
                # NonTarget1" — meaningless, since controls aren't being
                # tested for an effect. See discussion #19.
                query = (
                    f'SELECT lt.central_gene_id, t."{pvalue_col}" '
                    f'FROM {schema}."{table_name}" t '
                    f'JOIN {schema}."{lt_name}" lt ON t.id = lt.id '
                    f"JOIN {schema}.central_gene cg "
                    f"ON cg.id = lt.central_gene_id "
                    f'WHERE t."{pvalue_col}" IS NOT NULL '
                    f'AND t."{pvalue_col}" > 0 AND t."{pvalue_col}" <= 1 '
                    f"AND cg.kind = 'gene'"
                    f"{sign_clause}"
                )
                try:
                    rows = conn.execute(query).fetchall()
                except sqlite3.OperationalError as e:
                    click.echo(
                        click.style(
                            f"  Warning: query failed for table "
                            f"{table_name}.{pvalue_col}: {e}",
                            fg="yellow",
                        )
                    )
                    continue

                n_rows += len(rows)
                for gene_id, pval in rows:
                    if gene_id is None:
                        continue
                    pval_float = float(pval)
                    collected.per_table[gene_id][table_name].append(pval_float)
                    collected.all_pvalues[gene_id].append(pval_float)

        col_label = ", ".join(pvalue_cols) if len(pvalue_cols) > 1 else pvalue_cols[0]
        click.echo(
            f"  {label}Processed {table_name}.{col_label} "
            f"({n_rows} rows, {time.monotonic() - table_started:.1f}s)"
        )

    return collected


def _merge_table_buckets(
    target: CollectedPvalues,
    table_name: str,
    buckets: dict[int, list[float]],
) -> None:
    """Attach per-gene p-value lists from one table onto `target`."""
    per_table = target.per_table
    all_pvalues = target.all_pvalues
    for gene_id, pvals in buckets.items():
        per_table[gene_id][table_name] = pvals
        all_pvalues[gene_id].extend(pvals)


def collect_pvalues_all_regulations(
    conn: sqlite3.Connection,
    tables_with_pvalues: list[SourceTableQuad],
    direction: str = "target",
    src_schema: str = "main",
) -> dict[Regulation, CollectedPvalues]:
    """Collect `any`, `up`, and `down` p-values in ONE scan per table.

    Semantically identical to calling `collect_pvalues_for_tables` three times
    for regulation in ("any", "up", "down"), while cutting SQLite full-table
    scans by 3× and avoiding nested per-row dict lookups.
    """
    out: dict[Regulation, CollectedPvalues] = {
        "any": CollectedPvalues(),
        "up": CollectedPvalues(),
        "down": CollectedPvalues(),
    }
    schema = quote_identifier(src_schema)

    # Preload valid central_gene IDs (kind = 'gene') once so each table query
    # only joins the link table to the data table instead of a 3-way join on
    # millions of rows.
    valid_genes: set[int] = {
        row[0]
        for row in conn.execute(
            f"SELECT id FROM {schema}.central_gene WHERE kind = 'gene'"
        ).fetchall()
    }

    for table_name, pvalue_cols_raw, link_tables_raw, effect_col_raw in (
        tables_with_pvalues
    ):
        table_started = time.monotonic()
        n_rows = 0
        table_name = sanitize_identifier(table_name)
        pvalue_cols = [sanitize_identifier(c) for c in pvalue_cols_raw.split(",")]
        link_table_names = parse_link_tables_for_direction(
            link_tables_raw or "", direction
        )

        if not link_table_names:
            continue

        effect_col = (
            sanitize_identifier(effect_col_raw) if effect_col_raw else None
        )
        tbl_any: dict[int, list[float]] = {}
        tbl_up: dict[int, list[float]] = {}
        tbl_down: dict[int, list[float]] = {}

        for pvalue_col in pvalue_cols:
            for lt_name in link_table_names:
                if effect_col is not None:
                    # Use SQLite's own comparison semantics (`> 0` / `< 0`)
                    # inside CASE so the split matches separate WHERE clauses
                    # byte-for-byte even on edge-case values.
                    query = (
                        f'SELECT lt.central_gene_id, t."{pvalue_col}", '
                        f'CASE WHEN t."{effect_col}" > 0 THEN 1 '
                        f'WHEN t."{effect_col}" < 0 THEN -1 ELSE 0 END '
                        f'FROM {schema}."{table_name}" t '
                        f'JOIN {schema}."{lt_name}" lt ON t.id = lt.id '
                        f'WHERE t."{pvalue_col}" IS NOT NULL '
                        f'AND t."{pvalue_col}" > 0 AND t."{pvalue_col}" <= 1'
                    )
                    try:
                        rows = conn.execute(query).fetchall()
                    except sqlite3.OperationalError as e:
                        click.echo(
                            click.style(
                                f"  Warning: query failed for table "
                                f"{table_name}.{pvalue_col}: {e}",
                                fg="yellow",
                            )
                        )
                        continue

                    for gene_id, pval, sign in rows:
                        if gene_id not in valid_genes:
                            continue
                        n_rows += 1
                        pf = float(pval)
                        lst = tbl_any.get(gene_id)
                        if lst is None:
                            tbl_any[gene_id] = [pf]
                        else:
                            lst.append(pf)
                        if sign == 1:
                            ul = tbl_up.get(gene_id)
                            if ul is None:
                                tbl_up[gene_id] = [pf]
                            else:
                                ul.append(pf)
                        elif sign == -1:
                            dl = tbl_down.get(gene_id)
                            if dl is None:
                                tbl_down[gene_id] = [pf]
                            else:
                                dl.append(pf)
                else:
                    query = (
                        f'SELECT lt.central_gene_id, t."{pvalue_col}" '
                        f'FROM {schema}."{table_name}" t '
                        f'JOIN {schema}."{lt_name}" lt ON t.id = lt.id '
                        f'WHERE t."{pvalue_col}" IS NOT NULL '
                        f'AND t."{pvalue_col}" > 0 AND t."{pvalue_col}" <= 1'
                    )
                    try:
                        rows = conn.execute(query).fetchall()
                    except sqlite3.OperationalError as e:
                        click.echo(
                            click.style(
                                f"  Warning: query failed for table "
                                f"{table_name}.{pvalue_col}: {e}",
                                fg="yellow",
                            )
                        )
                        continue

                    for gene_id, pval in rows:
                        if gene_id not in valid_genes:
                            continue
                        n_rows += 1
                        pf = float(pval)
                        lst = tbl_any.get(gene_id)
                        if lst is None:
                            tbl_any[gene_id] = [pf]
                        else:
                            lst.append(pf)

        if tbl_any:
            _merge_table_buckets(out["any"], table_name, tbl_any)
        if tbl_up:
            _merge_table_buckets(out["up"], table_name, tbl_up)
        if tbl_down:
            _merge_table_buckets(out["down"], table_name, tbl_down)

        col_label = ", ".join(pvalue_cols) if len(pvalue_cols) > 1 else pvalue_cols[0]
        click.echo(
            f"  [direction={direction}] Processed {table_name}.{col_label} "
            f"({n_rows} rows, {time.monotonic() - table_started:.1f}s)"
        )

    return out


def filter_collected(
    master: CollectedPvalues,
    table_names: set[str],
    *,
    copy: bool = True,
) -> CollectedPvalues:
    """Restrict master to per_table entries whose table_name is in table_names,
    rebuilding all_pvalues from the surviving per_table entries."""
    out = CollectedPvalues()
    out_per = out.per_table
    out_all = out.all_pvalues
    for gene_id, tbl_dict in master.per_table.items():
        kept_tbls: defaultdict[str, list[float]] | None = None
        kept_all: list[float] | None = None
        for tbl, pvals in tbl_dict.items():
            if tbl in table_names:
                if kept_tbls is None:
                    kept_tbls = defaultdict(list)
                    kept_all = []
                kept_tbls[tbl] = list(pvals) if copy else pvals
                assert kept_all is not None
                kept_all.extend(pvals)
        if kept_tbls is not None and kept_all is not None:
            out_per[gene_id] = kept_tbls
            out_all[gene_id] = kept_all
    return out
