"""Overview-matrix constants, DDL schema, info metadata, and shared SQL helpers."""

from __future__ import annotations

import json
import math
import sqlite3
from datetime import datetime, timezone

from processing.build_info import read_build_uuid
from processing.overview_collated import COLLATED_TABLES, create_collated_schema
from processing.overview_phenotypes import TESTS_TABLE, create_phenotype_schema
from processing.sql_utils import quote_identifier, sanitize_identifier
from processing.types.link_spec import parse_link_specs
from processing.types.table_to_process_config import normalize_column_name

SCHEMA_VERSION = "9"

# -log10(p) clamp for neglog_* heatmap cells. The lower bound keeps every present
# cell visible against "no data"; the upper bound stops a single p ~ 1e-49 row
# (they exist) from owning the whole color ramp. This is the *storage* range: each
# frontend scale in web/lib/matrix-color-scales.ts carries its own display domain,
# which may be narrower (neglog_q is [1, 2]) and re-clamps at render time.
NEG_LOG_P_MIN = 1.0
NEG_LOG_P_MAX = 20.0

# Metrics whose cell value is -log10(min significance) rather than a raw column
# value. For these the materializer transforms + clamps; the effect metrics
# (signed_neglog_p, activity_ratio) store the aggregated raw value verbatim.
NEGLOG_METRICS = frozenset({"neglog_p", "neglog_q"})

# Response-side key prefix for a modality's sub-columns, e.g. `expr:<table>:SHANK3`.
# Stored in the DB so the web API doesn't hardcode it; unknown modalities fall
# back to their own key.
COLUMN_PREFIXES = {
    "expression": "expr",
    "perturb_seq": "ps",
    "perturb_fish": "pf",
    "behavior": "beh",
}

# A gene-target column is kept only if it is FDR-significant across at least this
# many distinct perturbed-side groups. Fixed floor — the API/UI tunes *how many*
# columns per dataset to show, not this bar. Phenotype axes ignore it (few cols).
ELIGIBILITY_MIN_GROUPS = 2

# Only the top-M most-convergent columns per (modality, source table) are
# materialized. M is the largest "columns per dataset" the UI offers.
MATERIALIZE_TOP_M = 200

# Significance bar for the per-readout counts. The p-value axis has a real FDR
# to test; the wide axis only carries a signed -log10(nominal p), so it tests
# |value| against -log10(0.05). The two are NOT the same quantity, which is why
# each summary column records which rule produced its count (`sig_rule`) and the
# frontend words the popover from it rather than saying "significant" flatly.
SIG_ALPHA = 0.05
SIG_RULE_FDR = "fdr<0.05"
SIG_RULE_NOMINAL_P = "nominal_p<0.05"
SIGNED_NEGLOG_P_SIG = -math.log10(SIG_ALPHA)  # 1.301
SHARED_MIN_VALUES = 3
SHARED_MIN_FRACTION = 0.25

# TEMP table holding the central genes allowed to be matrix rows. Every
# perturbed-gene read in this package goes through it, so there is exactly one
# place the row axis is decided. Populated by `create_panel_filter` with the
# SSPsyGene consortium panel (minus controls), or — when no panel is supplied —
# with every non-control gene, which reproduces the pre-#228 behaviour.
PANEL_TABLE = "matrix_panel_gene"

TABLES = (
    "overview_matrix_genes",
    "overview_matrix_expansions",
    "overview_matrix_expanded_columns",
    "overview_matrix_expanded_cells",
    "overview_matrix_summary_columns",
    "overview_matrix_summary_cells",
    "overview_matrix_inferred_cells",
    "overview_matrix_shared_cells",
    "overview_matrix_condition_columns",
    "overview_matrix_condition_cells",
    *COLLATED_TABLES,
    TESTS_TABLE,
    "overview_matrix_info",
)


def create_schema(conn: sqlite3.Connection) -> None:
    """Create (replacing any previous) overview_matrix_* tables in ``conn``."""
    for table in TABLES:
        conn.execute(f"DROP TABLE IF EXISTS {table}")
    conn.execute(
        """CREATE TABLE overview_matrix_genes (
        central_gene_id INTEGER PRIMARY KEY,
        human_symbol TEXT)"""
    )
    conn.execute(
        """CREATE TABLE overview_matrix_expansions (
        modality_key TEXT PRIMARY KEY,
        column_prefix TEXT NOT NULL,
        source_tables TEXT NOT NULL,
        n_columns_total INTEGER NOT NULL)"""
    )
    # An expanded modality can fan out several source datasets (perturb-seq has
    # several; behavior has three with different metrics); `source_table` keeps
    # columns from different datasets distinct and lets the API group + label
    # them by dataset. `metric` names the color scale, `column_is_gene` drives
    # whether the column header links to a target-gene search.
    conn.execute(
        """CREATE TABLE overview_matrix_expanded_columns (
        modality_key TEXT NOT NULL,
        source_table TEXT NOT NULL,
        source_label TEXT,
        column_value TEXT NOT NULL,
        n_sig_groups INTEGER NOT NULL,
        min_p REAL NOT NULL,
        sort_rank INTEGER NOT NULL,
        metric TEXT NOT NULL,
        metric_domain TEXT,
        column_is_gene INTEGER NOT NULL,
        PRIMARY KEY (modality_key, source_table, column_value)) WITHOUT ROWID"""
    )
    # Clustered by column, not by gene: the read path selects a set of qualifying
    # columns and wants every gene's value for each, so a column-major key turns
    # the whole fetch into one contiguous range scan per column.
    conn.execute(
        """CREATE TABLE overview_matrix_expanded_cells (
        modality_key TEXT NOT NULL,
        source_table TEXT NOT NULL,
        column_value TEXT NOT NULL,
        central_gene_id INTEGER NOT NULL,
        value REAL NOT NULL,
        PRIMARY KEY (modality_key, source_table, column_value, central_gene_id))
        WITHOUT ROWID"""
    )
    # The per-dataset summary column (#234). Self-sufficient on purpose: it
    # carries `modality_key` + `column_prefix` rather than joining
    # `overview_matrix_expansions`, because a dataset whose readouts all fail the
    # convergence floor contributes no expanded columns and so never gets an
    # expansions row — but it still has a perfectly good breadth summary.
    conn.execute(
        """CREATE TABLE overview_matrix_summary_columns (
        source_table TEXT PRIMARY KEY,
        modality_key TEXT NOT NULL,
        column_prefix TEXT NOT NULL,
        source_label TEXT,
        base_metric TEXT NOT NULL,
        sig_rule TEXT NOT NULL,
        n_readouts_total INTEGER NOT NULL) WITHOUT ROWID"""
    )
    # `n_sig` is stored raw, not pre-scaled: the API applies log10(1 + n_sig) at
    # read time, so the color scale can be retuned without a rebuild.
    conn.execute(
        """CREATE TABLE overview_matrix_summary_cells (
        source_table TEXT NOT NULL,
        central_gene_id INTEGER NOT NULL,
        n_sig INTEGER NOT NULL,
        n_measured INTEGER NOT NULL,
        best_value REAL NOT NULL,
        n_inferred INTEGER NOT NULL DEFAULT 0,
        inferred_basis TEXT,
        PRIMARY KEY (source_table, central_gene_id)) WITHOUT ROWID"""
    )
    # Single-gene studies with several conditions (genotypes × time points,
    # declared via `overview_matrix_condition_columns`): one compact column per
    # condition, counting the readouts significant in it — the study reads as a
    # small block instead of one column per readout gene.
    conn.execute(
        """CREATE TABLE overview_matrix_condition_columns (
        source_table TEXT NOT NULL,
        condition TEXT NOT NULL,
        label TEXT NOT NULL,
        sort_rank INTEGER NOT NULL,
        n_readouts_total INTEGER NOT NULL,
        PRIMARY KEY (source_table, condition)) WITHOUT ROWID"""
    )
    conn.execute(
        """CREATE TABLE overview_matrix_condition_cells (
        source_table TEXT NOT NULL,
        condition TEXT NOT NULL,
        central_gene_id INTEGER NOT NULL,
        n_sig INTEGER NOT NULL,
        n_measured INTEGER NOT NULL,
        PRIMARY KEY (source_table, condition, central_gene_id)) WITHOUT ROWID"""
    )
    # "Tested, not significant" cells *inferred* for significant-only tables
    # (see `infer_measured_readouts`). Kept apart from the expanded cells: they
    # carry no value — the source never published one — and every existing
    # reader of expanded_cells keeps meaning "reported". `basis` is "screen"
    # (the perturbation has reported rows in that context) or "library" (it is
    # only on the paper's perturbation list — a weaker assumption).
    conn.execute(
        """CREATE TABLE overview_matrix_inferred_cells (
        modality_key TEXT NOT NULL,
        source_table TEXT NOT NULL,
        column_value TEXT NOT NULL,
        central_gene_id INTEGER NOT NULL,
        basis TEXT NOT NULL,
        PRIMARY KEY (modality_key, source_table, column_value, central_gene_id))
        WITHOUT ROWID"""
    )
    # Phenotype cells whose values also appear in another table for the same gene:
    # the same measurement published twice (see `materialize_shared_cells`).
    conn.execute(
        """CREATE TABLE overview_matrix_shared_cells (
        modality_key TEXT NOT NULL,
        source_table TEXT NOT NULL,
        column_value TEXT NOT NULL,
        central_gene_id INTEGER NOT NULL,
        shared_with_table TEXT NOT NULL,
        shared_with_label TEXT NOT NULL,
        PRIMARY KEY (modality_key, source_table, column_value, central_gene_id,
                     shared_with_table))
        WITHOUT ROWID"""
    )
    create_collated_schema(conn)
    create_phenotype_schema(conn)
    conn.execute(
        """CREATE TABLE overview_matrix_info (
        key TEXT PRIMARY KEY,
        value TEXT)"""
    )


def write_info(
    conn: sqlite3.Connection,
    min_groups: int,
    expanded_source_tables: list[str],
    panel_gene_ids: set[int] | None = None,
    src_schema: str = "main",
    scope: str = "prod",
) -> None:
    """Write ``overview_matrix_info`` provenance and build parameters."""
    rows = [
        ("schema_version", SCHEMA_VERSION),
        # "prod": prod-labelled inputs only, copied to every instance. "all":
        # dev's preview including dev/int-only tables (#241).
        ("destination_scope", scope),
        ("built_at", datetime.now(timezone.utc).isoformat()),
        ("min_groups_floor", str(min_groups)),
        ("materialize_top_m", str(MATERIALIZE_TOP_M)),
        ("expanded_source_tables", json.dumps(expanded_source_tables)),
        # Whether the row axis was restricted to the consortium panel (#228),
        # so a reader can tell an unfiltered build from a filtered one.
        ("sspsygene_panel_filtered", "1" if panel_gene_ids is not None else "0"),
        (
            "sspsygene_panel_gene_count",
            str(len(panel_gene_ids)) if panel_gene_ids is not None else "",
        ),
    ]
    # Identity of the main DB this matrix was computed from (#225), so the web
    # app can tell a stale overview DB from a current one — and so a *copied*
    # overview DB still matches, which a file (mtime, size) fingerprint could
    # not. Absent for source DBs predating #225.
    source_uuid = read_build_uuid(conn, src_schema)
    if source_uuid is not None:
        rows.append(("source_build_uuid", source_uuid))
    conn.executemany(
        "INSERT INTO overview_matrix_info (key, value) VALUES (?, ?)", rows
    )


def study_label(
    medium_label: str | None, short_label: str | None, table_name: str
) -> str:
    """Short study name: the "Author Year" head of the table's medium label."""
    return (medium_label or "").split(" - ")[0].strip() or short_label or table_name


def split_columns(raw: str | None) -> list[str]:
    """Split a comma-separated column list, dropping unusable identifiers."""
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


def table_columns(conn: sqlite3.Connection, table: str, src_schema: str) -> set[str]:
    """Return the set of column names for ``src_schema.table``."""
    safe_schema = quote_identifier(src_schema)
    safe_table = quote_identifier(table)
    return {
        row[1] for row in conn.execute(f"PRAGMA {safe_schema}.table_info({safe_table})")
    }


def resolve_source_columns(
    link_tables_raw: str | None, columns: set[str]
) -> dict[str, str | None]:
    """Read the target / perturbed source columns out of the link-table spec."""
    source_columns: dict[str, str | None] = {"target": None, "perturbed": None}
    for spec in parse_link_specs(link_tables_raw):
        candidate = normalize_column_name(spec.column)
        try:
            safe_candidate = sanitize_identifier(candidate)
        except ValueError:
            continue
        if spec.direction in source_columns and safe_candidate in columns:
            source_columns[spec.direction] = safe_candidate
    return source_columns


def neg_log_p(p: float) -> float:
    """-log10(p), clamped to [1, 20]. p <= 0 (underflow) maps to the top."""
    if not math.isfinite(p):
        raise ValueError(f"Non-finite p-value: {p!r}")
    if p <= 0:
        return NEG_LOG_P_MAX
    return round(min(max(-math.log10(p), NEG_LOG_P_MIN), NEG_LOG_P_MAX), 3)
