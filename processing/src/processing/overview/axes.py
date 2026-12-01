"""Expansion axes (gene-target, long-phenotype, wide-phenotype) and summary writer."""

from __future__ import annotations

import logging
import math
import sqlite3
from collections import defaultdict

import click

from processing.overview.inference import SignificantOnlyPlan, infer_for_table
from processing.overview.panel import group_to_genes
from processing.overview.schema import (
    COLUMN_PREFIXES,
    MATERIALIZE_TOP_M,
    PANEL_TABLE,
    SIG_ALPHA,
    SIG_RULE_FDR,
    SIG_RULE_NOMINAL_P,
    SIGNED_NEGLOG_P_SIG,
    neg_log_p,
    resolve_source_columns,
    split_columns,
    table_columns,
)
from processing.sql_utils import (
    finite_numeric_sql,
    quote_identifier,
    sanitize_identifier,
)
from processing.types.link_spec import parse_link_tables_for_direction
from processing.types.table_to_process_config import normalize_column_name

logger = logging.getLogger(__name__)


def write_summary(
    conn: sqlite3.Connection,
    *,
    modality_key: str,
    table_name: str,
    source_label: str | None,
    base_metric: str,
    sig_rule: str,
    n_readouts_total: int,
    n_sig: dict[int, int],
    n_measured: dict[int, int],
    best: dict[int, float],
    n_inferred: dict[int, int] | None = None,
    library_only: set[int] | None = None,
) -> None:
    """Write one dataset's collapsed summary column and its cells (#234).

    A cell is (n_sig, n_measured, best_value) for one perturbed gene over *all*
    of the table's readouts. Genes with no measurement at all are simply absent
    — the matrix is sparse, and the frontend draws a missing cell differently
    from a measured-but-empty one (n_sig = 0).

    `n_inferred` (significant-only tables) counts how many of `n_measured` were
    inferred rather than reported. A gene whose readouts are *all* inferred has
    no reported value, so its `best_value` is 0 — below every metric's range.
    """
    n_inferred = n_inferred or {}
    library_only = library_only or set()
    if not n_measured:
        return
    conn.execute(
        "INSERT INTO overview_matrix_summary_columns "
        "(source_table, modality_key, column_prefix, source_label, base_metric, "
        " sig_rule, n_readouts_total) VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            table_name,
            modality_key,
            COLUMN_PREFIXES.get(modality_key, modality_key),
            source_label,
            base_metric,
            sig_rule,
            n_readouts_total,
        ),
    )
    conn.executemany(
        "INSERT INTO overview_matrix_summary_cells "
        "(source_table, central_gene_id, n_sig, n_measured, best_value, "
        " n_inferred, inferred_basis) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
            (
                table_name,
                gene_id,
                n_sig.get(gene_id, 0),
                measured,
                round(best[gene_id], 3) if gene_id in best else 0.0,
                n_inferred.get(gene_id, 0),
                (
                    ("library" if gene_id in library_only else "screen")
                    if n_inferred.get(gene_id)
                    else None
                ),
            )
            for gene_id, measured in sorted(n_measured.items())
            if gene_id in best or n_inferred.get(gene_id)
        ],
    )
    click.echo(
        f"  Overview matrix: '{modality_key}' / {table_name} summary → "
        f"{len(n_measured)} genes over {n_readouts_total} readouts ({sig_rule})"
    )


def materialize_pvalue_axis(
    conn: sqlite3.Connection,
    *,
    modality_key: str,
    table_name: str,
    source_label: str | None,
    base_table: str,
    link_table: str,
    group_expr: str,
    target_column: str,
    column_is_gene: bool,
    metric: str,
    metric_domain: str | None,
    p_col: str,
    fdr_col: str,
    min_groups: int,
    show_all: bool,
    src_schema: str,
    significant_only: dict[str, list[str]] | None = None,
    species: str | None = None,
    group_genes_cache: dict[tuple[str, str, str], dict[object, list[int]]]
    | None = None,
    significant_only_plan: SignificantOnlyPlan | None = None,
) -> int:
    """Gene-target or long-phenotype axis: columns keyed by `target_column`.

    A cell is -log10(most significant p) per (perturbed gene, column value).
    Gene columns keep the ≥`min_groups` convergence floor + top-M cap; phenotype
    columns (`show_all`) keep every distinct value.

    `significant_only` (gene axis only): the source published only its hits, so
    unreported pairs are split into "tested, not significant (inferred)" —
    written to `overview_matrix_inferred_cells` and counted in the summary —
    and "not measured" (absent). See `infer_measured_readouts`.
    """
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(base_table)
    safe_target = quote_identifier(target_column)
    safe_group_expr = "''" if group_expr == "''" else quote_identifier(group_expr)
    safe_p = quote_identifier(p_col)
    safe_fdr = quote_identifier(fdr_col)

    cache_key = (table_name, link_table, group_expr)
    if group_genes_cache is not None and cache_key in group_genes_cache:
        group_genes = group_genes_cache[cache_key]
    else:
        group_genes = group_to_genes(
            conn, base_table, link_table, group_expr, src_schema
        )
        if group_genes_cache is not None:
            group_genes_cache[cache_key] = group_genes

    p_expr = finite_numeric_sql(safe_p)
    fdr_expr = finite_numeric_sql(safe_fdr)
    per_group_raw = conn.execute(
        f"""SELECT {safe_group_expr}, {safe_target}, MIN({p_expr}), MIN({fdr_expr})
              FROM {safe_schema}.{safe_base}
             WHERE {safe_target} IS NOT NULL AND {safe_target} != ''
             GROUP BY 1, 2"""
    ).fetchall()

    per_group: list[tuple[object, object, float, float | None]] = []
    for group, target, raw_min_p, raw_min_fdr in per_group_raw:
        if raw_min_p is None:
            continue
        try:
            min_p = float(raw_min_p)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(min_p):
            continue
        min_fdr: float | None = None
        if raw_min_fdr is not None:
            try:
                parsed_fdr = float(raw_min_fdr)
            except (TypeError, ValueError):
                parsed_fdr = float("nan")
            if math.isfinite(parsed_fdr):
                min_fdr = parsed_fdr
        per_group.append((group, target, min_p, min_fdr))

    n_sig_by_target: dict[str, int] = defaultdict(int)
    min_p_by_target: dict[str, float] = {}
    for group, target, min_p, min_fdr in per_group:
        if not group_genes.get(group):
            continue
        target_key = str(target)
        if min_fdr is not None and min_fdr < SIG_ALPHA:
            n_sig_by_target[target_key] += 1
        current = min_p_by_target.get(target_key)
        if current is None or min_p < current:
            min_p_by_target[target_key] = min_p

    # Per-dataset summary column (#234). Counted over EVERY target, before the
    # convergence floor and the top-M cut, so a readout that responds to only one
    # perturbation still counts — which is the whole point of a breadth summary.
    # Walked target-major because one gene can sit in several perturbed groups
    # (SHANK3's two genotypes), and a target must count once per gene, not once
    # per group. The panel restriction rides on `group_genes`; `per_group` itself
    # is unfiltered, so counting straight off it would admit controls and
    # off-panel perturbations.
    by_target: dict[str, list[tuple[object, float, float | None]]] = defaultdict(list)
    for group, target, min_p, min_fdr in per_group:
        if not group_genes.get(group):
            continue
        by_target[str(target)].append((group, min_p, min_fdr))

    sum_n_sig: dict[int, int] = defaultdict(int)
    sum_n_measured: dict[int, int] = defaultdict(int)
    sum_best_p: dict[int, float] = {}
    for entries in by_target.values():
        measured_genes: set[int] = set()
        sig_genes: set[int] = set()
        for group, min_p, min_fdr in entries:
            genes = group_genes.get(group, ())
            measured_genes.update(genes)
            # A NULL FDR counts as not significant, matching the column
            # eligibility rule below. A table carrying only a qval has
            # `p_col is fdr_col`, so this tests that qval.
            if min_fdr is not None and min_fdr < SIG_ALPHA:
                sig_genes.update(genes)
            for gene_id in genes:
                current = sum_best_p.get(gene_id)
                if current is None or min_p < current:
                    sum_best_p[gene_id] = min_p
        for gene_id in measured_genes:
            sum_n_measured[gene_id] += 1
        for gene_id in sig_genes:
            sum_n_sig[gene_id] += 1

    inference = infer_for_table(
        conn,
        table_name=table_name,
        base_table=base_table,
        group_expr=group_expr,
        target_column=target_column,
        group_genes=group_genes,
        significant_only=significant_only if column_is_gene else None,
        species=species,
        src_schema=src_schema,
        panel_table=PANEL_TABLE,
        plan=significant_only_plan if column_is_gene else None,
    )
    measured, library_only = inference if inference is not None else (None, set())
    sum_n_inferred: dict[int, int] = {}
    if measured is not None:
        reported_by_gene: dict[int, set[str]] = defaultdict(set)
        for target, entries in by_target.items():
            for group, _min_p, _min_fdr in entries:
                for gene_id in group_genes.get(group, ()):
                    reported_by_gene[gene_id].add(target)
        for gene_id, readouts in measured.items():
            n_inferred = len(readouts - reported_by_gene.get(gene_id, set()))
            sum_n_measured[gene_id] = len(readouts | reported_by_gene.get(gene_id, set()))
            if n_inferred:
                sum_n_inferred[gene_id] = n_inferred

    write_summary(
        conn,
        modality_key=modality_key,
        table_name=table_name,
        source_label=source_label,
        base_metric=metric,
        sig_rule=SIG_RULE_FDR,
        n_readouts_total=len(by_target),
        n_sig=sum_n_sig,
        n_measured=sum_n_measured,
        best={g: neg_log_p(p) for g, p in sum_best_p.items()},
        n_inferred=sum_n_inferred,
        library_only=library_only,
    )

    if show_all:
        # Every column that has any data — phenotype datasets are small and the
        # user wants the raw columns, not just convergent ones.
        qualifying = {
            target: n_sig_by_target.get(target, 0) for target in min_p_by_target
        }
    else:
        qualifying = {
            target: n_sig
            for target, n_sig in n_sig_by_target.items()
            if n_sig >= min_groups and target in min_p_by_target
        }
    if not qualifying:
        return 0

    ordered = sorted(
        qualifying, key=lambda t: (-qualifying[t], min_p_by_target[t], str(t))
    )[:MATERIALIZE_TOP_M]
    kept = set(ordered)
    kept_str = {str(t) for t in ordered}
    conn.executemany(
        "INSERT INTO overview_matrix_expanded_columns "
        "(modality_key, source_table, source_label, column_value, n_sig_groups, "
        " min_p, sort_rank, metric, metric_domain, column_is_gene) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                modality_key,
                table_name,
                source_label,
                str(target),
                qualifying[target],
                min_p_by_target[target],
                rank,
                metric,
                metric_domain,
                1 if column_is_gene else 0,
            )
            for rank, target in enumerate(ordered)
        ],
    )

    cells: dict[tuple[int, str], float] = {}
    for group, target, min_p, _min_fdr in per_group:
        if min_p is None or target not in kept:
            continue
        for gene_id in group_genes.get(group, ()):
            key = (gene_id, str(target))
            current = cells.get(key)
            if current is None or min_p < current:
                cells[key] = min_p
    conn.executemany(
        "INSERT INTO overview_matrix_expanded_cells "
        "(modality_key, source_table, column_value, central_gene_id, value) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (modality_key, table_name, target, gene_id, neg_log_p(min_p))
            for (gene_id, target), min_p in cells.items()
        ],
    )
    inferred_cells: list[tuple[str, str, str, int, str]] = []
    if measured is not None:
        for gene_id, readouts in measured.items():
            basis = "library" if gene_id in library_only else "screen"
            for target in readouts & kept_str:
                if (gene_id, target) not in cells:
                    inferred_cells.append(
                        (modality_key, table_name, target, gene_id, basis)
                    )
        conn.executemany(
            "INSERT INTO overview_matrix_inferred_cells "
            "(modality_key, source_table, column_value, central_gene_id, basis) "
            "VALUES (?, ?, ?, ?, ?)",
            inferred_cells,
        )
    click.echo(
        f"  Overview matrix: '{modality_key}' / {table_name} → "
        f"{len(ordered)} columns / {len(cells)} cells"
        + (f" + {len(inferred_cells)} inferred n.s." if measured is not None else "")
        + f" (metric {metric}, {'all' if show_all else f'≥{min_groups} sig'})"
    )
    return len(ordered)


def materialize_wide_axis(
    conn: sqlite3.Connection,
    *,
    modality_key: str,
    table_name: str,
    source_label: str | None,
    base_table: str,
    link_table: str,
    phenotype_columns: list[str],
    metric: str,
    metric_domain: str | None,
    src_schema: str,
) -> int:
    """Wide phenotype axis: each named numeric column is one column.

    The raw config name is the (short) column header; it is normalized to read
    the loaded DB column. The cell value aggregates that column across the gene's
    rows — max-magnitude for signed −log10(p), mean for effect ratios. Values are
    stored verbatim in the metric's units (the frontend scale clamps to domain).
    """
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(base_table)
    safe_link = quote_identifier(link_table)
    existing = table_columns(conn, base_table, src_schema)
    signed = metric == "signed_neglog_p"

    per_column: dict[str, dict[int, float]] = {}
    labels: dict[str, str] = {}
    for raw_pc in phenotype_columns:
        pc = normalize_column_name(raw_pc)
        try:
            safe_pc_name = sanitize_identifier(pc)
        except ValueError:
            safe_pc_name = ""
        if not safe_pc_name or safe_pc_name not in existing:
            logger.warning(
                "overview matrix: %s has no phenotype column %r (normalized %r), "
                "skipping it",
                table_name,
                raw_pc,
                pc,
            )
            continue
        safe_pc = f'"{safe_pc_name}"'
        rows = conn.execute(
            f"""SELECT lt.central_gene_id, t.{safe_pc}
                  FROM {safe_schema}.{safe_base} t
                  JOIN {safe_schema}.{safe_link} lt ON t.id = lt.id
                 WHERE lt.central_gene_id IN (SELECT id FROM {PANEL_TABLE})
                   AND t.{safe_pc} IS NOT NULL"""
        ).fetchall()
        signed_agg: dict[int, float] = {}
        mean_acc: dict[int, list[float]] = {}
        for gene_id, raw in rows:
            try:
                v = float(raw)
            except (TypeError, ValueError):
                continue
            if not math.isfinite(v):
                continue
            if signed:
                current = signed_agg.get(gene_id)
                if current is None or abs(v) > abs(current):
                    signed_agg[gene_id] = v
            else:
                mean_acc.setdefault(gene_id, []).append(v)
        agg = (
            signed_agg
            if signed
            else {g: sum(vals) / len(vals) for g, vals in mean_acc.items() if vals}
        )
        if not agg:
            continue
        per_column[pc] = agg
        labels[pc] = raw_pc

    return write_phenotype_axis(
        conn,
        modality_key=modality_key,
        table_name=table_name,
        source_label=source_label,
        per_column=per_column,
        labels=labels,
        metric=metric,
        metric_domain=metric_domain,
    )


def materialize_long_signed_axis(
    conn: sqlite3.Connection,
    *,
    modality_key: str,
    table_name: str,
    source_label: str | None,
    base_table: str,
    link_table: str,
    phenotype_column: str,
    pvalue_column: str,
    effect_column: str,
    metric_domain: str | None,
    src_schema: str,
) -> int:
    """Long phenotype axis with a direction: signed −log10(p) per column value.

    The p-value gives the magnitude and the effect column the sign, so a long
    table lands on the same scale as a wide `signed_neglog_p` table.
    """
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(base_table)
    safe_link = quote_identifier(link_table)
    safe_pheno = quote_identifier(phenotype_column)
    safe_p = quote_identifier(pvalue_column)
    safe_eff = quote_identifier(effect_column)
    rows = conn.execute(
        f"""SELECT lt.central_gene_id, t.{safe_pheno}, t.{safe_p},
                   t.{safe_eff}
              FROM {safe_schema}.{safe_base} t
              JOIN {safe_schema}.{safe_link} lt ON t.id = lt.id
             WHERE lt.central_gene_id IN (SELECT id FROM {PANEL_TABLE})
               AND t.{safe_pheno} IS NOT NULL
               AND t.{safe_p} IS NOT NULL
               AND t.{safe_eff} IS NOT NULL"""
    ).fetchall()
    per_column: dict[str, dict[int, float]] = {}
    for gene_id, column_value, raw_p, raw_effect in rows:
        try:
            p, effect = float(raw_p), float(raw_effect)
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(p) and math.isfinite(effect)):
            continue
        value = math.copysign(-math.log10(max(p, 1e-300)), effect)
        agg = per_column.setdefault(str(column_value), {})
        current = agg.get(gene_id)
        if current is None or abs(value) > abs(current):
            agg[gene_id] = value
    return write_phenotype_axis(
        conn,
        modality_key=modality_key,
        table_name=table_name,
        source_label=source_label,
        per_column=per_column,
        labels={column: column for column in per_column},
        metric="signed_neglog_p",
        metric_domain=metric_domain,
    )


def write_phenotype_axis(
    conn: sqlite3.Connection,
    *,
    modality_key: str,
    table_name: str,
    source_label: str | None,
    per_column: dict[str, dict[int, float]],
    labels: dict[str, str],
    metric: str,
    metric_domain: str | None,
) -> int:
    """Write a phenotype axis's summary, columns and cells. Returns column count."""
    signed = metric == "signed_neglog_p"

    # Per-dataset summary column (#234). `per_column` is already panel-filtered
    # by SQL and holds every phenotype column that had data, before the top-M cut.
    if signed:
        sum_n_sig: dict[int, int] = defaultdict(int)
        sum_n_measured: dict[int, int] = defaultdict(int)
        sum_best: dict[int, float] = {}
        for agg in per_column.values():
            for gene_id, value in agg.items():
                sum_n_measured[gene_id] += 1
                # A nominal p, not an FDR — hence the distinct `sig_rule`, so the
                # popover doesn't claim FDR control this axis never had.
                if abs(value) >= SIGNED_NEGLOG_P_SIG:
                    sum_n_sig[gene_id] += 1
                current = sum_best.get(gene_id)
                if current is None or abs(value) > abs(current):
                    sum_best[gene_id] = value
        write_summary(
            conn,
            modality_key=modality_key,
            table_name=table_name,
            source_label=source_label,
            base_metric=metric,
            sig_rule=SIG_RULE_NOMINAL_P,
            n_readouts_total=len(per_column),
            n_sig=sum_n_sig,
            n_measured=sum_n_measured,
            best=sum_best,
        )
    else:
        # An effect ratio has no significance notion at all (a value at the pivot
        # means "measured, unchanged" — real evidence, not an absence of it), so
        # there is nothing to count and the dataset gets no summary column.
        logger.warning(
            "overview matrix: %s uses metric %r, which has no significance "
            "notion — no summary column will be written for it",
            table_name,
            metric,
        )

    if not per_column:
        return 0

    ordered = sorted(
        per_column, key=lambda pc: (-len(per_column[pc]), labels[pc])
    )[:MATERIALIZE_TOP_M]
    conn.executemany(
        "INSERT INTO overview_matrix_expanded_columns "
        "(modality_key, source_table, source_label, column_value, n_sig_groups, "
        " min_p, sort_rank, metric, metric_domain, column_is_gene) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                modality_key,
                table_name,
                source_label,
                labels[pc],
                len(per_column[pc]),
                0.0,
                rank,
                metric,
                metric_domain,
                0,
            )
            for rank, pc in enumerate(ordered)
        ],
    )
    conn.executemany(
        "INSERT INTO overview_matrix_expanded_cells "
        "(modality_key, source_table, column_value, central_gene_id, value) "
        "VALUES (?, ?, ?, ?, ?)",
        [
            (modality_key, table_name, labels[pc], gene_id, round(value, 3))
            for pc in ordered
            for gene_id, value in per_column[pc].items()
        ],
    )
    n_cells = sum(len(per_column[pc]) for pc in ordered)
    click.echo(
        f"  Overview matrix: '{modality_key}' / {table_name} → "
        f"{len(ordered)} columns / {n_cells} cells (metric {metric}, phenotype)"
    )
    return len(ordered)


def materialize_expansion(
    conn: sqlite3.Connection,
    *,
    modality_key: str,
    table_name: str,
    source_label: str | None,
    pvalue_column: str | None,
    fdr_column: str | None,
    link_tables_raw: str | None,
    phenotype_column: str | None,
    phenotype_columns: list[str],
    metric: str | None,
    metric_domain: str | None,
    min_groups: int,
    src_schema: str,
    significant_only: dict[str, list[str]] | None = None,
    species: str | None = None,
    effect_column: str | None = None,
    group_genes_cache: dict[tuple[str, str, str], dict[object, list[int]]]
    | None = None,
    significant_only_plan: SignificantOnlyPlan | None = None,
) -> int:
    """Materialize one expanded (modality, source table). Returns column count.

    Dispatches on the declared column axis: gene target, long phenotype column,
    or wide phenotype columns.
    """
    base_table = sanitize_identifier(table_name)
    perturbed_links = parse_link_tables_for_direction(link_tables_raw, "perturbed")
    if not perturbed_links:
        logger.warning(
            "overview matrix: %s is flagged for expansion but has no perturbed "
            "link table, skipping",
            table_name,
        )
        return 0
    link_table = perturbed_links[0]

    if phenotype_columns:
        # WIDE — metric is required by config validation for this axis.
        return materialize_wide_axis(
            conn,
            modality_key=modality_key,
            table_name=table_name,
            source_label=source_label,
            base_table=base_table,
            link_table=link_table,
            phenotype_columns=phenotype_columns,
            metric=metric or "signed_neglog_p",
            metric_domain=metric_domain,
            src_schema=src_schema,
        )

    columns = table_columns(conn, base_table, src_schema)
    source_columns = resolve_source_columns(link_tables_raw, columns)
    group_expr = source_columns["perturbed"] or "''"

    if phenotype_column and metric == "signed_neglog_p":
        # LONG with a direction — config validation requires both columns.
        p_cols = split_columns(pvalue_column)
        e_cols = split_columns(effect_column)
        try:
            safe_pheno = sanitize_identifier(phenotype_column)
        except ValueError:
            safe_pheno = ""
        if (
            not safe_pheno
            or safe_pheno not in columns
            or not p_cols
            or p_cols[0] not in columns
            or not e_cols
            or e_cols[0] not in columns
        ):
            logger.warning(
                "overview matrix: %s signed_neglog_p axis lacks usable "
                "phenotype/pvalue/effect columns, skipping expansion",
                table_name,
            )
            return 0
        return materialize_long_signed_axis(
            conn,
            modality_key=modality_key,
            table_name=table_name,
            source_label=source_label,
            base_table=base_table,
            link_table=link_table,
            phenotype_column=safe_pheno,
            pvalue_column=p_cols[0],
            effect_column=e_cols[0],
            metric_domain=metric_domain,
            src_schema=src_schema,
        )

    if phenotype_column:
        try:
            target_column: str | None = sanitize_identifier(phenotype_column)
        except ValueError:
            target_column = None
        column_is_gene = False
        show_all = True
    else:
        target_column = source_columns["target"]
        column_is_gene = True
        show_all = False
    if not target_column or target_column not in columns:
        logger.warning(
            "overview matrix: %s has no usable column axis, skipping expansion",
            table_name,
        )
        return 0

    pvalue_cols = split_columns(pvalue_column)
    fdr_cols = split_columns(fdr_column)
    # Colour by the raw p when present; a table with only an FDR (perturb-FISH
    # ships just a qval) uses that FDR as the p. Significance selection uses the
    # FDR when available, else the same single column.
    p_col = pvalue_cols[0] if pvalue_cols else (fdr_cols[0] if fdr_cols else None)
    fdr_col = fdr_cols[0] if fdr_cols else (pvalue_cols[0] if pvalue_cols else None)
    if p_col is None or fdr_col is None:
        logger.warning(
            "overview matrix: %s lacks a usable pvalue/fdr column, skipping expansion",
            table_name,
        )
        return 0
    # Default metric: a table with only an FDR/qval colours on the FDR scale.
    resolved_metric = metric or ("neglog_q" if not pvalue_cols and fdr_cols else "neglog_p")

    return materialize_pvalue_axis(
        conn,
        modality_key=modality_key,
        table_name=table_name,
        source_label=source_label,
        base_table=base_table,
        link_table=link_table,
        group_expr=group_expr,
        target_column=target_column,
        column_is_gene=column_is_gene,
        metric=resolved_metric,
        metric_domain=metric_domain,
        p_col=p_col,
        fdr_col=fdr_col,
        min_groups=min_groups,
        show_all=show_all,
        src_schema=src_schema,
        significant_only=significant_only,
        species=species,
        group_genes_cache=group_genes_cache,
        significant_only_plan=significant_only_plan,
    )
