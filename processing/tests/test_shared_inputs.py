"""Tests for shared/global-input handling (issue #205).

Network-free: covers the actionable error raised when a shared gene-reference
input is missing, and the config-driven discovery of which shared inputs
`sspsygene pull-data` should pull. The actual rsync/SSH transfer needs a live
server and isn't unit-tested here.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from processing.pull_data import _shared_input_relpaths
from processing.shared_inputs import require_shared_input


def test_require_shared_input_passes_through_existing(tmp_path: Path) -> None:
    f = tmp_path / "hgnc.txt"
    f.write_text("present\n")
    assert require_shared_input(f) == f


def test_require_shared_input_message_points_at_pull_data(tmp_path: Path) -> None:
    missing = tmp_path / "homology" / "hgnc_complete_set.txt"
    with pytest.raises(FileNotFoundError) as exc:
        require_shared_input(missing, description="HGNC complete set")
    msg = str(exc.value)
    assert "HGNC complete set" in msg
    assert str(missing) in msg
    # The whole point of the ticket: tell the wrangler how to fix it.
    assert "sspsygene pull-data" in msg


def test_shared_input_relpaths_reads_gene_map_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text(
        json.dumps(
            {
                "gene_map_files": {
                    "hgnc": "homology/hgnc_complete_set.txt",
                    "mgi": "homology/MGI_EntrezGene.rpt",
                    # duplicate value should be de-duped
                    "mgi_again": "homology/MGI_EntrezGene.rpt",
                    "empty": "",
                }
            }
        )
    )
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(cfg))
    assert _shared_input_relpaths() == [
        "homology/hgnc_complete_set.txt",
        "homology/MGI_EntrezGene.rpt",
    ]


def test_shared_input_relpaths_missing_config_is_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("SSPSYGENE_CONFIG_JSON", raising=False)
    assert _shared_input_relpaths() == []


def test_shared_input_relpaths_flattens_list_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text(
        json.dumps(
            {
                "gene_map_files": {
                    "gencode_gtf_files": [
                        "homology/a.gtf.gz",
                        "homology/b.gtf.gz",
                    ],
                    "dup": "homology/a.gtf.gz",
                    "none_val": None,
                    "empty_list": [],
                }
            }
        )
    )
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(cfg))
    assert _shared_input_relpaths() == [
        "homology/a.gtf.gz",
        "homology/b.gtf.gz",
    ]


def test_shared_input_relpaths_flattens_nested_lists_and_tuples(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text(
        json.dumps(
            {
                "gene_map_files": {
                    "nested_lists": [
                        ["homology/nested1.txt", "homology/nested2.txt"],
                        [],
                        [None, "", ["homology/deep.txt"]],
                    ],
                    "dup": "homology/nested1.txt",
                    "empty_tuple_list": [()],
                }
            }
        )
    )
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(cfg))
    assert _shared_input_relpaths() == [
        "homology/nested1.txt",
        "homology/nested2.txt",
        "homology/deep.txt",
    ]

    # Exercise runtime tuple nesting as well (JSON deserializes to list).
    monkeypatch.setattr(
        json,
        "load",
        lambda _f: {
            "gene_map_files": {
                "nested_tuples": (
                    "homology/c1.txt",
                    ("homology/c2.txt", "homology/c3.txt"),
                    (),
                    (None, ""),
                ),
                "nested_mixed": [["homology/c2.txt", ("homology/c4.txt",)]],
            }
        },
    )
    assert _shared_input_relpaths() == [
        "homology/c1.txt",
        "homology/c2.txt",
        "homology/c3.txt",
        "homology/c4.txt",
    ]


def test_shared_input_relpaths_real_config_json(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    real_cfg = (
        Path(__file__).resolve().parents[1]
        / "src"
        / "processing"
        / "config.json"
    )
    monkeypatch.setenv("SSPSYGENE_CONFIG_JSON", str(real_cfg))
    relpaths = _shared_input_relpaths()
    assert "homology/gencode.v38.basic.annotation.gtf.gz" in relpaths
    assert "homology/gencode.v38.long_noncoding_RNAs.gtf.gz" in relpaths
