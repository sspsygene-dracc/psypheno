import re
from collections.abc import Iterable

import pandas as pd


def normalize_column_name(name: str) -> str:
    result = name.lower()
    result = re.sub(r"[^a-z0-9_]", "_", result)
    result = re.sub(r"_+", "_", result)
    return result


def get_sql_friendly_columns(df: pd.DataFrame) -> list[str]:
    return [normalize_column_name(col) for col in df.columns]


def _validate_normalized_columns(
    raw_cols: list[str],
    norm_cols: list[str],
    *,
    table: str,
    allow_id: bool = False,
) -> None:
    seen: dict[str, str] = {}
    for raw, norm in zip(raw_cols, norm_cols, strict=True):
        if not norm:
            raise ValueError(
                f"table {table}: column {raw!r} normalizes to an empty name"
            )
        if norm[0].isdigit():
            raise ValueError(
                f"table {table}: column {raw!r} normalizes to digit-leading "
                f"identifier {norm!r}"
            )
        if norm in seen:
            raise ValueError(
                f"table {table}: columns {seen[norm]!r} and {raw!r} both "
                f"normalize to {norm!r}"
            )
        seen[norm] = raw
    if not allow_id and "id" in seen:
        raise ValueError(
            f"table {table}: column {seen['id']!r} normalizes to reserved 'id'"
        )


def order_display_columns(
    display_columns: list[str],
    gene_columns: list[str],
    column_order: list[str],
    *,
    table: str,
) -> list[str]:
    """The left-to-right column order the site shows for a table (#240).

    Default: gene columns first, then every other column in file order, so a
    wrangler reorders a table by reordering the TSV its preprocess.py writes.
    `columnOrder` in config.yaml overrides: the listed columns come first, in
    the listed order, and every unlisted column follows in its default position.
    The web renders `display_columns` as stored, so this is the only place the
    order is decided.
    """
    gene_set = set(gene_columns)
    default = [c for c in display_columns if c in gene_set] + [
        c for c in display_columns if c not in gene_set
    ]
    if not column_order:
        return default
    unknown = [c for c in column_order if c not in set(display_columns)]
    if unknown:
        raise ValueError(
            f"table {table}: columnOrder names {unknown}, which are not columns "
            f"of the data file: {display_columns}"
        )
    listed = set(column_order)
    return list(column_order) + [c for c in default if c not in listed]


def normalize_field_labels(
    raw_labels: dict[str, str], context: str, label_kind: str = "fieldLabels"
) -> dict[str, str]:
    normalized: dict[str, str] = {}
    seen_originals: dict[str, str] = {}  # normalized_key -> original_key
    for original_key, value in raw_labels.items():
        norm_key = normalize_column_name(original_key)
        if norm_key in seen_originals and seen_originals[norm_key] != original_key:
            raise ValueError(
                f'Conflicting {label_kind} in {context}: keys "{seen_originals[norm_key]}" and '
                f'"{original_key}" both normalize to "{norm_key}". '
                f"{label_kind} keys are case-insensitive — please remove the duplicate."
            )
        seen_originals[norm_key] = original_key
        normalized[norm_key] = value
    return normalized


def _title_case_token(token: str) -> str:
    """Uppercase the first character of a token, matching the frontend's
    naive `formatColumnHeader` title-casing (`\\b\\w` -> upper)."""
    return token[:1].upper() + token[1:] if token else token


def resolve_column_headers(
    display_columns: Iterable[str],
    column_labels: dict[str, str],
    token_map: dict[str, str],
) -> dict[str, str]:
    """Resolve display headers for column names (psypheno #210).

    For each column:
      - a per-table `column_labels` (whole-column) override wins outright;
      - otherwise the column is split on "_" and each token is replaced via
        `token_map` (the global `columnHeaderTokens` acronym map), with
        unmapped tokens title-cased.

    Only *non-trivial* entries are returned — i.e. columns with a per-table
    override or at least one token replaced by the map. Columns that would
    title-case identically to the frontend fallback are omitted, keeping the
    stored map compact and letting `formatColumnHeader()` handle the common
    case on the client.
    """
    resolved: dict[str, str] = {}
    for col in display_columns:
        override = column_labels.get(col)
        if override is not None:
            resolved[col] = override
            continue
        tokens = col.split("_")
        mapped_any = False
        parts: list[str] = []
        for token in tokens:
            replacement = token_map.get(token)
            if replacement is not None:
                parts.append(replacement)
                mapped_any = True
            else:
                parts.append(_title_case_token(token))
        if mapped_any:
            resolved[col] = " ".join(parts)
    return resolved
