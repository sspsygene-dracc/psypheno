"""Taxonomy, modality, and link-only publication loaders for SQLite."""

from __future__ import annotations

import json
import sqlite3
from typing import Any

from processing.instances import INSTANCE_ORDER
from processing.loaders.data_tables import _tag_columns
from processing.types.link_only_publication import LinkOnlyPublication
from processing.types.table_to_process_config import TableToProcessConfig


def load_link_only_publications(
    conn: sqlite3.Connection, link_only: list[LinkOnlyPublication]
) -> None:
    """One row per link-only dataset (#242): a paper with links, no table.

    Always created, even empty, so every DB built from now on has it. The row
    keeps the dataset's full `deployTo` (normalized to INSTANCE_ORDER, comma
    separated) — the subsetter filters on it and the destination guard checks
    it, the same way `dataset_destinations` scopes the data tables."""
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE link_only_publications (
        dataset TEXT PRIMARY KEY,
        deploy_to TEXT NOT NULL,
        description TEXT,
        links TEXT NOT NULL,
        publication_title TEXT,
        publication_first_author TEXT,
        publication_last_author TEXT,
        publication_author_count INTEGER,
        publication_authors TEXT,
        publication_year INTEGER,
        publication_journal TEXT,
        publication_doi TEXT NOT NULL,
        publication_pmid TEXT,
        publication_sspsygene_grants TEXT,
        model_system TEXT,
        anatomy TEXT,
        anatomy_closure TEXT,
        stage TEXT,
        stage_detail TEXT,
        experiment_type TEXT)"""
    )
    for entry in link_only:
        pub = entry.publication
        cur.execute(
            "INSERT INTO link_only_publications VALUES "
            "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                entry.dataset,
                ",".join(i for i in INSTANCE_ORDER if i in entry.deploy_to),
                entry.description,
                json.dumps([link.to_json_dict() for link in entry.links]),
                pub.title,
                pub.first_author,
                pub.last_author,
                pub.author_count,
                json.dumps(pub.authors) if pub.authors else None,
                pub.year,
                pub.journal,
                pub.doi,
                pub.pmid,
                json.dumps(pub.sspsygene_grants) if pub.sspsygene_grants else None,
                *_tag_columns(entry.tags),
            ),
        )
    conn.commit()


def load_assay_types(conn: sqlite3.Connection, assay_types: dict[str, str]) -> None:
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE assay_types (
        key TEXT PRIMARY KEY,
        label TEXT)"""
    )
    for key, label in assay_types.items():
        cur.execute(
            "INSERT INTO assay_types (key, label) VALUES (?, ?)",
            (key, label),
        )
    conn.commit()


def load_condition_types(
    conn: sqlite3.Connection, condition_types: dict[str, str]
) -> None:
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE condition_types (
        key TEXT PRIMARY KEY,
        label TEXT)"""
    )
    for key, label in condition_types.items():
        cur.execute(
            "INSERT INTO condition_types (key, label) VALUES (?, ?)",
            (key, label),
        )
    conn.commit()


def load_organism_types(
    conn: sqlite3.Connection, organism_types: dict[str, str]
) -> None:
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE organism_types (
        key TEXT PRIMARY KEY,
        label TEXT)"""
    )
    for key, label in organism_types.items():
        cur.execute(
            "INSERT INTO organism_types (key, label) VALUES (?, ?)",
            (key, label),
        )
    conn.commit()


def load_modalities(
    conn: sqlite3.Connection, modalities: list[dict[str, Any]]
) -> None:
    """Write the modality taxonomy for the overview matrix (#211).

    Modalities are the user-facing columns of the perturbed-gene × modality
    overview table (epic #220). Unlike the flat assay/condition/organism label
    maps, each modality carries a list of assay-type keys it maps to plus an
    `always_show` flag, so the table stores that richer shape. `sort_order`
    preserves the display order from globals.yaml (the list index)."""
    cur = conn.cursor()
    cur.execute(
        """CREATE TABLE modalities (
        key TEXT PRIMARY KEY,
        label TEXT,
        assay_types TEXT,
        always_show INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL)"""
    )
    for sort_order, entry in enumerate(modalities):
        cur.execute(
            "INSERT INTO modalities "
            "(key, label, assay_types, always_show, sort_order) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                entry["key"],
                entry["label"],
                json.dumps(entry.get("assayTypes", [])),
                int(entry.get("alwaysShow", False)),
                sort_order,
            ),
        )
    conn.commit()


def validate_assay_keys(
    table_configs: list[TableToProcessConfig],
    assay_types: dict[str, str],
    modalities: list[dict[str, Any]],
) -> None:
    """Every `assay:` a table declares, and every assay a matrix modality maps,
    must be a key of `assayTypes` in globals.yaml. An unknown key would load
    without a label, never reach the matrix, and fall through every assay
    filter — a typo nobody notices. Adding a new experiment type starts with
    adding its key to `assayTypes`."""
    known = set(assay_types)
    problems = [
        f"table {t.table}: assay '{a}'"
        for t in table_configs
        for a in t.assay
        if a not in known
    ] + [
        f"modality {m.get('key')}: assayTypes entry '{a}'"
        for m in modalities
        for a in m.get("assayTypes", []) or []
        if a not in known
    ]
    if problems:
        raise ValueError(
            "Unknown assay type(s), not defined under assayTypes in "
            "data/datasets/globals.yaml:\n  "
            + "\n  ".join(problems)
            + f"\nKnown assay types: {sorted(known)}"
        )
