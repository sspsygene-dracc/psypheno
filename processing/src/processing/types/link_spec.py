"""Canonical parser for ``data_tables.link_tables`` specs.

Format: comma-separated entries of ``column:link_table_name:direction``, where
``direction`` is typically ``"target"`` or ``"perturbed"``.
"""

from __future__ import annotations

from dataclasses import dataclass

from processing.sql_utils import sanitize_identifier

VALID_LINK_DIRECTIONS = ("target", "perturbed")


@dataclass(frozen=True)
class LinkSpec:
    """One parsed ``column:link_table:direction`` entry."""

    column: str
    link_table: str
    direction: str


def parse_link_specs(link_tables_raw: str | None) -> list[LinkSpec]:
    """Parse ``link_tables_raw`` into ordered ``LinkSpec`` entries.

    Skips empty entries and malformed entries with fewer than 3 colon-separated
    parts, stripping surrounding whitespace on entries and parts.
    """
    if not link_tables_raw:
        return []
    specs: list[LinkSpec] = []
    for entry in link_tables_raw.split(","):
        entry = entry.strip()
        if not entry:
            continue
        parts = [p.strip() for p in entry.split(":")]
        if len(parts) < 3:
            continue
        specs.append(
            LinkSpec(column=parts[0], link_table=parts[1], direction=parts[2])
        )
    return specs


def parse_link_tables_for_direction(
    link_tables_raw: str | None, direction: str
) -> list[str]:
    """Return sanitized link-table names matching *direction* (``target`` or ``perturbed``)."""
    if direction not in VALID_LINK_DIRECTIONS:
        raise ValueError(
            f"direction must be 'target' or 'perturbed', got {direction!r}"
        )
    return [
        sanitize_identifier(spec.link_table)
        for spec in parse_link_specs(link_tables_raw)
        if spec.direction == direction
    ]


def all_link_table_names(link_tables_raw: str | None) -> list[str]:
    """Return sanitized link-table names for every valid spec in *link_tables_raw*."""
    return [
        sanitize_identifier(spec.link_table)
        for spec in parse_link_specs(link_tables_raw)
    ]


def target_link_for(link_tables_raw: str | None) -> str | None:
    """Return the first sanitized ``target`` link table in *link_tables_raw*, or None."""
    links = parse_link_tables_for_direction(link_tables_raw, "target")
    return links[0] if links else None
