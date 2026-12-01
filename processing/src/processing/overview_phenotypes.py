"""Phenotype columns of the by-readout matrix.

Papers name their phenotypes differently, so columns are pooled through ontology
terms: each column of a phenotype table declares one in
``overview_matrix_phenotype_terms``, and every term in `PHENOTYPE_TERMS` is one
by-readout column. uPheno's cross-species MP / ZP terms cover behavior; broad Cell
Ontology classes cover cell proportions. To add a term, look it up in those
ontologies and add it here; config validation rejects anything else.

Same rules as the gene columns (see overview_collated.py): the unit is the study,
which is the `evidence_source` when declared, and a study is significant for a
(gene, term) pair if any of its tests has FDR < 0.05. Most behavior tables publish
only p-values, and with a dozen parameters per term a nominal p would pass by
chance, so their FDR is computed here: Benjamini-Hochberg over each table's tests
of a term. A study's direction is the sign of its significant tests; one with
significant tests both ways is mixed, so it adds to neither count and shows no
effect, rather than letting the strongest test hide the conflict.
"""

from __future__ import annotations

import json
import logging
import math
import sqlite3
from collections import defaultdict
from dataclasses import dataclass, field

from processing.sql_utils import quote_identifier, sanitize_identifier
from processing.types.link_spec import parse_link_tables_for_direction

logger = logging.getLogger(__name__)

COLLATE_GROUP = "phenotype"
TESTS_TABLE = "overview_matrix_phenotype_tests"
GROUP_LABEL = "Phenotypes across studies"
_ALPHA = 0.05

# CURIE -> column label. Behavior: MP / ZP terms as linked by uPheno. Cells: Cell
# Ontology, release 2026-06-08; "%" because the measurement is a change in that
# class's share of cells, not the class itself.
PHENOTYPE_TERMS: dict[str, str] = {
    "MP:0001392": "Locomotor behavior",
    "MP:0021198": "Sleep duration",
    "MP:0011396": "Sleep behavior",
    "ZP:0131183": "Sleep latency",
    "MP:0001486": "Startle reflex",
    "CL:0000617": "% GABAergic neurons",
    "CL:0000679": "% glutamatergic neurons",
    "CL:0000695": "% Cajal-Retzius cells",
    "CL:4023008": "% IT neurons",
    "CL:4023012": "% near-projecting",
    "CL:4023017": "% Sst interneurons",
    "CL:4023038": "% L6b neurons",
    "CL:4023041": "% L5 ET neurons",
    "CL:4023042": "% L6 CT neurons",
}


@dataclass
class PhenotypeSource:
    table_name: str
    study: str
    study_label: str
    base_table: str
    perturbed_link: str
    term_by_column: dict[str, str]  # DB column (wide) or value (long) -> CURIE
    phenotype_column: str | None = None  # set = long
    p_col: str | None = None
    fdr_col: str | None = None
    effect_col: str | None = None
    columns: set[str] = field(default_factory=set)
    column_labels: dict[str, str] = field(default_factory=dict)  # wide: DB -> raw


def _split_columns(raw: str | None) -> list[str]:
    out: list[str] = []
    for part in (raw or "").split(","):
        part = part.strip()
        if not part:
            continue
        try:
            out.append(sanitize_identifier(part))
        except ValueError:
            continue
    return out


def build_phenotype_source(
    conn: sqlite3.Connection,
    *,
    table_name: str,
    study: str,
    study_label: str,
    terms_raw: str,
    link_tables_raw: str | None,
    phenotype_column: str | None,
    pvalue_column: str | None,
    fdr_column: str | None,
    effect_column: str | None,
    src_schema: str,
) -> PhenotypeSource | None:
    """Describe a phenotype table for the by-readout view; warn on unmapped columns."""
    from processing.types.table_to_process_config import normalize_column_name

    safe_schema = quote_identifier(src_schema)
    base_table = sanitize_identifier(table_name)
    links = parse_link_tables_for_direction(link_tables_raw, "perturbed")
    if not links:
        return None
    try:
        terms: dict[str, str] = json.loads(terms_raw)
    except (TypeError, ValueError):
        return None
    if not isinstance(terms, dict):
        return None
    safe_base_q = quote_identifier(base_table)
    columns = {
        row[1]
        for row in conn.execute(f"PRAGMA {safe_schema}.table_info({safe_base_q})")
    }
    p_cols = _split_columns(pvalue_column)
    fdr_cols = _split_columns(fdr_column)
    effect_cols = _split_columns(effect_column)
    p_col = p_cols[0] if p_cols and p_cols[0] in columns else None
    fdr_col = fdr_cols[0] if fdr_cols and fdr_cols[0] in columns else None
    effect_col = effect_cols[0] if effect_cols and effect_cols[0] in columns else None
    safe_pheno_name: str | None = None
    if phenotype_column:
        try:
            safe_pheno_name = sanitize_identifier(phenotype_column)
        except ValueError:
            return None
        if safe_pheno_name not in columns or not p_col:
            return None
        declared = set(terms)
        safe_pheno_q = f'"{safe_pheno_name}"'
        present = {
            str(row[0])
            for row in conn.execute(
                f"SELECT DISTINCT {safe_pheno_q} "
                f"FROM {safe_schema}.{safe_base_q} "
                f"WHERE {safe_pheno_q} IS NOT NULL"
            )
        }
        by_column = terms
        column_labels: dict[str, str] = {}
    else:
        by_column = {normalize_column_name(k): v for k, v in terms.items()}
        column_labels = {normalize_column_name(k): k for k in terms}
        declared = set(by_column)
        present = declared & columns
    if present - declared:
        logger.warning(
            "overview matrix: %s has phenotype columns with no term: %s",
            table_name,
            sorted(present - declared),
        )
    return PhenotypeSource(
        table_name=table_name,
        study=study,
        study_label=study_label,
        base_table=base_table,
        perturbed_link=links[0],
        term_by_column=by_column,
        phenotype_column=safe_pheno_name,
        p_col=p_col,
        fdr_col=fdr_col,
        effect_col=effect_col,
        columns=columns,
        column_labels=column_labels,
    )


@dataclass
class _Test:
    p: float
    fdr: float | None  # None until `_fill_fdr`, if the table has none
    effect: float | None
    source_table: str
    source_label: str
    column: str  # the paper's own name for what was measured


def create_phenotype_schema(conn: sqlite3.Connection) -> None:
    # Every measurement behind a pooled phenotype column, so a click can show
    # what the column compressed. Not unique: a gene can have several guides or
    # fish lines per measure.
    conn.execute(
        f"""CREATE TABLE {TESTS_TABLE} (
        target_gene_id INTEGER NOT NULL,
        central_gene_id INTEGER NOT NULL,
        source_table TEXT NOT NULL,
        source_label TEXT NOT NULL,
        column_value TEXT NOT NULL,
        p REAL NOT NULL,
        fdr REAL NOT NULL,
        effect REAL)"""
    )
    conn.execute(
        f"CREATE INDEX {TESTS_TABLE}_cell "
        f"ON {TESTS_TABLE} (target_gene_id, central_gene_id)"
    )


def _wide_tests(
    conn: sqlite3.Connection, source: PhenotypeSource, src_schema: str, panel: str
) -> list[tuple[int, str, _Test]]:
    """A wide column holds signed −log10(p) already."""
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(source.base_table)
    safe_link = quote_identifier(source.perturbed_link)
    safe_panel = quote_identifier(panel)
    tests: list[tuple[int, str, _Test]] = []
    for column, term in source.term_by_column.items():
        if column not in source.columns:
            continue
        try:
            safe_col = quote_identifier(column)
        except ValueError:
            continue
        for gene, raw in conn.execute(
            f"""SELECT lt.central_gene_id, t.{safe_col}
                  FROM {safe_schema}.{safe_base} t
                  JOIN {safe_schema}.{safe_link} lt ON t.id = lt.id
                 WHERE lt.central_gene_id IN (SELECT id FROM {safe_panel})
                   AND t.{safe_col} IS NOT NULL"""
        ):
            try:
                value = float(raw)
            except (TypeError, ValueError):
                continue
            if not math.isfinite(value):
                continue
            tests.append(
                (
                    gene,
                    term,
                    _Test(
                        10 ** -abs(value),
                        None,
                        value,
                        source.table_name,
                        source.study_label,
                        source.column_labels.get(column, column),
                    ),
                )
            )
    return tests


def _long_tests(
    conn: sqlite3.Connection, source: PhenotypeSource, src_schema: str, panel: str
) -> list[tuple[int, str, _Test]]:
    if not source.phenotype_column or not source.p_col:
        return []
    try:
        safe_pheno_name = sanitize_identifier(source.phenotype_column)
        safe_p_name = sanitize_identifier(source.p_col)
    except ValueError:
        return []
    if safe_pheno_name not in source.columns or safe_p_name not in source.columns:
        return []
    safe_schema = quote_identifier(src_schema)
    safe_base = quote_identifier(source.base_table)
    safe_link = quote_identifier(source.perturbed_link)
    safe_panel = quote_identifier(panel)
    safe_pheno = f'"{safe_pheno_name}"'
    safe_p = f'"{safe_p_name}"'
    fdr = (
        f"t.{quote_identifier(source.fdr_col)}"
        if source.fdr_col and source.fdr_col in source.columns
        else "NULL"
    )
    effect = (
        f"t.{quote_identifier(source.effect_col)}"
        if source.effect_col and source.effect_col in source.columns
        else "NULL"
    )
    tests: list[tuple[int, str, _Test]] = []
    for gene, value, raw_p, raw_fdr, raw_effect in conn.execute(
        f"""SELECT lt.central_gene_id, t.{safe_pheno}, t.{safe_p},
                   {fdr}, {effect}
              FROM {safe_schema}.{safe_base} t
              JOIN {safe_schema}.{safe_link} lt ON t.id = lt.id
             WHERE lt.central_gene_id IN (SELECT id FROM {safe_panel})
               AND t.{safe_p} IS NOT NULL"""
    ):
        term = source.term_by_column.get(str(value))
        if term is None:
            continue
        try:
            p = float(raw_p)
            fdr_val = None if raw_fdr is None else float(raw_fdr)
            effect_val = None if raw_effect is None else float(raw_effect)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(p) or (fdr_val is not None and not math.isfinite(fdr_val)):
            continue
        if effect_val is not None and not math.isfinite(effect_val):
            effect_val = None
        tests.append(
            (
                gene,
                term,
                _Test(
                    p,
                    fdr_val,
                    effect_val,
                    source.table_name,
                    source.study_label,
                    str(value),
                ),
            )
        )
    return tests


def _fill_fdr(tests: list[_Test]) -> None:
    """Benjamini-Hochberg, in place, over tests from one table and term."""
    ordered = sorted(tests, key=lambda t: t.p)
    smallest = 1.0
    for rank in range(len(ordered), 0, -1):
        test = ordered[rank - 1]
        smallest = min(smallest, test.p * len(ordered) / rank)
        test.fdr = smallest


def materialize_phenotype_collated(
    conn: sqlite3.Connection,
    sources: list[PhenotypeSource],
    src_schema: str,
    panel_table: str,
) -> None:
    """Pool phenotype tables into the collated tables, under `COLLATE_GROUP`.

    The collated tables key columns by an integer, so a term takes a negative id:
    gene ids are positive, and ids stay stable because they follow
    `PHENOTYPE_TERMS` order.
    """
    if not sources:
        return
    by_pair: dict[tuple[str, int, str], list[_Test]] = defaultdict(list)
    # A study can span papers, so it is labelled by all of them.
    label_parts: dict[str, set[str]] = defaultdict(set)
    for source in sources:
        label_parts[source.study].add(source.study_label)
        read = _long_tests if source.phenotype_column else _wide_tests
        without_fdr: dict[str, list[_Test]] = defaultdict(list)
        for gene, term, test in read(conn, source, src_schema, panel_table):
            by_pair[(term, gene, source.study)].append(test)
            if test.fdr is None:
                without_fdr[term].append(test)
        for tests in without_fdr.values():
            _fill_fdr(tests)

    labels = {study: " + ".join(sorted(p)) for study, p in label_parts.items()}
    term_ids = {term: -(i + 1) for i, term in enumerate(PHENOTYPE_TERMS)}
    cells: dict[tuple[str, int], list[int]] = defaultdict(lambda: [0, 0, 0, 0])
    contrib = []
    for (term, gene, study), tests in by_pair.items():
        fdrs = [t.fdr for t in tests if t.fdr is not None]
        best = min(tests, key=lambda t: (t.fdr if t.fdr is not None else 1.0, t.p))
        min_fdr = min(fdrs)
        significant = min_fdr < _ALPHA
        signs = {
            t.effect > 0
            for t in tests
            if t.fdr is not None and t.fdr < _ALPHA and t.effect
        }
        cell = cells[(term, gene)]
        cell[1] += 1
        if significant:
            cell[0] += 1
            if len(signs) == 1:
                cell[2 if next(iter(signs)) else 3] += 1
        contrib.append(
            (
                COLLATE_GROUP,
                term_ids[term],
                gene,
                study,
                labels[study],
                ",".join(sorted({t.source_table for t in tests})),
                len(tests),
                min_fdr,
                min(t.p for t in tests),
                None if len(signs) > 1 else best.effect,
                int(significant),
                None,
            )
        )
    if not cells:
        return

    conn.executemany(
        f"INSERT INTO {TESTS_TABLE} VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                term_ids[term],
                gene,
                t.source_table,
                t.source_label,
                t.column,
                t.p,
                t.fdr,
                t.effect,
            )
            for (term, gene, _), tests in by_pair.items()
            for t in tests
        ],
    )
    conn.executemany(
        "INSERT INTO overview_matrix_collated_cells VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
        [
            (COLLATE_GROUP, term_ids[term], gene, k, n, n_up, n_down)
            for (term, gene), (k, n, n_up, n_down) in cells.items()
        ],
    )
    conn.executemany(
        "INSERT INTO overview_matrix_collated_contrib "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        contrib,
    )

    totals: dict[str, list[int]] = defaultdict(lambda: [0, 0, 0])
    for (term, _), (k, n, _, _) in cells.items():
        total = totals[term]
        total[0] += int(k >= 2)
        total[1] += k
        total[2] += n
    studies_by_term: dict[str, set[str]] = defaultdict(set)
    for term, _, study in by_pair:
        studies_by_term[term].add(study)
    ranked = sorted(
        totals, key=lambda t: (-totals[t][0], -totals[t][1], -totals[t][2], t)
    )
    conn.executemany(
        "INSERT INTO overview_matrix_collated_columns VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
            (
                COLLATE_GROUP,
                term_ids[term],
                PHENOTYPE_TERMS[term],
                *totals[term],
                len(studies_by_term[term]),
                rank,
            )
            for rank, term in enumerate(ranked)
        ],
    )
    studies = sorted({study for _, _, study in by_pair})
    conn.execute(
        "INSERT INTO overview_matrix_collated_groups VALUES (?, ?, ?, ?)",
        (
            COLLATE_GROUP,
            GROUP_LABEL,
            json.dumps([{"study": s, "label": labels[s]} for s in studies]),
            len(ranked),
        ),
    )
