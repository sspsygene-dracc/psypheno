import re

_IDENTIFIER_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)


def sanitize_identifier(name: str) -> str:
    """Validate that a string is safe to use as a SQL identifier.

    Requires a leading ASCII letter or underscore followed by ASCII
    alphanumerics or underscores. Raises ValueError otherwise.
    """
    if not isinstance(name, str) or not _IDENTIFIER_RE.fullmatch(name):
        raise ValueError(f"Invalid SQL identifier: {name}")
    return name


def quote_identifier(name: str) -> str:
    """Validate and double-quote a SQL identifier."""
    return f'"{sanitize_identifier(name)}"'


def finite_numeric_sql(col_sql: str) -> str:
    """SQL expression keeping only finite numeric values; others evaluate to NULL."""
    return (
        f"CASE WHEN typeof({col_sql}) IN ('integer', 'real') "
        f"AND {col_sql} = {col_sql} AND {col_sql} != 1e999 AND {col_sql} != -1e999 "
        f"THEN {col_sql} END"
    )
