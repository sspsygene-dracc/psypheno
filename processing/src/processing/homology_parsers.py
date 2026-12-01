from __future__ import annotations

import csv
import gzip
import logging
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path

from processing.types.ensembl_gene import EnsemblGene
from processing.types.entrez_gene import EntrezGene
from processing.types.mgi_accession_id import MGIAccessionID

logger = logging.getLogger(__name__)

MGI_ENTREZ_HEADER = [
    "MGI Marker Accession ID",
    "Marker Symbol",
    "Status",
    "Marker Name",
    "cM Position",
    "Chromosome",
    "Type",
    "Secondary Accession IDs",
    "Entrez Gene ID",
    "Synonyms",
    "Feature Types",
    "Genome Coordinate Start",
    "Genome Coordinate End",
    "Strand",
    "BioTypes",
]

MGI_ELEM_TYPES = {
    "Complex/Cluster/Region",
    "BAC/YAC end",
    "Cytogenetic Marker",
    "QTL",
    "Transgene",
    "Pseudogene",
    "DNA Segment",
    "Gene",
    "Other Genome Feature",
}


@dataclass(frozen=True)
class HgncRecord:
    symbol: str | None
    entrez_gene: EntrezGene | None
    ensembl_gene: EnsemblGene | None
    hgnc_id: str | None
    synonyms: set[str]


@dataclass(frozen=True)
class MgiParseResult:
    rows: list[dict[str, str]]
    withdrawn_map: dict[str, set[str]]


def parse_hgnc_file(fname: Path) -> list[HgncRecord]:
    def get_entrez_id(row: dict[str, str]) -> int | None:
        entrez_id_str = row["entrez_id"]
        if entrez_id_str == "" or entrez_id_str == "null":
            return None
        return int(entrez_id_str)

    def get_ensembl_gene_id(row: dict[str, str]) -> EnsemblGene | None:
        ensembl_id_str = row["ensembl_gene_id"]
        if ensembl_id_str == "" or ensembl_id_str == "null":
            return None
        return EnsemblGene(ensembl_id_str)

    rows: list[dict[str, str]] = []
    with open(fname, encoding="utf-8") as f:
        reader = csv.DictReader(f, delimiter="\t")
        for row in reader:
            rows.append(row)

    symbols: set[str] = {row["symbol"] for row in rows if row["symbol"]}
    records: list[HgncRecord] = []
    for row in rows:
        synonyms = {
            s for s in (row["prev_symbol"] or "").split("|") if s
        } - symbols
        entrez_id = get_entrez_id(row)
        ensembl_gene_id = get_ensembl_gene_id(row)
        symbol = row["symbol"] or None
        records.append(
            HgncRecord(
                symbol=symbol,
                entrez_gene=(
                    EntrezGene(entrez_id) if entrez_id is not None else None
                ),
                ensembl_gene=ensembl_gene_id,
                hgnc_id=(
                    row["hgnc_id"]
                    if (row["hgnc_id"] and row["hgnc_id"] != "null")
                    else None
                ),
                synonyms=synonyms,
            )
        )
    return records


def parse_alliance_best_orthologs(path: Path) -> dict[str, set[str]]:
    """MGI id -> HGNC ids that are its Alliance best *and* best-reverse
    human ortholog. Reads the mouse–human subset of the Alliance combined
    orthology file (gzip or plain TSV, `#` comment lines allowed)."""
    opener = gzip.open if path.suffix == ".gz" else open
    best: dict[str, set[str]] = defaultdict(set)
    with opener(path, "rt", encoding="utf-8") as f:
        rows = csv.DictReader(
            (line for line in f if not line.startswith("#")), delimiter="\t"
        )
        for row in rows:
            if row.get("IsBestScore") != "Yes" or row.get("IsBestRevScore") != "Yes":
                continue
            g1, g2 = row["Gene1ID"], row["Gene2ID"]
            if g1.startswith("MGI:") and g2.startswith("HGNC:"):
                best[g1].add(g2)
            elif g1.startswith("HGNC:") and g2.startswith("MGI:"):
                best[g2].add(g1)
    return best


def parse_mgi_homology_file(
    alliance_homology_fname: Path,
) -> tuple[
    dict[MGIAccessionID, set[str]],
    dict[MGIAccessionID, str],
    dict[MGIAccessionID, set[EnsemblGene]],
]:
    mgi_accession_id_to_hgnc: dict[MGIAccessionID, set[str]] = defaultdict(set)
    mouse_symbol_by_mgi: dict[MGIAccessionID, str] = {}
    mgi_accession_id_to_ensembl: dict[MGIAccessionID, set[EnsemblGene]] = (
        defaultdict(set)
    )
    with open(alliance_homology_fname, encoding="utf-8") as f:
        reader = csv.DictReader(f, delimiter="\t")
        for row in reader:
            mgi_accession_id = MGIAccessionID(row["MGI Accession ID"])
            mouse_symbol_by_mgi[mgi_accession_id] = row["Marker Symbol"]
            # One row per mouse gene; several human orthologs come
            # pipe-separated in one field ("HGNC:9110|HGNC:9111|HGNC:9109").
            for hgnc_id in row["HGNC ID"].split("|"):
                hgnc_id = hgnc_id.strip()
                if hgnc_id and hgnc_id != "null":
                    mgi_accession_id_to_hgnc[mgi_accession_id].add(hgnc_id)
            ensembl_id_str = row["Ensembl Gene ID"]
            if not (ensembl_id_str == "" or ensembl_id_str == "null"):
                assert ensembl_id_str.startswith(
                    "ENSMUSG"
                ), f"Invalid Ensembl ID: {ensembl_id_str} for MGI Accession ID {mgi_accession_id}"
                ensembl_id = EnsemblGene(ensembl_id_str)
                mgi_accession_id_to_ensembl[mgi_accession_id].add(ensembl_id)
    return mgi_accession_id_to_hgnc, mouse_symbol_by_mgi, mgi_accession_id_to_ensembl


def resolve_multi_orthologs(
    symbol_by_hgnc: dict[str, str],
    mouse_symbol_by_mgi: dict[MGIAccessionID, str],
    mgi_accession_id_to_hgnc: dict[MGIAccessionID, set[str]],
    best_orthologs: dict[str, set[str]],
) -> tuple[dict[MGIAccessionID, set[str]], dict[MGIAccessionID, set[str]]]:
    """Reduce each mouse gene's human orthologs to at most one.

    Returns ``(resolved, unresolved_orthologs)``.
    """
    unresolved_orthologs: dict[MGIAccessionID, set[str]] = {}
    resolved: dict[MGIAccessionID, set[str]] = {}
    counts = {"best": 0, "symbol": 0, "unresolved": 0}
    for mgi, hgnc_ids in mgi_accession_id_to_hgnc.items():
        if len(hgnc_ids) <= 1:
            resolved[mgi] = hgnc_ids
            continue
        best = hgnc_ids & best_orthologs.get(str(mgi), set())
        if len(best) == 1:
            resolved[mgi] = best
            counts["best"] += 1
            continue
        mouse_symbol = mouse_symbol_by_mgi.get(mgi, "")
        pool = best or hgnc_ids
        same = {
            h for h in pool if symbol_by_hgnc.get(h, "").upper() == mouse_symbol.upper()
        }
        if mouse_symbol and len(same) == 1:
            resolved[mgi] = same
            counts["symbol"] += 1
            continue
        unresolved_orthologs[mgi] = hgnc_ids
        resolved[mgi] = set()
        counts["unresolved"] += 1
    logger.info(
        "Mouse genes with several human orthologs: %d by Alliance best match, "
        "%d by same symbol, %d left mouse-only",
        counts["best"],
        counts["symbol"],
        counts["unresolved"],
    )
    return resolved, unresolved_orthologs


def parse_mgi_file(mgi_fname: Path) -> MgiParseResult:
    rows: list[dict[str, str]] = []
    withdrawn_map: dict[str, set[str]] = defaultdict(set)

    with open(mgi_fname, encoding="utf-8") as f:
        reader = csv.DictReader(f, delimiter="\t", fieldnames=MGI_ENTREZ_HEADER)
        for row in reader:
            status = row["Status"]
            assert status in {"O", "W"}
            if status == "W":
                marker_name = row["Marker Name"]
                if " = " in marker_name:
                    symbol = marker_name.split("=")[1].strip()
                    withdrawn_map[symbol].add(row["Marker Symbol"])
                continue
            elem_type = row["Type"]
            assert elem_type in MGI_ELEM_TYPES
            rows.append(row)
    return MgiParseResult(rows=rows, withdrawn_map=withdrawn_map)
