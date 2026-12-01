"""Dataset directory resolution and per-dataset ``config.yaml`` inspection.

Unifies environment-driven ``data/datasets`` resolution and lightweight
``config.yaml`` reading shared across ``pull_data``, ``push_data``,
``preprocess_local``, and ``destination_guard``.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

import click
import yaml

logger = logging.getLogger(__name__)


def local_datasets_dir() -> Path:
    """Resolve the local ``data/<table_config_root>`` directory from env vars."""
    data_dir = os.environ.get("SSPSYGENE_DATA_DIR")
    if not data_dir:
        raise click.ClickException(
            "SSPSYGENE_DATA_DIR is not set (see docs/development.md)."
        )
    root = "datasets"
    cfg_json = os.environ.get("SSPSYGENE_CONFIG_JSON")
    if cfg_json and Path(cfg_json).exists():
        try:
            with open(cfg_json, encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                root = str(loaded.get("table_config_root", "datasets"))
        except (json.JSONDecodeError, OSError):
            logger.debug("Ignoring unreadable SSPSYGENE_CONFIG_JSON at %s", cfg_json)
    return Path(data_dir) / root


def read_dataset_yaml(dataset_dir: Path) -> dict[str, Any] | None:
    """Parse ``dataset_dir / 'config.yaml'`` as a dict, or return None if absent/unreadable."""
    cfg = dataset_dir / "config.yaml"
    if not cfg.is_file():
        return None
    try:
        with open(cfg, encoding="utf-8") as f:
            loaded = yaml.safe_load(f)
    except (yaml.YAMLError, OSError):
        return None
    return loaded if isinstance(loaded, dict) else None


def config_deploy_to(dataset_dir: Path) -> list[str] | None:
    """Return the dataset's declared ``deployTo`` list, or None if unreadable."""
    loaded = read_dataset_yaml(dataset_dir)
    if loaded is None:
        return None
    deploy_to = loaded.get("deployTo")
    if not isinstance(deploy_to, list) or not all(
        isinstance(item, str) for item in deploy_to
    ):
        return None
    return list(deploy_to)


def config_in_paths(dataset_dir: Path) -> list[str]:
    """Return every ``in_path`` declared under ``tables`` in ``config.yaml``."""
    loaded = read_dataset_yaml(dataset_dir)
    if loaded is None:
        return []
    tables = loaded.get("tables")
    if not isinstance(tables, list):
        return []
    in_paths: list[str] = []
    for table in tables:
        if isinstance(table, dict) and table.get("in_path"):
            in_paths.append(str(table["in_path"]))
    return in_paths
