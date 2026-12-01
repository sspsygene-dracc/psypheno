from typing import TYPE_CHECKING, Any, Literal, cast

import pandas as pd

from processing.types.column_utils import (
    _validate_normalized_columns,
    get_sql_friendly_columns,
    normalize_column_name,
    order_display_columns,
)
from processing.types.data_load_result import DataLoadResult
from processing.types.gene_mapping import GeneMapping
from processing.types.link_table import LinkTable

if TYPE_CHECKING:
    from processing.central_gene_table import CentralGeneTable
    from processing.types.dataset_schema import TableToProcessConfig

_PER_GROUP_ROW_CAP = 200


def _filter_to_test_genes(
    *,
    data: pd.DataFrame,
    gene_mappings: list[GeneMapping],
    allowed_central_gene_ids: set[int],
    central_gene_table: "CentralGeneTable | None" = None,
) -> pd.DataFrame:
    """Restrict a dataset to rows whose gene-keyed columns hit the fixture.

    Two stages:
      1. Filter rows where EVERY column in `gene_mappings` carries a value
         resolving to a central_gene in `allowed_central_gene_ids` (AND
         semantics — for pair tables this means both ends are interesting;
         for single-direction tables it reduces to the one column).
      2. Cap each unique gene-key combination to `_PER_GROUP_ROW_CAP` rows,
         so a single perturbation × target pair (or a single gene's
         per-cell-type repeats) can't bloat the test build.

    Filtering runs before `resolve_to_central_gene_table` so we never
    create `manually_added=1` central_gene stubs from rows that get thrown
    away.
    """
    if central_gene_table is None:
        # Local import: central_gene_table imports config, which imports
        # dataset_schema — top-level import would cycle.
        from processing.central_gene_table import get_central_gene_table

        central_gene_table = get_central_gene_table()

    keep_mask = pd.Series(True, index=data.index)
    group_cols: list[str] = []
    for gm in gene_mappings:
        # Constant (implicit) mappings have no source column and apply to every
        # row, so they never constrain the test-fixture filter.
        if gm.column_name is None:
            continue
        species_map = central_gene_table.get_species_map(species=gm.species)
        allowed_strs = {
            key
            for key, entries in species_map.items()
            if any(entry.row_id in allowed_central_gene_ids for entry in entries)
        }
        col = data[gm.column_name]
        if gm.multi_gene_separator:
            sep = gm.multi_gene_separator
            col_match = col.astype("string").apply(
                lambda s, _sep=sep, _allowed=allowed_strs: pd.notna(s)  # type: ignore
                and any(g.strip() in _allowed for g in str(s).split(_sep))  # type: ignore
            )
        else:
            col_match = col.isin(allowed_strs)  # type: ignore
        keep_mask &= col_match.fillna(False)
        group_cols.append(gm.column_name)
    filtered = data[keep_mask]
    if group_cols:
        filtered = filtered.groupby(
            group_cols,
            dropna=False,
            as_index=False,
            group_keys=False,
            sort=False,
        ).head(_PER_GROUP_ROW_CAP)
    return cast(pd.DataFrame, filtered.reset_index(drop=True))


def load_table_data(
    config: "TableToProcessConfig",
    *,
    test_central_gene_ids: set[int] | None = None,
    central_gene_table: "CentralGeneTable | None" = None,
) -> DataLoadResult:
    conversion_dict: dict[str, Any] = {
        "convert_string": True,
        "convert_integer": False,
        "convert_boolean": False,
        "convert_floating": False,
    }
    gene_column_dtypes: Any = {
        gene_mapping.column_name: "object"
        for gene_mapping in config.gene_mappings
        if gene_mapping.column_name is not None
    }
    if not config.in_path.exists():
        # pandas would raise a bare FileNotFoundError from six frames down
        # a traceback. Data files are gitignored, so "the file isn't there"
        # is the expected state of a fresh checkout, not a corrupt one —
        # say which dataset is affected and how to get the file.
        dataset_dir = config.in_path.parent
        raise FileNotFoundError(
            f"Input file for table '{config.table}' not found: "
            f"{config.in_path}\n"
            f"  Dataset data files (raw downloads and cleaned outputs) are "
            f"gitignored, so a fresh checkout or a `git pull` won't have "
            f"them. To get this one:\n"
            f"      sspsygene pull-data --dataset {dataset_dir.name}\n"
            f"  If it's a cleaned output that no instance has yet, "
            f"regenerate it instead:\n"
            f"      sspsygene preprocess --dataset {dataset_dir.name}"
        )
    data = pd.read_csv(
        config.in_path, sep=config.separator, dtype=gene_column_dtypes
    ).convert_dtypes(**conversion_dict)
    assert "id" not in data.columns, "id column already exists in data"
    # add id column:
    display_columns = get_sql_friendly_columns(data)
    _validate_normalized_columns(
        [str(c) for c in data.columns], display_columns, table=config.table
    )
    # Checked before gene resolution so a typo fails fast and cheaply.
    anatomy_column = config.tags.anatomy_column
    if anatomy_column and anatomy_column not in display_columns:
        raise ValueError(
            f"table {config.table}: anatomy_column '{anatomy_column}' "
            f"not found in data columns: {sorted(display_columns)}"
        )
    data["id"] = list(range(len(data)))
    if test_central_gene_ids is not None and config.gene_mappings:
        data = _filter_to_test_genes(
            data=data,
            gene_mappings=config.gene_mappings,
            allowed_central_gene_ids=test_central_gene_ids,
            central_gene_table=central_gene_table,
        )
    species_list: list[Literal["human", "mouse", "zebrafish"]] = []
    gene_columns: list[str] = []
    link_tables: list[LinkTable] = []
    for conversion in config.gene_mappings:
        # Constant (implicit) mappings contribute no display gene column.
        if not conversion.multi_gene_separator and conversion.column_name is not None:
            gene_columns.append(normalize_column_name(conversion.column_name))
        species_list.append(conversion.species)
        link_table = conversion.resolve_to_central_gene_table(
            primary_table_name=config.table,
            data=data,
            in_path=config.in_path,
            central_gene_table=central_gene_table,
        )
        link_tables.append(link_table)
    species_set: set[Literal["human", "mouse", "zebrafish"]] = set(species_list)
    assert (
        len(species_set) == 1
    ), "No or multiple species in the same table: " + str(species_list)
    species = species_set.pop()
    display_columns = order_display_columns(
        display_columns, gene_columns, config.column_order, table=config.table
    )
    final_cols = get_sql_friendly_columns(data)
    _validate_normalized_columns(
        [str(c) for c in data.columns],
        final_cols,
        table=config.table,
        allow_id=True,
    )
    data.columns = final_cols
    # Validate pvalue/fdr columns exist (may be comma-separated list)
    col_set = set(data.columns)
    if config.pvalue_column:
        for pc in config.pvalue_column.split(","):
            if pc not in col_set:
                raise ValueError(
                    f"table {config.table}: pvalue_column '{pc}' "
                    f"not found in data columns: {sorted(col_set)}"
                )
    if config.fdr_column:
        for fc in config.fdr_column.split(","):
            if fc not in col_set:
                raise ValueError(
                    f"table {config.table}: fdr_column '{fc}' "
                    f"not found in data columns: {sorted(col_set)}"
                )
    if config.effect_column and config.effect_column not in col_set:
        raise ValueError(
            f"table {config.table}: effect_column '{config.effect_column}' "
            f"not found in data columns: {sorted(col_set)}"
        )
    scalar_columns: list[str] = [
        x
        for x in display_columns
        if data[x].dtype == "float64" and x not in set(gene_columns) and x != "id"
    ]
    return DataLoadResult(
        data=data,
        gene_columns=gene_columns,
        gene_species=species,
        display_columns=display_columns,
        scalar_columns=scalar_columns,
        link_tables=link_tables,
    )
