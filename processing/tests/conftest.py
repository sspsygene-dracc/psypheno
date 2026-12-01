"""Test-wide pytest fixtures."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Iterator

import pytest


@pytest.fixture(autouse=True)
def _isolate_r_cache(  # type: ignore
    tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Point SSPSYGENE_R_CACHE_DIR at a per-session tmp dir.

    Without this, tests that mock the R subprocess and let the real
    `r_cache.store` write into the developer's `processing/r-cache/`
    pollute that directory and cross-contaminate other tests.
    """
    if "SSPSYGENE_R_CACHE_DIR" not in os.environ:
        monkeypatch.setenv(
            "SSPSYGENE_R_CACHE_DIR",
            str(tmp_path_factory.mktemp("r-cache")),
        )


@pytest.fixture(autouse=True)
def _reset_r_prep() -> Iterator[None]:
    """Clear r_runner's per-run R-readiness memo around every test.

    `prepare_r()` memoizes the resolve/install check so a run's parallel R jobs
    don't each re-attempt it. In production `run()` resets it per run, but tests
    that call `call_r_combine` directly (or patch `_resolve_rscript` /
    `_ensure_r_packages`) would otherwise see a stale cached result from an
    earlier test and have their patches ignored.
    """
    from processing.combined_pvalues import r_runner

    r_runner.reset_r_prep()
    yield
    r_runner.reset_r_prep()


# Files the central_gene_table builder reads from data/homology/.
_REQUIRED_HOMOLOGY_FILES = (
    "hgnc_complete_set.txt",
    "MGI_EntrezGene.rpt",
    "HGNC_AllianceHomology.rpt",
)

_FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"


def _resolve_real_homology_dir() -> Path:
    """Locate the real `data/homology/` directory.

    Order: (1) `$SSPSYGENE_TEST_HOMOLOGY_DIR`, (2) `<repo-root>/data/homology/`
    discovered by walking up from this file. Hard-fails if neither has the
    required files — a silent skip would mask the integration test.
    """
    env = os.environ.get("SSPSYGENE_TEST_HOMOLOGY_DIR")
    if env:
        candidate = Path(env)
        _check_homology_dir(candidate, source=f"$SSPSYGENE_TEST_HOMOLOGY_DIR ({env})")
        return candidate

    here = Path(__file__).resolve()
    for parent in here.parents:
        candidate = parent / "data" / "homology"
        if all((candidate / name).exists() for name in _REQUIRED_HOMOLOGY_FILES):
            return candidate

    raise pytest.UsageError(
        "Could not find data/homology/. Set $SSPSYGENE_TEST_HOMOLOGY_DIR to "
        "an absolute path containing "
        f"{', '.join(_REQUIRED_HOMOLOGY_FILES)} (e.g. "
        "<main-checkout>/data/homology) before running tests "
        "from a worktree."
    )


def _check_homology_dir(path: Path, *, source: str) -> None:
    missing = [
        name for name in _REQUIRED_HOMOLOGY_FILES if not (path / name).exists()
    ]
    if missing:
        raise pytest.UsageError(
            f"Homology dir from {source} is missing required files: "
            f"{', '.join(missing)}"
        )


@pytest.fixture(scope="session")
def real_homology_dir() -> Path:
    """The real data/homology/ directory used by the integration tests."""
    return _resolve_real_homology_dir()


@pytest.fixture(scope="session")
def mini_data_root(
    tmp_path_factory: pytest.TempPathFactory, real_homology_dir: Path
) -> Path:
    """Session-scoped data root layout consumed by sq_load.

    Layout:
        <root>/homology/{hgnc_complete_set.txt,...}   # symlinks to real files
        <root>/datasets/globals.yaml                   # copy
        <root>/datasets/mini_perturb/                  # copy (deployTo: dev, prod)
        <root>/datasets/mini_embargoed/                # copy (deployTo: dev)
        <root>/db/                                     # empty; sq_load writes here
        <root>/side-config.json                        # written from template

    The two datasets differ in `deployTo` on purpose (#225): mini_perturb is
    prod-promotable, mini_embargoed is dev-only, so a build of this root
    exercises subsetting, and the destination guard has a real non-member to
    scan for.

    Returns the root path. Tests get an `SSPSYGENE_DATA_DIR` env var pointing
    here via the per-test `mini_fixture`.
    """
    root = tmp_path_factory.mktemp("sspsygene-mini-data-root")
    homology_dir = root / "homology"
    homology_dir.mkdir()
    for name in _REQUIRED_HOMOLOGY_FILES:
        (homology_dir / name).symlink_to(real_homology_dir / name)

    datasets_dir = root / "datasets"
    datasets_dir.mkdir()
    fixture_root = _FIXTURES_DIR / "mini-dataset"
    shutil.copy2(fixture_root / "globals.yaml", datasets_dir / "globals.yaml")
    for dataset_name in ("mini_perturb", "mini_embargoed"):
        shutil.copytree(
            fixture_root / dataset_name, datasets_dir / dataset_name
        )

    (root / "db").mkdir()

    # The SSPsyGene consortium panel, at the same path production reads it from
    # (`config.sspsygene_gene_list`). The overview matrix restricts its rows to
    # these genes (#228), so the fixture's three perturbed genes must be listed
    # or the matrix comes out empty.
    (root / "sspsygene_genes.txt").write_text(
        "# Mini fixture panel — the perturbed genes of mini_perturb.\nFOXG1\nTBR1\nTCF4\n"
    )

    # Write a side config from the template (paths in the template are
    # already relative to SSPSYGENE_DATA_DIR, so no substitution is needed).
    template = json.loads(
        (_FIXTURES_DIR / "side-config-template.json").read_text()
    )
    (root / "side-config.json").write_text(json.dumps(template, indent=2))

    return root


def _reset_module_caches() -> None:
    """Clear caches that close over `SSPSYGENE_DATA_DIR` / `SSPSYGENE_CONFIG_JSON`."""
    from processing import config as _config
    import processing.central_gene_table as _cgt

    _config.get_sspsygene_config.cache_clear()
    _cgt._CENTRAL_GENE_TABLE = None


@pytest.fixture
def mini_fixture(
    monkeypatch: pytest.MonkeyPatch, mini_data_root: Path
) -> Iterator[Path]:
    """Per-test fixture that points env vars at the session mini data root.

    Clears `get_sspsygene_config`'s lru_cache and the
    `central_gene_table._CENTRAL_GENE_TABLE` module global before and after
    the test so each test sees a fresh build keyed off the env vars.

    Yields the data root path (the parent of `db/`, `homology/`, `datasets/`).
    """
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(mini_data_root))
    monkeypatch.setenv(
        "SSPSYGENE_CONFIG_JSON", str(mini_data_root / "side-config.json")
    )
    # The dataset DB path is resolved solely from SSPSYGENE_DATA_DB (there is
    # no config.json fallback anymore); the meta DB defaults to its -meta
    # sibling. Point them at the fixture's db/ dir.
    monkeypatch.setenv(
        "SSPSYGENE_DATA_DB", str(mini_data_root / "db" / "mini.db")
    )

    # The session-scoped mini_data_root is reused across tests — wipe any
    # built DBs from prior tests so each invocation starts from an empty db/.
    db_dir = mini_data_root / "db"
    for entry in db_dir.iterdir():
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink()

    _reset_module_caches()
    try:
        yield mini_data_root
    finally:
        _reset_module_caches()


@pytest.fixture(autouse=True)
def _dataset_tags_optional_in_fixtures(monkeypatch: pytest.MonkeyPatch) -> None:
    """Real configs must carry dataset tags (dataset_tags.REQUIRE_DATASET_TAGS),
    but most tests build minimal configs without them. Tests of the
    requirement itself switch it back on (test_dataset_tags.py)."""
    from processing import dataset_tags

    monkeypatch.setattr(dataset_tags, "REQUIRE_DATASET_TAGS", False)
