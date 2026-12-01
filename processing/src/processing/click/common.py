"""Shared Click CLI root group and environment logging helpers."""

from __future__ import annotations

import logging
import os
import shutil
import sys
from pathlib import Path

import click

from processing.click.full_help_group import FullHelpGroup


@click.group(
    cls=FullHelpGroup,
    context_settings={"max_content_width": shutil.get_terminal_size().columns - 10},
)
@click.option(
    "--log-level",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"]),
    default="INFO",
)
@click.option("--log-file", type=str, default=None)
def cli(
    log_level: str,
    log_file: str | None,
) -> None:
    """SSPsyGene Website Data Processing"""
    # Plain-message format keeps the INFO chatter readable; WARNINGs and
    # ERRORs are styled inline by the call site (click.style) so the
    # absence of a level prefix doesn't lose them visually.
    fmt = "%(message)s"
    if log_file:
        logging.basicConfig(filename=log_file, level=log_level, format=fmt)
    else:
        logging.basicConfig(level=log_level, stream=sys.stdout, format=fmt)


def echo_sspsygene_env(label: str) -> None:
    """Print the SSPSYGENE_* environment variables that steer DB reads/writes,
    so operators always know exactly which paths a command is working with.
    Called at the start and end of every DB-touching command. Never raises —
    an unset variable is shown as "(unset)" (the command itself errors later
    with a clear message if the variable is actually required)."""
    names = (
        "SSPSYGENE_DATA_DIR",
        "SSPSYGENE_CONFIG_JSON",
        "SSPSYGENE_DATA_DB",
        "SSPSYGENE_EXPORTS_DIR",
        "SSPSYGENE_META_DB",
        "SSPSYGENE_OVERVIEW_DB",
    )
    # Suffixes for the sibling-DB defaults shown when the override is unset.
    sibling_suffixes = {
        "SSPSYGENE_META_DB": "-meta",
        "SSPSYGENE_OVERVIEW_DB": "-overview",
    }
    click.secho(f"── SSPSYGENE environment ({label}) ──", fg="cyan")
    for name in names:
        value = os.environ.get(name)
        if value:
            click.secho(f"  {name}={value}", fg="cyan")
        elif name == "SSPSYGENE_EXPORTS_DIR":
            data_db = os.environ.get("SSPSYGENE_DATA_DB")
            if data_db:
                default_exports = Path(data_db).parent / "exports"
                click.secho(f"  {name}=(unset → {default_exports})", fg="cyan")
            else:
                click.secho(f"  {name}=(unset)", fg="cyan")
        elif name in sibling_suffixes:
            # No override — this DB defaults to a sibling of the dataset DB;
            # show the resolved path so it isn't a mystery.
            data_db = os.environ.get("SSPSYGENE_DATA_DB")
            if data_db:
                sibling = Path(data_db)
                sibling = sibling.with_name(
                    f"{sibling.stem}{sibling_suffixes[name]}{sibling.suffix}"
                )
                click.secho(f"  {name}=(unset → {sibling})", fg="cyan")
            else:
                click.secho(f"  {name}=(unset)", fg="cyan")
        else:
            click.secho(f"  {name}=(unset)", fg="yellow")


_echo_sspsygene_env = echo_sspsygene_env
