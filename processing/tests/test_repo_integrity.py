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
