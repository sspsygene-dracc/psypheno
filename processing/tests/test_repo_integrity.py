"""Fast local repository integrity checks (no built DB or homology payloads).

Validates:
- All ``data/datasets/*/config.yaml`` against ``TablesConfig`` with
  ``REQUIRE_DATASET_TAGS = True``, plus unique ``table`` and ``shortLabel``.
- Explicit per-table YAML ``fieldLabels`` key alignment against any present
  ``in_path`` TSV/CSV headers (skipping unpulled gitignored files gracefully).
- Zero tracked ``*.pdf`` files in git.
- Zero leftover ``config_DRAFT.yaml`` files alongside ``config.yaml``.
"""

from __future__ import annotations

import csv
import re
import subprocess
from collections import Counter
from pathlib import Path
from typing import Any

import pytest
import yaml

from processing import dataset_tags
from processing.config import GlobalConfig, TablesConfig
from processing.types.table_to_process_config import (
    TableToProcessConfig,
    normalize_column_name,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = REPO_ROOT / "data"
DATASETS_DIR = DATA_DIR / "datasets"


def _load_global_config() -> GlobalConfig:
    with open(DATASETS_DIR / "globals.yaml", encoding="utf-8") as fh:
        loaded: Any = yaml.safe_load(fh)
    assert isinstance(loaded, dict)
    return loaded  # type: ignore[return-value]


def _raw_field_labels_by_table(datasets_dir: Path) -> dict[tuple[str, str], dict[str, str]]:
    """Read explicit per-table ``fieldLabels`` dicts from dataset YAML files."""
    out: dict[tuple[str, str], dict[str, str]] = {}
    for cfg_path in sorted(datasets_dir.glob("*/config.yaml")):
        dataset_name = cfg_path.parent.name
        with open(cfg_path, encoding="utf-8") as fh:
            loaded = yaml.safe_load(fh) or {}
        for tbl in loaded.get("tables") or []:
            table_name = tbl.get("table")
            raw_fl = tbl.get("fieldLabels")
            if isinstance(table_name, str) and isinstance(raw_fl, dict) and raw_fl:
                out[(dataset_name, table_name)] = {
                    str(k): str(v) for k, v in raw_fl.items()
                }
    return out


def _header_matches_field_label(norm_key: str, norm_headers: set[str]) -> bool:
    if norm_key in norm_headers:
        return True
    if norm_key.endswith("_raw") and norm_key[:-4] in norm_headers:
        return True
    if (
        norm_key.startswith("_")
        and norm_key.endswith("_resolution")
        and norm_key[1 : -len("_resolution")] in norm_headers
    ):
        return True
    return False


def _find_field_label_mismatches(
    tables: list[TableToProcessConfig], datasets_dir: Path
) -> list[str]:
    explicit_labels = _raw_field_labels_by_table(datasets_dir)
    mismatches: list[str] = []
    for table_cfg in tables:
        raw_labels = explicit_labels.get((table_cfg.dataset, table_cfg.table))
        if not raw_labels:
            continue
        in_path = Path(table_cfg.in_path)
        if not in_path.is_file():
            continue
        with open(in_path, encoding="utf-8-sig", newline="") as fh:
            header = next(csv.reader(fh, delimiter=table_cfg.separator), [])
        norm_headers = {normalize_column_name(col) for col in header}
        for key in raw_labels:
            norm_key = normalize_column_name(key)
            if not _header_matches_field_label(norm_key, norm_headers):
                mismatches.append(
                    f"{table_cfg.dataset}/{table_cfg.table} ({in_path.name}): "
                    f"fieldLabels key {key!r} (normalized {norm_key!r}) not in "
                    f"headers {sorted(norm_headers)}"
                )
    return mismatches


def test_all_dataset_configs_valid_with_required_tags(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(dataset_tags, "REQUIRE_DATASET_TAGS", True)
    global_cfg = _load_global_config()
    tc = TablesConfig.from_yaml_root(
        DATA_DIR, Path("datasets"), global_config=global_cfg
    )
    assert len(tc.tables) > 0

    table_counts = Counter(t.table for t in tc.tables)
    dup_tables = sorted(k for k, v in table_counts.items() if v > 1)
    assert not dup_tables, f"Duplicate table names: {dup_tables}"

    missing_labels = [t.table for t in tc.tables if not t.short_label]
    assert not missing_labels, f"Tables missing shortLabel: {missing_labels}"
    label_counts = Counter(
        t.short_label for t in tc.tables if t.short_label is not None
    )
    dup_labels = sorted(k for k, v in label_counts.items() if v > 1)
    assert not dup_labels, f"Duplicate short_label values: {dup_labels}"


def test_field_labels_match_present_headers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(dataset_tags, "REQUIRE_DATASET_TAGS", True)
    global_cfg = _load_global_config()
    tc = TablesConfig.from_yaml_root(
        DATA_DIR, Path("datasets"), global_config=global_cfg
    )
    mismatches = _find_field_label_mismatches(tc.tables, DATASETS_DIR)
    assert not mismatches, "fieldLabels header mismatches:\n" + "\n".join(mismatches)


def test_field_labels_alignment_helper_checks_headers_and_skips_missing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(dataset_tags, "REQUIRE_DATASET_TAGS", True)
    data_dir = tmp_path / "data"
    datasets_dir = data_dir / "datasets"
    ds_ok = datasets_dir / "ds_ok"
    ds_bad = datasets_dir / "ds_bad"
    ds_missing = datasets_dir / "ds_missing"
    for d in (ds_ok, ds_bad, ds_missing):
        d.mkdir(parents=True)

    (datasets_dir / "globals.yaml").write_text(
        "assayTypes:\n  expression: Expression\n"
        "conditionTypes:\n  asd: ASD\n"
        "organismTypes:\n  human: Human\n",
        encoding="utf-8",
    )

    # BOM-prefixed CSV with mixed-case header + preprocess raw/resolution labels
    (ds_ok / "ok.csv").write_bytes(
        b"\xef\xbb\xbfGene Symbol,Log2 Fold-Change,PVal\nTP53,1.2,0.001\n"
    )
    (ds_ok / "config.yaml").write_text(
        """deployTo: [dev]
model_system: ineurons
anatomy: [UBERON:0001890]
experiment_type: crispr_ko
tables:
  - table: tbl_ok
    shortLabel: tbl_ok_label
    mediumLabel: Ok Medium
    longLabel: Ok Long
    description: Ok desc
    source: Test
    assay: expression
    condition: asd
    organism: human
    organism_key: human
    in_path: ok.csv
    separator: ","
    fieldLabels:
      Gene Symbol: Symbol
      gene_symbol_raw: Raw symbol
      _gene_symbol_resolution: Resolution
      Log2 Fold-Change: logFC
    gene_mappings:
      - column_name: Gene Symbol
        link_table_name: tbl_ok_gene
        species: human
        perturbed_or_target: target
""",
        encoding="utf-8",
    )

    # Missing in_path -> skipped gracefully even with fieldLabels
    (ds_missing / "config.yaml").write_text(
        """deployTo: [dev]
model_system: ineurons
anatomy: [UBERON:0001890]
experiment_type: crispr_ko
tables:
  - table: tbl_missing
    shortLabel: tbl_missing_label
    mediumLabel: Missing Medium
    longLabel: Missing Long
    description: Missing desc
    source: Test
    assay: expression
    condition: asd
    organism: human
    organism_key: human
    in_path: unpulled.tsv
    separator: "\\t"
    fieldLabels:
      nonexistent_col: Label
    gene_mappings:
      - column_name: gene
        link_table_name: tbl_missing_gene
        species: human
        perturbed_or_target: target
""",
        encoding="utf-8",
    )

    tc_ok = TablesConfig.from_yaml_root(data_dir, Path("datasets"))
    assert _find_field_label_mismatches(tc_ok.tables, datasets_dir) == []

    # Now add a present file with a mismatched fieldLabels key
    (ds_bad / "bad.tsv").write_text("gene\tpval\nTP53\t0.01\n", encoding="utf-8")
    (ds_bad / "config.yaml").write_text(
        """deployTo: [dev]
model_system: ineurons
anatomy: [UBERON:0001890]
experiment_type: crispr_ko
tables:
  - table: tbl_bad
    shortLabel: tbl_bad_label
    mediumLabel: Bad Medium
    longLabel: Bad Long
    description: Bad desc
    source: Test
    assay: expression
    condition: asd
    organism: human
    organism_key: human
    in_path: bad.tsv
    separator: "\\t"
    fieldLabels:
      typo_column: Typo
    gene_mappings:
      - column_name: gene
        link_table_name: tbl_bad_gene
        species: human
        perturbed_or_target: target
""",
        encoding="utf-8",
    )

    tc_all = TablesConfig.from_yaml_root(data_dir, Path("datasets"))
    mismatches = _find_field_label_mismatches(tc_all.tables, datasets_dir)
    assert len(mismatches) == 1
    assert "typo_column" in mismatches[0]


def test_no_tracked_pdf_files() -> None:
    if not (REPO_ROOT / ".git").exists():
        pytest.skip(".git directory not present")
    proc = subprocess.run(
        ["git", "ls-files", "*.pdf"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=True,
    )
    tracked_pdfs = [line for line in proc.stdout.splitlines() if line.strip()]
    assert not tracked_pdfs, f"Tracked PDF files found: {tracked_pdfs}"


def test_no_config_draft_alongside_config_yaml() -> None:
    offenders: list[str] = []
    for draft in sorted(DATASETS_DIR.glob("*/config_DRAFT.yaml")):
        if (draft.parent / "config.yaml").exists():
            offenders.append(draft.parent.name)
    assert not offenders, (
        "config_DRAFT.yaml coexists with config.yaml in: " + ", ".join(offenders)
    )


def test_no_non_prod_datasets_hardcoded_in_web() -> None:
    """Dev-only and internal-only dataset/table names must never be hardcoded
    in client-shipped frontend code (pages, components, lib) — those compile
    into the public prod JS bundle. Server-only API routes under `web/pages/api/`
    are excluded because they never ship to the browser and guard queries with
    `tableExists()`."""
    tc = TablesConfig.from_yaml_root(DATA_DIR, Path("datasets"))
    non_prod_tokens: set[str] = set()
    for t in tc.tables:
        if "prod" not in t.deploy_to:
            non_prod_tokens.add(t.table)
            if t.dataset:
                non_prod_tokens.add(t.dataset)

    if not non_prod_tokens:
        return

    pattern = re.compile(
        r"\b(?:" + "|".join(re.escape(tok) for tok in sorted(non_prod_tokens)) + r")\b"
    )
    web_root = REPO_ROOT / "web"
    api_dir = web_root / "pages" / "api"
    hits: list[str] = []
    for sub in ("pages", "lib", "components"):
        base = web_root / sub
        if not base.exists():
            continue
        for path in sorted(base.rglob("*")):
            if path.suffix not in (".ts", ".tsx", ".js", ".jsx"):
                continue
            if api_dir in path.parents:
                continue
            text = path.read_text(encoding="utf-8")
            for m in pattern.finditer(text):
                rel = path.relative_to(REPO_ROOT)
                hits.append(f"{rel}: {m.group(0)}")
    assert not hits, (
        "Non-prod dataset/table names found hardcoded in client web/ source "
        "(would leak into the public JS bundle):\n" + "\n".join(hits)
    )


def test_whats_new_feature_hrefs_exist() -> None:
    """Every feature item in web/lib/whats-new.ts must have an ISO date and
    an href matching an actual Next.js page route."""
    whats_new = REPO_ROOT / "web" / "lib" / "whats-new.ts"
    text = whats_new.read_text(encoding="utf-8")
    m = re.search(
        r"export const FEATURE_NEWS_ITEMS:\s*FeatureNewsItem\[\]\s*=\s*\[(.*?)\];",
        text,
        re.S,
    )
    assert m, "Could not locate FEATURE_NEWS_ITEMS in web/lib/whats-new.ts"
    block = m.group(1)
    dates = re.findall(r'date:\s*"([^"]+)"', block)
    hrefs = re.findall(r'href:\s*"([^"]+)"', block)
    assert dates and len(dates) == len(hrefs), (
        f"Every FEATURE_NEWS_ITEMS entry must declare date and href "
        f"(found {len(dates)} dates, {len(hrefs)} hrefs)"
    )
    for d in dates:
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", d), (
            f"Invalid ISO date in FEATURE_NEWS_ITEMS: {d!r}"
        )
    pages_dir = REPO_ROOT / "web" / "pages"
    missing: list[str] = []
    for href in hrefs:
        route = href.split("?", 1)[0].split("#", 1)[0].strip("/")
        if not route:
            continue
        if not (
            (pages_dir / f"{route}.tsx").exists()
            or (pages_dir / f"{route}.ts").exists()
            or (pages_dir / route / "index.tsx").exists()
        ):
            missing.append(href)
    assert not missing, f"FEATURE_NEWS_ITEMS references missing page route(s): {missing}"
