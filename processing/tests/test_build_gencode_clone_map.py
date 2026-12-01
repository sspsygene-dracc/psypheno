"""Unit tests for processing.build_gencode_clone_map.build_clone_map."""

from __future__ import annotations

import csv
import gzip
from pathlib import Path

from processing.build_gencode_clone_map import build_clone_map


def _write_gtf_gz(path: Path, lines: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wt", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def _write_hgnc_tsv(path: Path, rows: list[tuple[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        writer = csv.writer(fh, delimiter="\t", lineterminator="\n")
        writer.writerow(["symbol", "ensembl_gene_id"])
        writer.writerows(rows)


def _gtf_line(feature_type: str, gene_id: str, gene_name: str) -> str:
    attrs = f'gene_id "{gene_id}"; gene_name "{gene_name}";'
    return f"chr1\tHAVANA\t{feature_type}\t1\t100\t.\t+\t.\t{attrs}"


def test_build_clone_map_precedence_and_first_gtf_wins(tmp_path: Path) -> None:
    gtf_lncrna = tmp_path / "lncrna.gtf.gz"
    gtf_basic = tmp_path / "basic.gtf.gz"
    hgnc = tmp_path / "hgnc.tsv"
    out = tmp_path / "gencode_clone_map.tsv"

    _write_hgnc_tsv(
        hgnc,
        [
            ("LINC00115", "ENSG00000225880"),
            ("SYMB_AC", "ENSG00000299999"),
            ("IGNORED_NULL", "null"),
        ],
    )

    # lncRNA GTF: RP11-123A1.2 -> ENSG00000225880.3 (matches HGNC)
    #             CTD-999Z9.1 -> ENSG00000277777.2 (no HGNC -> current_ensg)
    _write_gtf_gz(
        gtf_lncrna,
        [
            "##description: header comment",
            _gtf_line("transcript", "ENSG00000225880.3", "RP11-555X5.1"),
            _gtf_line("gene", "ENSG00000225880.3", "RP11-123A1.2"),
            _gtf_line("gene", "ENSG00000277777.2", "CTD-999Z9.1"),
            _gtf_line("gene", "ENSG00000141510.1", "TP53"),  # not a clone
        ],
    )

    # basic GTF: duplicates RP11-123A1.2 with a different ENSG (must lose to lncRNA GTF),
    #            adds AC000001.1 -> ENSG00000299999.1 (HGNC beats AC),
    #            adds AL000002.1 -> ENSG00000288888.1 (ENSG beats AC).
    _write_gtf_gz(
        gtf_basic,
        [
            _gtf_line("gene", "ENSG00000277777.2", "RP11-123A1.2"),
            _gtf_line("gene", "ENSG00000299999.1", "AC000001.1"),
            _gtf_line("gene", "ENSG00000288888.1", "AL000002.1"),
        ],
    )

    counts = build_clone_map(
        gtf_paths=[gtf_lncrna, gtf_basic],
        hgnc_file=hgnc,
        out_path=out,
    )

    assert counts == {
        "hgnc_symbol": 2,
        "current_ensg": 2,
        "current_ac_accession": 0,
    }

    with open(out, encoding="utf-8", newline="") as fh:
        rows = list(csv.reader(fh, delimiter="\t"))

    assert rows == [
        ["clone_name", "resolution", "kind"],
        ["AC000001.1", "SYMB_AC", "hgnc_symbol"],
        ["AL000002.1", "ENSG00000288888", "current_ensg"],
        ["CTD-999Z9.1", "ENSG00000277777", "current_ensg"],
        ["RP11-123A1.2", "LINC00115", "hgnc_symbol"],
    ]
