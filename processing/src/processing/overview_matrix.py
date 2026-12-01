"""Facade for overview-matrix materialization (implementation in ``processing.overview``)."""

from processing.overview.inference import infer_measured_readouts
from processing.overview.panel import (
    group_to_genes as _group_to_genes,
)
from processing.overview.panel import (
    load_panel_symbols,
    resolve_panel_gene_ids,
)
from processing.overview.runner import materialize_overview_matrix, run_overview_matrix
from processing.overview.schema import (
    ELIGIBILITY_MIN_GROUPS,
    MATERIALIZE_TOP_M,
    NEG_LOG_P_MAX,
    NEG_LOG_P_MIN,
    SCHEMA_VERSION,
    SIG_ALPHA,
    SIG_RULE_FDR,
    SIG_RULE_NOMINAL_P,
)
from processing.overview.schema import (
    neg_log_p as _neg_log_p,
)
from processing.overview.schema import (
    resolve_source_columns as _resolve_source_columns,
)
from processing.overview.shared_cells import materialize_shared_cells

__all__ = [
    "ELIGIBILITY_MIN_GROUPS",
    "MATERIALIZE_TOP_M",
    "NEG_LOG_P_MAX",
    "NEG_LOG_P_MIN",
    "SCHEMA_VERSION",
    "SIG_ALPHA",
    "SIG_RULE_FDR",
    "SIG_RULE_NOMINAL_P",
    "_group_to_genes",
    "_neg_log_p",
    "_resolve_source_columns",
    "infer_measured_readouts",
    "load_panel_symbols",
    "materialize_overview_matrix",
    "materialize_shared_cells",
    "resolve_panel_gene_ids",
    "run_overview_matrix",
]
