"""Tests for the combined p-value pipeline.

Covers: _precollapse, _parse_link_tables_for_direction, _load_hgnc_gene_flags,
_filter_collected, _write_r_inputs / _parse_r_results, ComputeGroupBuilder,
GeneFlagger, call_r_combine, and compute_combined_pvalues.
"""

# pylint: disable=use-implicit-booleaness-not-comparison

import csv
import shutil
import sqlite3
import subprocess
import threading
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock, patch

import pytest

from processing.combined_pvalues.collection import (
    filter_collected,
    parse_link_tables_for_direction,
    precollapse,
)
from processing.combined_pvalues.data import CollectedPvalues, GeneCombinedPvalues
from processing.combined_pvalues.flags import GeneFlagger, _load_hgnc_gene_flags
from processing.combined_pvalues.groups import ComputeGroupBuilder
from processing.combined_pvalues.r_runner import (
    call_r_combine,
    parse_r_results,
    write_r_inputs,
)
from processing.combined_pvalues.runner import (
    MetaAnalysisRun,
    compute_combined_pvalues,
)

# ---------------------------------------------------------------------------
# R availability check
# ---------------------------------------------------------------------------

R_AVAILABLE = shutil.which("Rscript") is not None


def _r_packages_available():
    if not R_AVAILABLE:
        return False
    try:
        result = subprocess.run(
            ["Rscript", "-e", "library(poolr); library(ACAT); library(harmonicmeanp)"],
            capture_output=True,
            text=True,
            timeout=30,
        )
        return result.returncode == 0
    except Exception:
        return False


R_PACKAGES_AVAILABLE = _r_packages_available()

requires_r = pytest.mark.skipif(
    not R_PACKAGES_AVAILABLE,
    reason="Rscript with poolr/ACAT/harmonicmeanp not available",
)


# ===================================================================
# 1. TestPrecollapse — pure math, no I/O
# ===================================================================


class TestPrecollapse:
    def test_single_pvalue_returns_itself(self):
        assert precollapse([0.05]) == pytest.approx(0.05)

    def test_multiple_pvalues_min_times_n(self):
        # min(0.1) * 3 = 0.3
        assert precollapse([0.1, 0.2, 0.3]) == pytest.approx(0.3)

    def test_cap_at_one_when_exceeds(self):
        # min(0.6) * 2 = 1.2 -> capped at 1.0
        assert precollapse([0.6, 0.7]) == 1.0

    def test_exactly_one(self):
        # min(0.5) * 2 = 1.0 exactly
        assert precollapse([0.5, 0.5]) == 1.0

    def test_all_ones(self):
        # min(1.0) * 3 = 3.0 -> capped at 1.0
        assert precollapse([1.0, 1.0, 1.0]) == 1.0

    def test_very_small_pvalue_precision(self):
        # min(1e-300) * 2 = 2e-300, well within IEEE 754 normal range
        result = precollapse([1e-300, 1e-280])
        assert result == pytest.approx(2e-300, rel=1e-10)

    def test_subnormal_float(self):
        # 5e-324 is the smallest positive float; 5e-324 * 2 = 1e-323
        result = precollapse([5e-324, 1e-310])
        assert result == pytest.approx(5e-324 * 2, rel=1e-5)
        assert result > 0

    def test_returns_python_float(self):
        result = precollapse([0.01, 0.02])
        assert isinstance(result, float)

    def test_many_identical_small_values(self):
        # 1e-200 * 100 = 1e-198
        result = precollapse([1e-200] * 100)
        assert result == pytest.approx(1e-198, rel=1e-10)

    @pytest.mark.parametrize(
        "pvalues, expected",
        [
            ([0.05], 0.05),
            ([0.1, 0.2, 0.3], 0.3),
            ([0.5, 0.6], 1.0),
            ([0.001, 0.01, 0.1, 0.5], 0.004),
            ([1e-300, 1e-280], 2e-300),
            ([0.01, 0.99], 0.02),
        ],
    )
    def test_parametrized_known_values(self, pvalues: list[float], expected: float):
        result = precollapse(pvalues)
        assert result == pytest.approx(expected, rel=1e-10)


# ===================================================================
# 2. TestParseLinkTables — pure string parsing
# ===================================================================


class TestParseLinkTablesForDirection:
    def test_empty_string(self):
        assert parse_link_tables_for_direction("", "target") == []
        assert parse_link_tables_for_direction("", "perturbed") == []

    def test_target_entry_kept_for_target(self):
        assert parse_link_tables_for_direction("gene:tbl__link:target", "target") == [
            "tbl__link"
        ]

    def test_target_entry_dropped_for_perturbed(self):
        assert (
            parse_link_tables_for_direction("gene:tbl__link:target", "perturbed") == []
        )

    def test_perturbed_entry_kept_for_perturbed(self):
        assert parse_link_tables_for_direction(
            "gene:tbl__pert:perturbed", "perturbed"
        ) == ["tbl__pert"]

    def test_paired_table_splits_by_direction(self):
        raw = "gene:tbl__target:target,pert:tbl__pert:perturbed"
        assert parse_link_tables_for_direction(raw, "target") == ["tbl__target"]
        assert parse_link_tables_for_direction(raw, "perturbed") == ["tbl__pert"]

    def test_multiple_target(self):
        raw = "g1:lt1:target,g2:lt2:target"
        assert parse_link_tables_for_direction(raw, "target") == ["lt1", "lt2"]
        assert parse_link_tables_for_direction(raw, "perturbed") == []

    def test_whitespace_trimmed(self):
        raw = " gene:tbl__target:target , pert:tbl__pert:perturbed "
        assert parse_link_tables_for_direction(raw, "target") == ["tbl__target"]

    def test_short_parts_skipped(self):
        # Fewer than 3 parts: entry is malformed and dropped.
        assert parse_link_tables_for_direction("gene:tbl", "target") == []

    def test_invalid_direction_raises(self):
        with pytest.raises(ValueError):
            parse_link_tables_for_direction("gene:tbl:target", "global")


# ===================================================================
# 3. TestLoadHgncGeneFlags — TSV file parsing
# ===================================================================


def _write_hgnc_tsv(path: Path, rows: list[dict[str, str]]):
    with open(path, "w", newline="") as f:
        writer = csv.DictWriter(
            f, fieldnames=["symbol", "gene_group", "locus_group"], delimiter="\t"
        )
        writer.writeheader()
        for row in rows:
            writer.writerow(
                {
                    "symbol": row.get("symbol", ""),
                    "gene_group": row.get("gene_group", ""),
                    "locus_group": row.get("locus_group", ""),
                }
            )


class TestLoadHgncGeneFlags:
    def test_heat_shock_gene(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(
            tsv,
            [{"symbol": "HSPA1A", "gene_group": "DNAJ (HSP40) heat shock proteins"}],
        )
        result = _load_hgnc_gene_flags(tsv)
        assert result == {"HSPA1A": "heat_shock"}

    def test_ribosomal_gene(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(tsv, [{"symbol": "RPL5", "gene_group": "L ribosomal proteins"}])
        result = _load_hgnc_gene_flags(tsv)
        assert result == {"RPL5": "ribosomal"}

    def test_non_coding_locus_group(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(tsv, [{"symbol": "MIR21", "locus_group": "non-coding RNA"}])
        result = _load_hgnc_gene_flags(tsv)
        assert result == {"MIR21": "non_coding"}

    def test_pseudogene_locus_group(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(tsv, [{"symbol": "FAKEP1", "locus_group": "pseudogene"}])
        result = _load_hgnc_gene_flags(tsv)
        assert result == {"FAKEP1": "pseudogene"}

    def test_multiple_flags_sorted(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(
            tsv,
            [
                {
                    "symbol": "GENE1",
                    "gene_group": "L ribosomal proteins",
                    "locus_group": "non-coding RNA",
                }
            ],
        )
        result = _load_hgnc_gene_flags(tsv)
        assert result == {"GENE1": "non_coding,ribosomal"}

    def test_pipe_separated_gene_groups(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(
            tsv,
            [
                {
                    "symbol": "HSP90AA1",
                    "gene_group": '"Some other group"|"Heat shock 90kDa proteins"',
                }
            ],
        )
        result = _load_hgnc_gene_flags(tsv)
        assert result == {"HSP90AA1": "heat_shock"}

    def test_no_matching_flags_omitted(self, tmp_path: Path):
        tsv = tmp_path / "hgnc.tsv"
        _write_hgnc_tsv(
            tsv,
            [
                {
                    "symbol": "BRCA1",
                    "gene_group": "Other group",
                    "locus_group": "protein-coding gene",
                }
            ],
        )
        result = _load_hgnc_gene_flags(tsv)
        assert result == {}


# ===================================================================
# 4. TestCallRCombine — mocked subprocess
# ===================================================================


class TestCallRCombine:
    def test_rscript_not_found_returns_none(self):
        with patch("shutil.which", return_value=None):
            result = call_r_combine(
                CollectedPvalues.from_dicts({1: {"t": [0.01]}}, {1: [0.01]})
            )
        assert result is None

    def test_parse_valid_results(self, tmp_path: Path):
        """Mock R to write a known results.csv, verify parsing."""
        per_table = {1: {"tbl_a": [0.01]}}
        all_pvals = {1: [0.01]}

        def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            # The R script call has the temp dir as last arg
            if len(cmd) >= 3 and "compute_combined" in str(cmd[1]):
                tmp_dir = cmd[2]
                results_path = Path(tmp_dir) / "results.csv"
                with open(results_path, "w", newline="") as f:
                    w = csv.writer(f)
                    w.writerow(
                        [
                            "gene_id",
                            "fisher_p",
                            "cauchy_p",
                            "hmp_p",
                            "fisher_fdr",
                            "cauchy_fdr",
                            "hmp_fdr",
                        ]
                    )
                    w.writerow(
                        [
                            "1",
                            "1.00000000000000000e-03",
                            "3.00000000000000000e-03",
                            "4.00000000000000000e-03",
                            "5.00000000000000000e-03",
                            "7.00000000000000000e-03",
                            "8.00000000000000000e-03",
                        ]
                    )
                return MagicMock(returncode=0, stdout="", stderr="")
            # The package-check call
            return MagicMock(returncode=0, stdout="", stderr="")

        with (
            patch("shutil.which", return_value="/usr/bin/Rscript"),
            patch(
                "processing.combined_pvalues.r_runner._ensure_r_packages",
                return_value=True,
            ),
            patch("subprocess.run", side_effect=fake_run),
        ):
            result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))

        assert result is not None
        assert result[1].fisher_p == pytest.approx(1e-3)
        assert result[1].cauchy_p == pytest.approx(3e-3)
        assert result[1].hmp_p == pytest.approx(4e-3)
        assert result[1].fisher_fdr == pytest.approx(5e-3)

    def test_parse_na_nan_inf(self, tmp_path: Path):
        """NA, NaN, Inf, -Inf in R output → None in Python."""
        per_table = {1: {"t": [0.01]}}
        all_pvals = {1: [0.01]}

        def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            if len(cmd) >= 3 and "compute_combined" in str(cmd[1]):
                tmp_dir = cmd[2]
                results_path = Path(tmp_dir) / "results.csv"
                with open(results_path, "w", newline="") as f:
                    w = csv.writer(f)
                    w.writerow(
                        [
                            "gene_id",
                            "fisher_p",
                            "cauchy_p",
                            "hmp_p",
                            "fisher_fdr",
                            "cauchy_fdr",
                            "hmp_fdr",
                        ]
                    )
                    w.writerow(
                        [
                            "1",
                            "NA",
                            "Inf",
                            "-Inf",
                            "",
                            "NA",
                            "NaN",
                        ]
                    )
                return MagicMock(returncode=0, stdout="", stderr="")
            return MagicMock(returncode=0, stdout="", stderr="")

        with (
            patch("shutil.which", return_value="/usr/bin/Rscript"),
            patch(
                "processing.combined_pvalues.r_runner._ensure_r_packages",
                return_value=True,
            ),
            patch("subprocess.run", side_effect=fake_run),
        ):
            result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))

        assert result is not None
        assert result[1].fisher_p is None  # NA
        assert result[1].cauchy_p is None  # Inf
        assert result[1].hmp_p is None  # -Inf
        assert result[1].fisher_fdr is None  # empty string
        assert result[1].cauchy_fdr is None  # NA
        assert result[1].hmp_fdr is None  # NaN

    def test_precision_roundtrip(self):
        """Verify .17e format preserves extreme values through CSV writing."""
        val = 1.23456789012345678e-200
        formatted = f"{val:.17e}"
        recovered = float(formatted)
        # IEEE 754 double has ~15-17 significant digits
        assert recovered == pytest.approx(val, rel=1e-15)


# ===================================================================
# 5. TestPvalueCollection — in-memory SQLite + mocked R
# ===================================================================


def _make_test_db():
    """Create in-memory SQLite with the schema compute_combined_pvalues expects."""
    conn = sqlite3.connect(":memory:")
    conn.execute(
        """CREATE TABLE data_tables (
            table_name TEXT, short_label TEXT, long_label TEXT, description TEXT,
            gene_columns TEXT, gene_species TEXT, display_columns TEXT,
            scalar_columns TEXT, link_tables TEXT, links TEXT, categories TEXT,
            source TEXT, assay TEXT, field_labels TEXT, organism TEXT,
            organism_key TEXT,
            publication_title TEXT, publication_authors TEXT, publication_year TEXT,
            publication_doi TEXT, publication_url TEXT, publication_journal TEXT,
            pvalue_column TEXT, fdr_column TEXT, condition TEXT,
            effect_column TEXT
        )"""
    )
    conn.execute(
        """CREATE TABLE central_gene (
            id INTEGER PRIMARY KEY, human_symbol TEXT, hgnc_id TEXT,
            mouse_symbols TEXT, mouse_mgi_accession_ids TEXT,
            mouse_ensembl_genes TEXT, human_synonyms TEXT, mouse_synonyms TEXT,
            dataset_names TEXT, num_datasets INTEGER, manually_added INTEGER,
            human_entrez_gene TEXT,
            kind TEXT NOT NULL DEFAULT 'gene'
        )"""
    )
    conn.execute(
        "INSERT INTO central_gene (id, human_symbol, hgnc_id) VALUES (1, 'BRCA1', 'HGNC:1100')"
    )
    conn.execute(
        "INSERT INTO central_gene (id, human_symbol, hgnc_id) VALUES (2, 'TP53', 'HGNC:11998')"
    )
    conn.execute(
        "INSERT INTO central_gene (id, human_symbol, hgnc_id) VALUES (3, 'MYGENE', NULL)"
    )
    conn.commit()
    return conn


class TestPvalueCollection:
    def test_basic_collection(self):
        """1 table, 3 rows for gene 1 → 3 p-values collected."""
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.05)")
        conn.execute("INSERT INTO tbl_a VALUES (3, 0.10)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (3, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            per_table = pvalues.per_table
            all_pvals = pvalues.all_pvalues
            captured["per_table"] = {k: dict(v) for k, v in per_table.items()}
            captured["all_pvals"] = dict(all_pvals)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        assert sorted(captured["per_table"][1]["tbl_a"]) == pytest.approx(
            [0.01, 0.05, 0.10]
        )
        assert sorted(captured["all_pvals"][1]) == pytest.approx([0.01, 0.05, 0.10])

    def test_null_pvalues_excluded(self):
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("INSERT INTO tbl_a VALUES (2, NULL)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            all_pvals = pvalues.all_pvalues
            captured["all_pvals"] = dict(all_pvals)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        assert captured["all_pvals"][1] == [0.01]

    def test_zero_pvalue_excluded(self):
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.0)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.05)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            all_pvals = pvalues.all_pvalues
            captured["all_pvals"] = dict(all_pvals)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        assert captured["all_pvals"][1] == [0.05]

    def test_pvalue_above_one_excluded(self):
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 1.5)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.05)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            all_pvals = pvalues.all_pvalues
            captured["all_pvals"] = dict(all_pvals)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        assert captured["all_pvals"][1] == [0.05]

    def test_pvalue_exactly_one_included(self):
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 1.0)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.05)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            all_pvals = pvalues.all_pvalues
            captured["all_pvals"] = dict(all_pvals)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        assert sorted(captured["all_pvals"][1]) == pytest.approx([0.05, 1.0])

    def test_multiple_tables_separate_buckets(self):
        conn = _make_test_db()
        # Table A
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        # Table B
        conn.execute("CREATE TABLE tbl_b (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_b VALUES (1, 0.05)")
        conn.execute("CREATE TABLE tbl_b__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_b__link VALUES (1, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_b', 'pval', 'gene:tbl_b__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            per_table = pvalues.per_table
            captured["per_table"] = {k: dict(v) for k, v in per_table.items()}
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        assert "tbl_a" in captured["per_table"][1]
        assert "tbl_b" in captured["per_table"][1]
        assert captured["per_table"][1]["tbl_a"] == [0.01]
        assert captured["per_table"][1]["tbl_b"] == [0.05]

    def test_multiple_pvalue_columns_same_bucket(self):
        """BUG PROBE: When a table has pvalue_column='pval_a,pval_b',
        both columns' p-values land in the same table_name bucket.
        A gene with 3 rows gets n=6 in precollapse (3 rows * 2 columns)
        instead of being treated as 2 separate signals."""
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_multi (id INTEGER, pval_a REAL, pval_b REAL)")
        conn.execute("INSERT INTO tbl_multi VALUES (1, 0.01, 0.02)")
        conn.execute("INSERT INTO tbl_multi VALUES (2, 0.03, 0.04)")
        conn.execute("INSERT INTO tbl_multi VALUES (3, 0.05, 0.06)")
        conn.execute(
            "CREATE TABLE tbl_multi__link (id INTEGER, central_gene_id INTEGER)"
        )
        conn.execute("INSERT INTO tbl_multi__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_multi__link VALUES (2, 1)")
        conn.execute("INSERT INTO tbl_multi__link VALUES (3, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_multi', 'pval_a,pval_b', 'gene:tbl_multi__link:target')"
        )
        conn.commit()

        captured = {}

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            per_table = pvalues.per_table
            all_pvals = pvalues.all_pvalues
            captured["per_table"] = {k: dict(v) for k, v in per_table.items()}
            captured["all_pvals"] = dict(all_pvals)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        # Both columns merge into same table key: 6 values total
        bucket = captured["per_table"][1]["tbl_multi"]
        assert len(bucket) == 6
        assert sorted(bucket) == pytest.approx([0.01, 0.02, 0.03, 0.04, 0.05, 0.06])

        # Pre-collapse with n=6: min(0.01) * 6 = 0.06
        collapsed = precollapse(bucket)
        assert collapsed == pytest.approx(0.06, rel=1e-10)

    def test_perturbed_link_table_filtered(self):
        """When both perturbed and non-perturbed link tables exist,
        only non-perturbed is used for p-value collection."""
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.05)")
        # Target link: row 1 → gene 1
        conn.execute("CREATE TABLE tbl_a__target (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__target VALUES (1, 1)")
        # Perturbed link: row 2 → gene 2
        conn.execute("CREATE TABLE tbl_a__pert (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__pert VALUES (2, 2)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'target_gene:tbl_a__target:target,perturbed_gene:tbl_a__pert:perturbed')"
        )
        conn.commit()

        lock = threading.Lock()
        captures: list[dict[int, list[float]]] = []

        def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
            snapshot = {gid: list(vals) for gid, vals in pvalues.all_pvalues.items()}
            with lock:
                captures.append(snapshot)
            return {}

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", side_effect=mock_r
        ):
            compute_combined_pvalues(conn)

        # Target and perturbed R jobs execute concurrently in ThreadPoolExecutor,
        # so assert over the captured snapshots independent of completion order:
        # gene 1 is collected only via the target link, gene 2 only via perturbed.
        assert len(captures) == 2
        assert {1: [0.01]} in captures
        assert {2: [0.05]} in captures
        target_calls = [c for c in captures if 1 in c]
        assert len(target_calls) == 1
        assert target_calls[0][1] == [0.01]
        assert 2 not in target_calls[0]


# ===================================================================
# 5b. TestRegulationSplit — up/down precomputed siblings
# ===================================================================


def _capture_runs():
    """Helper: returns a (mock_r, captures) pair where captures records
    every (out_table, per_table-as-plain-dict) the writer would produce.

    The capture key is the output table name, which the runner derives from
    `ComputeGroup.out_table` and feeds into `r_runner.call_r_combine` indirectly
    via the order of group execution. Since R-job submission order maps 1:1
    to writer dispatch order, we record per-call CollectedPvalues; tests then
    compare via the per-gene p-value lists.
    """
    lock = threading.Lock()
    captures: list[dict[int, dict[str, list[float]]]] = []

    def mock_r(pvalues: CollectedPvalues, use_cache: bool = True) -> dict[int, GeneCombinedPvalues]:
        snapshot: dict[int, dict[str, list[float]]] = {}
        for gid, tbl_dict in pvalues.per_table.items():
            snapshot[gid] = {tbl: list(pvals) for tbl, pvals in tbl_dict.items()}
        with lock:
            captures.append(snapshot)
        return {}

    return mock_r, captures


class TestRegulationSplit:
    """Regulation axis: 'up' / 'down' siblings filter rows by effect-sign.

    Tables without an `effect_column` declared are excluded from up/down
    groups; they only contribute to the legacy "any" tables.
    """

    def _make_signed_db(self):
        """Two genes × two tables with mixed-sign effect columns.

        tbl_signed has effect_column=lfc; rows split:
          gene 1: row 1 (p=0.01, lfc=+1.5), row 2 (p=0.04, lfc=-2.0)
          gene 2: row 3 (p=0.02, lfc=+0.5)

        tbl_unsigned has no effect_column; one row per gene:
          gene 1: row 4 (p=0.03)
          gene 2: row 5 (p=0.06)
        """
        conn = _make_test_db()
        conn.execute(
            "CREATE TABLE tbl_signed (id INTEGER, pval REAL, lfc REAL)"
        )
        conn.executemany(
            "INSERT INTO tbl_signed VALUES (?, ?, ?)",
            [(1, 0.01, 1.5), (2, 0.04, -2.0), (3, 0.02, 0.5)],
        )
        conn.execute(
            "CREATE TABLE tbl_signed__link "
            "(id INTEGER, central_gene_id INTEGER)"
        )
        conn.executemany(
            "INSERT INTO tbl_signed__link VALUES (?, ?)",
            [(1, 1), (2, 1), (3, 2)],
        )
        conn.execute("CREATE TABLE tbl_unsigned (id INTEGER, pval REAL)")
        conn.executemany(
            "INSERT INTO tbl_unsigned VALUES (?, ?)",
            [(4, 0.03), (5, 0.06)],
        )
        conn.execute(
            "CREATE TABLE tbl_unsigned__link "
            "(id INTEGER, central_gene_id INTEGER)"
        )
        conn.executemany(
            "INSERT INTO tbl_unsigned__link VALUES (?, ?)",
            [(4, 1), (5, 2)],
        )
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables, "
            "effect_column) VALUES "
            "('tbl_signed', 'pval', 'gene:tbl_signed__link:target', 'lfc')"
        )
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables, "
            "effect_column) VALUES "
            "('tbl_unsigned', 'pval', 'gene:tbl_unsigned__link:target', NULL)"
        )
        conn.commit()
        return conn

    def test_up_table_keeps_only_positive_effect_rows(self):
        conn = self._make_signed_db()
        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine",
            side_effect=_capture_runs()[0],
        ):
            compute_combined_pvalues(conn)

        # Output table for the up-regulated, target, global group exists.
        rows = conn.execute(
            "SELECT central_gene_id, num_pvalues "
            "FROM gene_combined_pvalues_target_up ORDER BY central_gene_id"
        ).fetchall()
        # Only signed-table rows with lfc>0 contribute. tbl_unsigned drops out.
        # gene 1: 1 row (the lfc=+1.5 row, p=0.01)
        # gene 2: 1 row (the lfc=+0.5 row, p=0.02)
        assert rows == [(1, 1), (2, 1)]

    def test_down_table_keeps_only_negative_effect_rows(self):
        conn = self._make_signed_db()
        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine",
            side_effect=_capture_runs()[0],
        ):
            compute_combined_pvalues(conn)

        rows = conn.execute(
            "SELECT central_gene_id, num_pvalues "
            "FROM gene_combined_pvalues_target_down ORDER BY central_gene_id"
        ).fetchall()
        # Only gene 1 has a negative-lfc row (lfc=-2.0, p=0.04). Gene 2 has
        # no negative rows in tbl_signed and tbl_unsigned drops out.
        assert rows == [(1, 1)]

    def test_any_table_keeps_legacy_behavior(self):
        conn = self._make_signed_db()
        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine",
            side_effect=_capture_runs()[0],
        ):
            compute_combined_pvalues(conn)

        # Legacy table preserves both signed and unsigned tables.
        rows = conn.execute(
            "SELECT central_gene_id, num_tables, num_pvalues "
            "FROM gene_combined_pvalues_target ORDER BY central_gene_id"
        ).fetchall()
        # gene 1: tbl_signed (2 rows: +1.5, -2.0) + tbl_unsigned (1 row) = 3 p
        # gene 2: tbl_signed (1 row: +0.5) + tbl_unsigned (1 row) = 2 p
        assert rows == [(1, 2, 3), (2, 2, 2)]

    def test_unsigned_table_excluded_from_up_down(self):
        """tbl_unsigned has effect_column=NULL → must NOT appear in
        any up/down combined-p row."""
        conn = self._make_signed_db()
        mock_r, captures = _capture_runs()
        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine",
            side_effect=mock_r,
        ):
            compute_combined_pvalues(conn)

        # Identify the captures whose tables include tbl_unsigned. For "any"
        # we expect inclusion; for up/down we expect zero.
        for snapshot in captures:
            for _gene_id, tbl_dict in snapshot.items():
                # Heuristic: an "up" or "down" snapshot has at most 1 p per
                # gene-table pair coming from tbl_signed and never tbl_unsigned.
                # A snapshot containing tbl_unsigned must be the "any" branch.
                if "tbl_unsigned" in tbl_dict:
                    # If this snapshot has tbl_unsigned, it must also have
                    # both signed rows for gene 1 (the "any" branch).
                    if 1 in snapshot:
                        assert len(snapshot[1].get("tbl_signed", [])) == 2

    def test_combined_pvalue_groups_records_regulation(self):
        conn = self._make_signed_db()
        mock_r, _ = _capture_runs()
        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine",
            side_effect=mock_r,
        ):
            compute_combined_pvalues(conn)

        # combined_pvalue_groups must include rows for all 3 regulations
        # for the global (NULL filters) target group.
        rows = conn.execute(
            "SELECT regulation, table_name FROM combined_pvalue_groups "
            "WHERE assay_filter IS NULL AND condition_filter IS NULL "
            "AND organism_filter IS NULL AND direction = 'target' "
            "ORDER BY regulation"
        ).fetchall()
        regs = {r[0] for r in rows}
        assert regs == {"any", "up", "down"}
        # Output table names align with regulation:
        by_reg = {r[0]: r[1] for r in rows}
        assert by_reg["any"] == "gene_combined_pvalues_target"
        assert by_reg["up"] == "gene_combined_pvalues_target_up"
        assert by_reg["down"] == "gene_combined_pvalues_target_down"


# ===================================================================
# 6. TestIntegrationWithR — requires R + packages
# ===================================================================


class TestIntegrationWithR:
    @requires_r
    def test_known_pvalues_fisher(self):
        """Fisher on [0.01, 0.05, 0.1] (3 separate tables)."""
        per_table = {
            1: {"tbl_a": [0.01], "tbl_b": [0.05], "tbl_c": [0.1]},
        }
        all_pvals = {1: [0.01, 0.05, 0.1]}
        result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))
        assert result is not None
        assert result[1].fisher_p == pytest.approx(2.99715102020775949e-03, rel=1e-6)

    @requires_r
    def test_hash_derived_gene_id_survives_the_r_roundtrip(self):
        """central_gene ids are hash-derived for reference loci and stubs
        (#113) and run past R's 2^31 integer ceiling. Reading them as R
        integers failed the whole job with `scan() expected 'an integer', got
        '34221243742963'`, which silently emptied the meta DB."""
        gene_id = 34221243742963
        per_table = {gene_id: {"tbl_a": [0.01], "tbl_b": [0.05], "tbl_c": [0.1]}}
        all_pvals = {gene_id: [0.01, 0.05, 0.1]}
        result = call_r_combine(
            CollectedPvalues.from_dicts(per_table, all_pvals), use_cache=False
        )
        assert result is not None
        assert list(result) == [gene_id]
        assert result[gene_id].fisher_p == pytest.approx(
            2.99715102020775949e-03, rel=1e-6
        )

    @requires_r
    def test_known_pvalues_cct_hmp(self):
        """CCT and HMP on [0.01, 0.05, 0.1] raw p-values."""
        per_table = {
            1: {"tbl_a": [0.01], "tbl_b": [0.05], "tbl_c": [0.1]},
        }
        all_pvals = {1: [0.01, 0.05, 0.1]}
        result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))
        assert result is not None
        assert result[1].cauchy_p == pytest.approx(2.31303843937040905e-02, rel=1e-6)
        assert result[1].hmp_p == pytest.approx(2.58759065818898529e-02, rel=1e-6)

    @requires_r
    def test_all_collapsed_one_fisher_na(self):
        """When every per-table collapse = 1.0, Fisher returns NA.
        R filters p < 1.0 and requires >= 2 valid values."""
        # 3 tables, each with 3 rows of moderate p-values → collapse: min(0.4)*3 = 1.2 → 1.0
        per_table = {
            1: {
                "tbl_a": [0.4, 0.5, 0.6],
                "tbl_b": [0.4, 0.5, 0.6],
                "tbl_c": [0.4, 0.5, 0.6],
            },
        }
        all_pvals = {1: [0.4, 0.5, 0.6, 0.4, 0.5, 0.6, 0.4, 0.5, 0.6]}
        result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))
        assert result is not None
        # Fisher: all collapsed values are 1.0, so NA
        assert result[1].fisher_p is None
        # CCT and HMP use raw p-values — should still compute
        assert result[1].cauchy_p is not None
        assert result[1].hmp_p is not None

    @requires_r
    def test_single_raw_pvalue_cct_identity(self):
        """ACAT with a single p-value returns approximately that value."""
        per_table = {1: {"tbl_a": [0.03]}}
        all_pvals = {1: [0.03]}
        result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))
        assert result is not None
        assert result[1].cauchy_p == pytest.approx(0.03, rel=1e-6)

    @requires_r
    def test_extreme_pvalue_survives_roundtrip(self):
        """A very small p-value (1e-200) survives the full pipeline."""
        per_table = {1: {"tbl_a": [1e-200], "tbl_b": [1e-100]}}
        all_pvals = {1: [1e-200, 1e-100]}
        result = call_r_combine(CollectedPvalues.from_dicts(per_table, all_pvals))
        assert result is not None
        # Fisher should produce a very small combined p-value
        fisher_p = result[1].fisher_p
        assert fisher_p is not None
        assert fisher_p < 1e-50
        # CCT should also be very small
        cauchy_p = result[1].cauchy_p
        assert cauchy_p is not None
        assert cauchy_p < 1e-50


# ===================================================================
# 7. TestEndToEnd — full compute_combined_pvalues pipeline
# ===================================================================


class TestEndToEnd:
    def test_full_pipeline_no_r(self):
        """Without R, the table is created with NULL p-values but correct counts."""
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.05)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        with patch("shutil.which", return_value=None):
            compute_combined_pvalues(conn)

        row = conn.execute(
            "SELECT * FROM gene_combined_pvalues_target WHERE central_gene_id = 1"
        ).fetchone()
        assert row is not None
        # Column order: gene_id, fisher, fisher_fdr, cauchy, cauchy_fdr,
        #               hmp, hmp_fdr, num_tables, num_pvalues, gene_flags
        num_tables = row[7]
        num_pvalues = row[8]
        assert num_tables == 1
        assert num_pvalues == 2
        # All p-value columns should be None (R unavailable)
        assert row[1] is None  # fisher_pvalue
        assert row[3] is None  # cauchy_pvalue

    @requires_r
    def test_full_pipeline_with_r(self):
        """Full pipeline with R: 2 genes, 2 tables, verify results stored."""
        conn = _make_test_db()
        # Table A: gene 1 has row 1, gene 2 has row 2
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.001)")
        conn.execute("INSERT INTO tbl_a VALUES (2, 0.5)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute("INSERT INTO tbl_a__link VALUES (2, 2)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        # Table B: gene 1 has row 1
        conn.execute("CREATE TABLE tbl_b (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_b VALUES (1, 0.01)")
        conn.execute("CREATE TABLE tbl_b__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_b__link VALUES (1, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_b', 'pval', 'gene:tbl_b__link:target')"
        )
        conn.commit()

        compute_combined_pvalues(conn, no_index=True)

        # Gene 1: 2 tables, 2 p-values → Fisher should have a result
        row1 = conn.execute(
            "SELECT fisher_pvalue, cauchy_pvalue, hmp_pvalue, "
            "num_tables, num_pvalues FROM gene_combined_pvalues_target WHERE central_gene_id = 1"
        ).fetchone()
        assert row1 is not None
        assert row1[3] == 2  # num_tables
        assert row1[4] == 2  # num_pvalues
        assert row1[0] is not None  # fisher_pvalue
        assert row1[0] < 0.01  # should be very significant
        assert row1[1] is not None  # cauchy_pvalue
        assert row1[2] is not None  # hmp_pvalue

        # Gene 2: 1 table, 1 p-value → Fisher should be None
        row2 = conn.execute(
            "SELECT fisher_pvalue, cauchy_pvalue, hmp_pvalue, "
            "num_tables, num_pvalues FROM gene_combined_pvalues_target WHERE central_gene_id = 2"
        ).fetchone()
        assert row2 is not None
        assert row2[3] == 1  # num_tables
        assert row2[4] == 1  # num_pvalues
        assert row2[0] is None  # fisher needs >= 2 values
        assert row2[1] is not None  # cauchy works with 1 value
        assert row2[1] == pytest.approx(0.5, rel=1e-3)

    def test_no_hgnc_flag_for_missing_hgnc_id(self):
        """Gene with NULL hgnc_id gets 'no_hgnc' flag."""
        conn = _make_test_db()
        # Gene 3 has hgnc_id=NULL
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 3)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", return_value={}
        ):
            compute_combined_pvalues(conn)

        row = conn.execute(
            "SELECT gene_flags FROM gene_combined_pvalues_target WHERE central_gene_id = 3"
        ).fetchone()
        assert row is not None
        assert row[0] == "no_hgnc"

    def test_gene_with_hgnc_id_no_flag(self):
        """Gene with a valid hgnc_id (and no matching gene group) gets no flags."""
        conn = _make_test_db()
        conn.execute("CREATE TABLE tbl_a (id INTEGER, pval REAL)")
        conn.execute("INSERT INTO tbl_a VALUES (1, 0.01)")
        conn.execute("CREATE TABLE tbl_a__link (id INTEGER, central_gene_id INTEGER)")
        conn.execute("INSERT INTO tbl_a__link VALUES (1, 1)")
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables) "
            "VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target')"
        )
        conn.commit()

        with patch(
            "processing.combined_pvalues.r_runner.call_r_combine", return_value={}
        ):
            compute_combined_pvalues(conn)

        row = conn.execute(
            "SELECT gene_flags FROM gene_combined_pvalues_target WHERE central_gene_id = 1"
        ).fetchone()
        assert row is not None
        assert row[0] is None  # BRCA1 has hgnc_id and no matching gene group


# ===================================================================
# 8. TestFilterCollected — pure dict filtering
# ===================================================================


class TestFilterCollected:
    def test_keeps_only_named_tables(self):
        master = CollectedPvalues.from_dicts(
            per_table={
                1: {"tbl_a": [0.01, 0.02], "tbl_b": [0.05]},
                2: {"tbl_a": [0.1], "tbl_c": [0.2]},
            },
            all_pvalues={1: [0.01, 0.02, 0.05], 2: [0.1, 0.2]},
        )
        out = filter_collected(master, {"tbl_a"})
        assert dict(out.per_table) == {
            1: {"tbl_a": [0.01, 0.02]},
            2: {"tbl_a": [0.1]},
        }
        assert sorted(out.all_pvalues[1]) == [0.01, 0.02]
        assert sorted(out.all_pvalues[2]) == [0.1]

    def test_empty_filter_returns_empty(self):
        master = CollectedPvalues.from_dicts(
            per_table={1: {"tbl_a": [0.01]}},
            all_pvalues={1: [0.01]},
        )
        out = filter_collected(master, set())
        assert out.is_empty()

    def test_filter_with_no_matches_returns_empty(self):
        master = CollectedPvalues.from_dicts(
            per_table={1: {"tbl_a": [0.01]}},
            all_pvalues={1: [0.01]},
        )
        out = filter_collected(master, {"unrelated"})
        assert out.is_empty()

    def test_filter_does_not_mutate_master(self):
        """Ensure the filter creates fresh lists — mutating the output must not
        bleed back into master (a real risk with defaultdict-of-list)."""
        master = CollectedPvalues.from_dicts(
            per_table={1: {"tbl_a": [0.01, 0.02]}},
            all_pvalues={1: [0.01, 0.02]},
        )
        out = filter_collected(master, {"tbl_a"})
        out.per_table[1]["tbl_a"].append(99.0)
        assert master.per_table[1]["tbl_a"] == [0.01, 0.02]


# ===================================================================
# 9. TestComputeGroupBuilder — pure group enumeration
# ===================================================================


def _make_row(
    table_name: str,
    *,
    pvalue_col: str = "pval",
    link: str = "g:lt:target",
    assay: str | None = None,
    condition: str | None = None,
    organism: str | None = None,
    effect_col: str | None = None,
):
    return (
        table_name, pvalue_col, link, assay, condition, organism, effect_col,
    )


class TestComputeGroupBuilder:
    def test_emits_global_group_per_direction(self):
        rows = [_make_row("tbl_a")]
        groups = ComputeGroupBuilder(rows).build()
        out_tables = [g.out_table for g in groups]
        assert "gene_combined_pvalues_target" in out_tables
        assert "gene_combined_pvalues_perturbed" in out_tables

    def test_global_group_min_tables_one(self):
        rows = [_make_row("tbl_a")]
        groups = ComputeGroupBuilder(rows).build()
        global_groups = [
            g
            for g in groups
            if g.out_table.startswith("gene_combined_pvalues_")
            and g.assay_filter is None
            and g.condition_filter is None
            and g.organism_filter is None
        ]
        assert len(global_groups) == 2  # one per direction
        for g in global_groups:
            assert g.min_tables == 1

    def test_filter_groups_have_min_tables_two(self):
        rows = [
            _make_row("tbl_a", assay="rnaseq"),
            _make_row("tbl_b", assay="rnaseq"),
        ]
        groups = ComputeGroupBuilder(rows).build()
        assay_groups = [g for g in groups if g.assay_filter == "rnaseq"]
        assert assay_groups, "expected per-assay groups"
        for g in assay_groups:
            assert g.min_tables == 2

    def test_pairwise_and_triple_combos(self):
        rows = [
            _make_row(
                "tbl_x",
                assay="rnaseq",
                condition="asd",
                organism="human",
            ),
        ]
        groups = ComputeGroupBuilder(rows).build()
        out_tables = {g.out_table for g in groups}
        # 2 directions × {global, A, D, O, A+D, A+O, D+O, A+D+O} = 16 groups
        assert len(groups) == 16
        # spot-check a few names
        assert "gene_combined_pvalues_rnaseq_target" in out_tables
        assert "gene_combined_pvalues_d_asd_target" in out_tables
        assert "gene_combined_pvalues_o_human_target" in out_tables
        assert "gene_combined_pvalues_rnaseq_d_asd_target" in out_tables
        assert "gene_combined_pvalues_rnaseq_o_human_target" in out_tables
        assert "gene_combined_pvalues_d_asd_o_human_target" in out_tables
        assert "gene_combined_pvalues_rnaseq_d_asd_o_human_target" in out_tables

    def test_comma_separated_keys_split(self):
        rows = [_make_row("tbl_a", assay="rnaseq, atacseq")]
        groups = ComputeGroupBuilder(rows).build()
        assays = {g.assay_filter for g in groups if g.assay_filter}
        assert assays == {"rnaseq", "atacseq"}

    def test_empty_keys_skipped(self):
        rows = [_make_row("tbl_a", assay=None, condition="", organism="  ")]
        groups = ComputeGroupBuilder(rows).build()
        # Only direction-level globals should remain
        filtered = [
            g for g in groups if g.assay_filter or g.condition_filter or g.organism_filter
        ]
        assert filtered == []

    def test_groups_use_table_quads(self):
        """ComputeGroup.tables drops the assay/condition/organism columns but
        keeps (table_name, pvalue_column, link_tables, effect_column)."""
        rows = [
            _make_row(
                "tbl_a", pvalue_col="pv", link="g:lt:target", effect_col="lfc",
            )
        ]
        groups = ComputeGroupBuilder(rows).build()
        for g in groups:
            for entry in g.tables:
                assert len(entry) == 4
                assert entry == ("tbl_a", "pv", "g:lt:target", "lfc")


# ===================================================================
# 10. TestGeneFlagger — direct unit tests for the flag classifier
# ===================================================================


def _make_flagger_db(rows: list[tuple[int, str | None, str | None]]):
    """In-memory central_gene with the (id, human_symbol, hgnc_id) shape."""
    conn = sqlite3.connect(":memory:")
    conn.execute(
        "CREATE TABLE central_gene ("
        "id INTEGER PRIMARY KEY, human_symbol TEXT, hgnc_id TEXT)"
    )
    for gid, sym, hgnc in rows:
        conn.execute(
            "INSERT INTO central_gene (id, human_symbol, hgnc_id) VALUES (?, ?, ?)",
            (gid, sym, hgnc),
        )
    conn.commit()
    return conn


class TestGeneFlagger:
    def test_no_flags_when_no_data(self):
        conn = _make_flagger_db([(1, "BRCA1", "HGNC:1100")])
        flagger = GeneFlagger.from_db(conn)
        assert flagger.flags_for(1) is None

    def test_no_hgnc_flag_when_id_missing(self):
        conn = _make_flagger_db([(1, "MYGENE", None)])
        flagger = GeneFlagger.from_db(conn)
        assert flagger.flags_for(1) == "no_hgnc"

    def test_hgnc_family_flag(self):
        flagger = GeneFlagger(
            symbol_lookup={1: "RPL5"},
            hgnc_id_lookup={1: "HGNC:10316"},
            hgnc_flags={"RPL5": "ribosomal"},
            nimh_genes=set(),
        )
        assert flagger.flags_for(1) == "ribosomal"

    def test_nimh_priority_flag(self):
        flagger = GeneFlagger(
            symbol_lookup={1: "BRCA1"},
            hgnc_id_lookup={1: "HGNC:1100"},
            hgnc_flags={},
            nimh_genes={"BRCA1"},
        )
        assert flagger.flags_for(1) == "nimh_priority"

    def test_combined_flags_sorted_comma_separated(self):
        flagger = GeneFlagger(
            symbol_lookup={1: "RPL5"},
            hgnc_id_lookup={1: None},
            hgnc_flags={"RPL5": "ribosomal,transcription_factor"},
            nimh_genes={"RPL5"},
        )
        # Flags merge from HGNC families + NIMH + missing-hgnc; alphabetized.
        assert flagger.flags_for(1) == (
            "nimh_priority,no_hgnc,ribosomal,transcription_factor"
        )

    def test_unknown_gene_id_with_no_hgnc_data(self):
        flagger = GeneFlagger(
            symbol_lookup={},
            hgnc_id_lookup={},
            hgnc_flags={},
            nimh_genes=set(),
        )
        # No symbol → not in NIMH; no hgnc id → no_hgnc fires.
        assert flagger.flags_for(99) == "no_hgnc"

    def test_from_db_skips_missing_paths(self, tmp_path: Path):
        conn = _make_flagger_db([(1, "BRCA1", "HGNC:1100")])
        # Pointing at non-existent paths should be silently ignored.
        flagger = GeneFlagger.from_db(
            conn,
            hgnc_path=tmp_path / "nope.tsv",
            nimh_csv_path=tmp_path / "nope.csv",
            tf_list_path=tmp_path / "nope.csv",
        )
        assert flagger.hgnc_flags == {}
        assert flagger.nimh_genes == set()
        assert flagger.flags_for(1) is None


# ===================================================================
# 11. TestRInputOutputBridging — _write_r_inputs / _parse_r_results
# ===================================================================


class TestWriteRInputs:
    def test_writes_collapsed_and_raw_csvs(self, tmp_path: Path):
        pvalues = CollectedPvalues.from_dicts(
            per_table={
                1: {"tbl_a": [0.01, 0.02]},  # min(0.01) * 2 = 0.02 collapsed
                2: {"tbl_a": [0.5], "tbl_b": [0.1]},
            },
            all_pvalues={1: [0.01, 0.02], 2: [0.5, 0.1]},
        )
        write_r_inputs(tmp_path, pvalues)

        collapsed = list(csv.DictReader(open(tmp_path / "collapsed_pvalues.csv")))
        # Gene 1 collapses to 0.02; gene 2 emits two rows (one per table).
        assert len(collapsed) == 3
        gene1_rows = [r for r in collapsed if r["gene_id"] == "1"]
        assert len(gene1_rows) == 1
        assert float(gene1_rows[0]["pvalue"]) == pytest.approx(0.02, rel=1e-10)

        raw = list(csv.DictReader(open(tmp_path / "raw_pvalues.csv")))
        # 2 raws for gene 1 + 2 raws for gene 2 = 4 rows.
        assert len(raw) == 4
        gene1_raws = sorted(float(r["pvalue"]) for r in raw if r["gene_id"] == "1")
        assert gene1_raws == pytest.approx([0.01, 0.02])

    def test_empty_pvalues_writes_only_headers(self, tmp_path: Path):
        write_r_inputs(tmp_path, CollectedPvalues())
        for name in ("collapsed_pvalues.csv", "raw_pvalues.csv"):
            rows = list(csv.reader(open(tmp_path / name)))
            assert rows == [["gene_id", "pvalue"]]


class TestParseRResults:
    def _write_results_csv(self, path: Path, rows: list[dict[str, str]]):
        cols = [
            "gene_id",
            "fisher_p",
            "fisher_fdr",
            "cauchy_p",
            "cauchy_fdr",
            "hmp_p",
            "hmp_fdr",
        ]
        with open(path, "w", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=cols)
            writer.writeheader()
            for row in rows:
                writer.writerow(row)

    def test_parses_full_row(self, tmp_path: Path):
        path = tmp_path / "results.csv"
        self._write_results_csv(
            path,
            [
                {
                    "gene_id": "7",
                    "fisher_p": "1e-3",
                    "fisher_fdr": "1e-2",
                    "cauchy_p": "3e-3",
                    "cauchy_fdr": "3e-2",
                    "hmp_p": "4e-3",
                    "hmp_fdr": "4e-2",
                }
            ],
        )
        out = parse_r_results(path)
        assert set(out.keys()) == {7}
        rec = out[7]
        assert rec.fisher_p == pytest.approx(1e-3)
        assert rec.fisher_fdr == pytest.approx(1e-2)
        assert rec.cauchy_p == pytest.approx(3e-3)
        assert rec.cauchy_fdr == pytest.approx(3e-2)
        assert rec.hmp_p == pytest.approx(4e-3)

    def test_na_inf_nan_become_none(self, tmp_path: Path):
        path = tmp_path / "results.csv"
        self._write_results_csv(
            path,
            [
                {
                    "gene_id": "1",
                    "fisher_p": "NA",
                    "fisher_fdr": "",
                    "cauchy_p": "-Inf",
                    "cauchy_fdr": "0.5",
                    "hmp_p": "0.25",
                    "hmp_fdr": "NA",
                }
            ],
        )
        out = parse_r_results(path)
        rec = out[1]
        assert rec.fisher_p is None
        assert rec.fisher_fdr is None
        assert rec.cauchy_p is None
        assert rec.cauchy_fdr == pytest.approx(0.5)
        assert rec.hmp_p == pytest.approx(0.25)
        assert rec.hmp_fdr is None

    def test_empty_results_csv(self, tmp_path: Path):
        path = tmp_path / "results.csv"
        self._write_results_csv(path, [])
        assert parse_r_results(path) == {}


# ===================================================================
# Per-table meta-analysis exclusion (#187)
# ===================================================================


def _data_tables_with_flag(conn: sqlite3.Connection) -> None:
    """data_tables with the include_in_meta_analysis column + two p-value
    tables, one of them flagged out (meta_analysis: false)."""
    conn.execute(
        """CREATE TABLE data_tables (
            table_name TEXT, pvalue_column TEXT, link_tables TEXT, assay TEXT,
            condition TEXT, organism_key TEXT, effect_column TEXT,
            include_in_meta_analysis INTEGER NOT NULL DEFAULT 1,
            why_excluded_from_meta_analysis TEXT
        )"""
    )
    conn.execute(
        "INSERT INTO data_tables (table_name, pvalue_column, link_tables, assay, "
        "include_in_meta_analysis) VALUES "
        "('gandal', 'pval', 'gene:gandal__link:target', 'expression', 1)"
    )
    conn.execute(
        "INSERT INTO data_tables (table_name, pvalue_column, link_tables, assay, "
        "include_in_meta_analysis, why_excluded_from_meta_analysis) VALUES "
        "('wamsley', 'pval', 'gene:wamsley__link:target', 'expression', 0, "
        "'Seurat cluster markers, not disease DEG')"
    )
    conn.commit()


class TestMetaAnalysisExclusion:
    def test_flagged_table_excluded_from_source_tables(self):
        """A table with include_in_meta_analysis=0 is dropped before collection."""
        conn = sqlite3.connect(":memory:")
        _data_tables_with_flag(conn)
        run = MetaAnalysisRun(conn, deg_assays={"expression", "perturbation_deg"})
        names = [r[0] for r in run._load_source_tables()]
        assert "gandal" in names
        assert "wamsley" not in names

    def test_missing_column_is_back_compatible(self):
        """A data_tables without the column (legacy DB / fixture) includes all
        p-value tables — the column guard must not raise."""
        conn = _make_test_db()  # data_tables here has no include_in_meta_analysis
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables, assay)"
            " VALUES ('tbl_a', 'pval', 'gene:tbl_a__link:target', 'expression')"
        )
        conn.commit()
        run = MetaAnalysisRun(conn, deg_assays=None)
        names = [r[0] for r in run._load_source_tables()]
        assert names == ["tbl_a"]


class TestRRunnerAndScriptHardening:
    def test_acat_github_ref_is_pinned(self) -> None:
        from processing.combined_pvalues import r_runner

        assert r_runner._ACAT_GITHUB_REF == "e737d7d188ba6731800c5e6971539ca6a3888405"
        assert r_runner._ACAT_GITHUB_REF in r_runner._MANUAL_INSTALL_HINT

    def test_ensure_r_packages_repairs_user_lib_perms_and_pins_acat(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        import os
        import stat

        from processing.combined_pvalues import r_runner

        rlib = tmp_path / "r" / "lib"
        monkeypatch.setattr(r_runner, "_R_USER_LIB", rlib)
        seen_cmds: list[list[str]] = []

        def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
            seen_cmds.append(cmd)
            if "install.packages" in cmd[-1] and "ACAT" not in cmd[-1]:
                pkg_dir = rlib / "poolr" / "libs"
                pkg_dir.mkdir(parents=True, exist_ok=True)
                os.chmod(rlib, 0o755)
                os.chmod(rlib / "poolr", 0o755)
                os.chmod(pkg_dir, 0o755)
                so_file = pkg_dir / "poolr.so"
                so_file.write_bytes(b"ELF")
                os.chmod(so_file, 0o755)
                desc = rlib / "poolr" / "DESCRIPTION"
                desc.write_text("Package: poolr\n")
                os.chmod(desc, 0o644)
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if "remotes::install_github" in cmd[-1]:
                return subprocess.CompletedProcess(cmd, 0, "", "")
            # First library(...) check and ACAT check fail; final verify succeeds.
            if len(seen_cmds) in (1, 3):
                return subprocess.CompletedProcess(cmd, 1, "", "missing")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        monkeypatch.setattr(r_runner.subprocess, "run", fake_run)
        old_umask = os.umask(0o022)
        try:
            ok = r_runner._ensure_r_packages("/usr/bin/Rscript")
        finally:
            os.umask(old_umask)

        assert ok is True
        assert any(
            'ref="e737d7d188ba6731800c5e6971539ca6a3888405"' in c[-1]
            for c in seen_cmds
        )
        assert stat.S_IMODE(rlib.stat().st_mode) == 0o2775
        assert stat.S_IMODE((rlib / "poolr" / "libs" / "poolr.so").stat().st_mode) == 0o775
        assert stat.S_IMODE((rlib / "poolr" / "DESCRIPTION").stat().st_mode) == 0o664

    def test_ensure_r_packages_timeout_returns_false(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from processing.combined_pvalues import r_runner

        monkeypatch.setattr(r_runner, "_R_USER_LIB", tmp_path / "r" / "lib")

        def boom(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
            raise subprocess.TimeoutExpired(cmd="Rscript", timeout=30)

        monkeypatch.setattr(r_runner.subprocess, "run", boom)
        assert r_runner._ensure_r_packages("/usr/bin/Rscript") is False

    def test_call_r_combine_timeout_raises_runtime_error(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from processing.combined_pvalues import r_runner

        monkeypatch.setattr(r_runner, "prepare_r", lambda: "/usr/bin/Rscript")

        def boom(*_args: Any, **_kwargs: Any) -> subprocess.CompletedProcess[str]:
            raise subprocess.TimeoutExpired(cmd="Rscript", timeout=600)

        monkeypatch.setattr(r_runner.subprocess, "run", boom)
        pv = CollectedPvalues.from_dicts({1: {"t": [0.01]}}, {1: [0.01]})
        with pytest.raises(RuntimeError, match="timed out"):
            call_r_combine(pv, use_cache=False)

    def test_runner_orders_source_tables_and_rejects_bad_schema(self) -> None:
        conn = _make_test_db()
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables, assay) "
            "VALUES ('z_tbl', 'pval', 'g:z__l:target', 'expression')"
        )
        conn.execute(
            "INSERT INTO data_tables (table_name, pvalue_column, link_tables, assay) "
            "VALUES ('a_tbl', 'pval', 'g:a__l:target', 'expression')"
        )
        conn.commit()
        run = MetaAnalysisRun(conn, deg_assays=None)
        assert [r[0] for r in run._load_source_tables()] == ["a_tbl", "z_tbl"]

        with pytest.raises(ValueError, match="Invalid SQL identifier"):
            MetaAnalysisRun(conn, src_schema="bad;schema")

    @requires_r
    def test_r_script_filters_na_and_nonpositive_pvalues_without_crashing(
        self, tmp_path: Path
    ) -> None:
        from processing.combined_pvalues import r_runner

        (tmp_path / "collapsed_pvalues.csv").write_text(
            "gene_id,pvalue\n1,NA\n1,0.0\n1,-0.1\n1,0.01\n1,0.02\n2,NA\n2,0.0\n"
        )
        (tmp_path / "raw_pvalues.csv").write_text(
            "gene_id,pvalue\n1,NA\n1,0.0\n1,-0.1\n1,0.01\n1,0.02\n2,NA\n2,0.0\n"
        )
        proc = subprocess.run(
            ["Rscript", str(r_runner._R_SCRIPT), str(tmp_path)],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        assert proc.returncode == 0, proc.stderr
        parsed = parse_r_results(tmp_path / "results.csv")
        assert parsed[1].fisher_p is not None and 0 < parsed[1].fisher_p < 1
        assert parsed[1].cauchy_p is not None and 0 < parsed[1].cauchy_p < 1
        assert parsed[1].hmp_p is not None and 0 < parsed[1].hmp_p < 1
        assert parsed[2].fisher_p is None
        assert parsed[2].cauchy_p is None
        assert parsed[2].hmp_p is None
