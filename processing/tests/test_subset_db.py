"""`subset-db` against the mini fixture (#225).

The fixture's two datasets differ in `deployTo` — mini_perturb is
[dev, int, prod], mini_embargoed is [dev] — and they deliberately overlap: some
genes appear in both (a prod subset must keep them but shrink num_datasets),
some only in the dev-only one (a prod subset must drop them entirely).

The claim under test is equivalence: subsetting the superset must produce the
same thing as building only the prod datasets from scratch. That is what makes
"build once on dev, subset at promotion" safe.
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import stat
import zipfile
from pathlib import Path

import pytest

from processing.config import get_sspsygene_config
from processing.destination_guard import (
    DestinationGuardError,
    verify_destination,
)
from processing.sq_load import load_db
from processing.subset_db import SubsetError, subset_db

MEMBER = "mini_perturb_deg"
EMBARGOED = "mini_embargoed_deg"


def _build_superset(config) -> Path:
    load_db(
        config.out_db,
        config.tables_config.tables,
        assay_types=config.global_config.get("assayTypes", {}),
        condition_types=config.global_config.get("conditionTypes", {}),
        organism_types=config.global_config.get("organismTypes", {}),
        modalities=config.global_config.get("modalities", []),
        skip_missing=False,
        no_index=True,
        data_dir=config.base_dir,
        skip_gene_descriptions=True,
    )
    return config.out_db


def _rows(db: Path, sql: str) -> set[tuple]:
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return {tuple(r) for r in conn.execute(sql)}
    finally:
        conn.close()


def _scalar(db: Path, sql: str):
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return conn.execute(sql).fetchone()[0]
    finally:
        conn.close()


@pytest.fixture(scope="session")
def _superset_cache_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return tmp_path_factory.mktemp("subset-superset-cache")


@pytest.fixture
def superset(
    mini_fixture: Path, _superset_cache_dir: Path
) -> tuple[Path, Path]:
    """(built superset DB, dataset config root).

    `mini_fixture` stays function-scoped — it owns the SSPSYGENE_* env and the
    module-cache resets, which tests do depend on being fresh. Only the
    expensive build result (DB + exports/) is reused.
    """
    config = get_sspsygene_config()
    cached_db = _superset_cache_dir / "mini.db"
    cached_exports = _superset_cache_dir / "exports"
    if not cached_db.exists():
        _build_superset(config)
        shutil.copy2(config.out_db, cached_db)
        if config.exports_dir.exists():
            shutil.copytree(config.exports_dir, cached_exports)
    else:
        shutil.copy2(cached_db, config.out_db)
        if cached_exports.exists():
            shutil.copytree(cached_exports, config.exports_dir)
    return config.out_db, config.base_dir / "datasets"


def test_prod_subset_keeps_only_the_prod_dataset(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)

    assert _rows(src, "SELECT table_name FROM data_tables") == {
        (MEMBER,),
        (EMBARGOED,),
    }
    assert _rows(out, "SELECT table_name FROM data_tables") == {(MEMBER,)}

    # Fail-closed: the dev-only table is not merely hidden, it is absent.
    objects = _rows(out, "SELECT name FROM sqlite_master WHERE type='table'")
    names = {o[0] for o in objects}
    assert EMBARGOED not in names
    assert not any(n.startswith(f"{EMBARGOED}__") for n in names)
    assert f"{MEMBER}__gene" in names


def test_prod_subset_passes_its_own_destination_check(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)
    verify_destination(out, "prod", config_root=config_root)

    # ...and the superset it came from is, correctly, NOT valid for prod.
    with pytest.raises(DestinationGuardError):
        verify_destination(src, "prod", config_root=config_root)


def test_shared_genes_survive_with_a_shrunken_dataset_list(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """Tcf4 is in both fixtures. It must survive the prod subset, and its
    dataset_names / num_datasets must no longer mention the dev-only table."""
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)

    before = _rows(
        src,
        "SELECT dataset_names, num_datasets FROM central_gene WHERE id IN "
        "(SELECT central_gene_id FROM central_gene_usage "
        " WHERE matched_name = 'Tcf4')",
    )
    after = _rows(
        out,
        "SELECT dataset_names, num_datasets FROM central_gene WHERE id IN "
        "(SELECT central_gene_id FROM central_gene_usage "
        " WHERE matched_name = 'Tcf4')",
    )
    assert before and after, "Tcf4 must be present in both"
    assert any(EMBARGOED in (names or "") for names, _ in before)
    assert not any(EMBARGOED in (names or "") for names, _ in after)
    for names, n in after:
        assert n == len({x for x in (names or "").split(",") if x})


def test_genes_only_in_the_dev_only_dataset_are_dropped(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """Pax6 appears only in mini_embargoed; Gm88888 is its record_values stub.
    Neither may survive into prod — including the manually-added stub, which
    is why the stub path records usages at all."""
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)

    for name in ("Pax6", "Gm88888", "NonTarget2"):
        assert _scalar(
            src,
            "SELECT count(*) FROM central_gene_usage "
            f"WHERE matched_name = '{name}'",
        ), f"{name} should exist in the superset"
        assert not _scalar(
            out,
            "SELECT count(*) FROM central_gene_usage "
            f"WHERE matched_name = '{name}'",
        ), f"{name} must not survive into prod"

    # The prod-only stubs are untouched.
    assert _scalar(
        out,
        "SELECT count(*) FROM central_gene_usage "
        "WHERE matched_name IN ('Gm99999', 'NonTarget1')",
    )


def test_subset_matches_a_from_scratch_prod_only_build(
    superset: tuple[Path, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The equivalence the whole build-once/subset-at-promote design rests on.

    Compared on natural keys and with the comma-joined columns normalized:
    `central_gene.id` is a positional surrogate (`row_id = len(entries)`), so
    manually-added stub entries are numbered differently when a dataset is
    absent from the build entirely, and `dataset_names` / `mouse_symbols` are
    `",".join(<set>)`, whose order differs between any two builds.
    """
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)

    # Build a prod-only DB from scratch, from a PRIVATE copy of the data root
    # with the dev-only dataset removed. Deleting from `config_root` directly
    # would mutate the session-scoped mini_data_root and leak into whichever
    # test runs next.
    import shutil

    from processing import central_gene_table as cgt
    from processing import config as config_module

    private_root = tmp_path / "prod-only-root"
    shutil.copytree(config_root.parent, private_root, symlinks=True)
    shutil.rmtree(private_root / "datasets" / "mini_embargoed")
    monkeypatch.setenv("SSPSYGENE_DATA_DIR", str(private_root))
    config_module.get_sspsygene_config.cache_clear()
    cgt._CENTRAL_GENE_TABLE = None
    scratch_config = get_sspsygene_config()
    scratch = tmp_path / "scratch.db"
    scratch_config.out_db = scratch
    _build_superset(scratch_config)

    assert _rows(out, "SELECT table_name FROM data_tables") == _rows(
        scratch, "SELECT table_name FROM data_tables"
    )

    def genes(db: Path) -> dict:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        try:
            out_map = {}
            for (
                sym,
                hgnc,
                entrez,
                mouse,
                hsyn,
                msyn,
                names,
                n,
                manual,
                kind,
            ) in conn.execute(
                "SELECT human_symbol, hgnc_id, human_entrez_gene, mouse_symbols,"
                " human_synonyms, mouse_synonyms, dataset_names, num_datasets,"
                " manually_added, kind FROM central_gene"
            ):
                split = lambda v: tuple(  # noqa: E731
                    sorted(x for x in (v or "").split(",") if x)
                )
                out_map[(sym, hgnc, entrez, kind, manual)] = (
                    split(mouse),
                    split(hsyn),
                    split(msyn),
                    split(names),
                    n,
                )
            return out_map
        finally:
            conn.close()

    assert genes(out) == genes(scratch)

    for sql in (
        "SELECT matched_name, table_name, species FROM central_gene_usage",
        "SELECT species, synonym FROM extra_gene_synonyms",
        "SELECT symbol FROM extra_mouse_symbols",
        "SELECT ensembl_id, symbol, species FROM ensembl_to_symbol",
        "SELECT table_name, date, message FROM changelog_entries",
        "SELECT path FROM export_files",
    ):
        assert _rows(out, sql) == _rows(scratch, sql), sql


def test_exports_are_regenerated_without_the_dev_only_dataset(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """Subset exports hardlink allowed per-table artifacts from dev, rebuild
    filtered manifest / ensembl_to_symbol / all-tables.zip, and enforce 02775/0664."""
    src, config_root = superset
    out = tmp_path / "prod.db"
    old_umask = os.umask(0o022)
    try:
        subset_db(src, out, "prod", config_root=config_root)
    finally:
        os.umask(old_umask)

    paths = {p for (p,) in _rows(out, "SELECT path FROM export_files")}
    assert f"tables/{MEMBER}.tsv" in paths
    assert not any(EMBARGOED in p for p in paths)

    src_exports = src.parent / "exports"
    dst_exports = out.parent / "exports"
    assert dst_exports.is_dir()
    assert stat.S_IMODE(dst_exports.stat().st_mode) == 0o2775
    assert stat.S_IMODE((dst_exports / "tables").stat().st_mode) == 0o2775
    assert stat.S_IMODE((dst_exports / "all-tables.zip").stat().st_mode) == 0o664
    assert (dst_exports / "tables" / f"{MEMBER}.tsv").stat().st_ino == (
        src_exports / "tables" / f"{MEMBER}.tsv"
    ).stat().st_ino
    assert not (dst_exports / "tables" / f"{EMBARGOED}.tsv").exists()

    manifest = (dst_exports / "manifest.tsv").read_text(encoding="utf-8")
    assert MEMBER in manifest
    assert EMBARGOED not in manifest

    with zipfile.ZipFile(dst_exports / "all-tables.zip") as zf:
        members = zf.namelist()
    assert any(MEMBER in m for m in members)
    assert not any(EMBARGOED in m for m in members)


def test_subset_to_sibling_prod_db_isolates_exports_dir(
    superset: tuple[Path, Path],
) -> None:
    src, config_root = superset
    dev_exports = src.parent / "exports"
    dev_manifest_before = (dev_exports / "manifest.tsv").read_bytes()

    sibling_prod = src.with_name(f"{src.stem}-prod{src.suffix}")
    subset_db(src, sibling_prod, "prod", config_root=config_root)

    prod_exports = src.parent / f"{src.stem}-prod-exports"
    assert prod_exports.is_dir()
    assert (prod_exports / "tables" / f"{MEMBER}.tsv").is_file()
    assert not (prod_exports / "tables" / f"{EMBARGOED}.tsv").exists()
    assert (dev_exports / "manifest.tsv").read_bytes() == dev_manifest_before
    assert (dev_exports / "tables" / f"{EMBARGOED}.tsv").is_file()


def test_subset_keeps_the_superset_build_uuid(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """It is the same build, so the meta / overview DBs promoted beside it must
    still match (#225)."""
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)
    assert _scalar(
        out, "SELECT value FROM build_info WHERE key = 'build_uuid'"
    ) == _scalar(src, "SELECT value FROM build_info WHERE key = 'build_uuid'")


def test_refuses_an_unknown_table_it_cannot_classify(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """The fail-closed rule: a table added to the build after this module was
    written stops the promotion rather than being copied or dropped silently."""
    src, config_root = superset
    conn = sqlite3.connect(src)
    conn.execute("CREATE TABLE some_new_pipeline_table (x INTEGER)")
    conn.commit()
    conn.close()

    with pytest.raises(SubsetError, match="does not know how to classify"):
        subset_db(src, tmp_path / "prod.db", "prod", config_root=config_root)


def test_refuses_a_destination_with_no_members(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """Nothing labelled for int, so an int subset would be empty."""
    src, config_root = superset
    conn = sqlite3.connect(src)
    conn.execute("DELETE FROM dataset_destinations WHERE destination = 'int'")
    conn.commit()
    conn.close()
    with pytest.raises(SubsetError, match="no table"):
        subset_db(src, tmp_path / "int.db", "int", config_root=config_root)


def test_refuses_to_subset_onto_itself(
    superset: tuple[Path, Path],
) -> None:
    src, config_root = superset
    with pytest.raises(SubsetError, match="onto itself"):
        subset_db(src, src, "prod", config_root=config_root)


def test_leaves_no_staging_file_behind(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    src, config_root = superset
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)
    assert out.exists()
    for suffix in (".new", ".new-wal", ".new-shm", "-wal", "-shm"):
        assert not out.with_name(out.name + suffix).exists(), suffix


# --- link-only papers (#242) --------------------------------------------------

def _add_link_only(src: Path, config_root: Path, tmp_path: Path) -> Path:
    """Two link-only datasets — one public, one dev-only — in a copy of the
    config root and in the superset. Returns the new config root."""
    import shutil

    import yaml

    from processing.sq_load import load_link_only_publications
    from processing.types.link_only_publication import LinkOnlyPublication

    root = tmp_path / "datasets"
    shutil.copytree(config_root, root)
    entries = []
    for dataset, deploy_to in (
        ("public_browser", ["dev", "int", "prod"]),
        ("embargoed_browser", ["dev"]),
    ):
        body = {
            "deployTo": deploy_to,
            "publication": {"doi": f"10.1/{dataset}", "title": dataset},
            "links": [{"url": f"https://{dataset}.cells.ucsc.edu"}],
        }
        (root / dataset).mkdir()
        (root / dataset / "config.yaml").write_text(yaml.safe_dump(body))
        entries.append(
            LinkOnlyPublication.from_yaml(
                body, dataset=dataset, deploy_to=deploy_to, yaml_path=root
            )
        )
    conn = sqlite3.connect(src)
    try:
        conn.execute("DROP TABLE link_only_publications")
        load_link_only_publications(conn, entries)
    finally:
        conn.close()
    return root


def test_link_only_rows_are_scoped_by_their_deploy_to(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    src, config_root = superset
    root = _add_link_only(src, config_root, tmp_path)
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=root)
    assert _rows(out, "SELECT dataset FROM link_only_publications") == {
        ("public_browser",)
    }
    verify_destination(out, "prod", config_root=root)


def test_guard_rejects_a_leaked_link_only_row(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    src, config_root = superset
    root = _add_link_only(src, config_root, tmp_path)
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=root)
    conn = sqlite3.connect(out)
    try:
        conn.execute(
            "INSERT INTO link_only_publications (dataset, deploy_to, links, "
            "publication_doi) VALUES ('embargoed_browser', 'dev', '[]', '10.1/x')"
        )
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(DestinationGuardError, match="NOT labelled for prod"):
        verify_destination(out, "prod", config_root=root)


def test_guard_rejects_a_missing_link_only_row(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    src, config_root = superset
    root = _add_link_only(src, config_root, tmp_path)
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=root)
    conn = sqlite3.connect(out)
    try:
        conn.execute("DELETE FROM link_only_publications")
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(DestinationGuardError, match="MISSING 1 dataset"):
        verify_destination(out, "prod", config_root=root)


def test_candidate_orthologs_are_copied_verbatim(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    """central_gene.candidate_human_orthologs is a property of the gene, not of
    the datasets, so a surviving gene keeps it unchanged."""
    src, config_root = superset
    value = '[{"hgnc_id": "HGNC:1", "symbol": "FOO1", "central_gene_id": 1}]'
    conn = sqlite3.connect(src)
    try:
        gene_id = conn.execute(
            "SELECT central_gene_id FROM central_gene_usage "
            "WHERE matched_name = 'Tcf4' LIMIT 1"
        ).fetchone()[0]
        conn.execute(
            "UPDATE central_gene SET candidate_human_orthologs = ? WHERE id = ?",
            (value, gene_id),
        )
        conn.commit()
    finally:
        conn.close()
    out = tmp_path / "prod.db"
    subset_db(src, out, "prod", config_root=config_root)
    assert _rows(
        out,
        "SELECT id, candidate_human_orthologs FROM central_gene "
        "WHERE candidate_human_orthologs IS NOT NULL",
    ) == {(gene_id, value)}


def test_subset_db_handles_special_chars_in_source_path_and_sets_perms(
    superset: tuple[Path, Path], tmp_path: Path
) -> None:
    import os
    import shutil
    import stat

    src, config_root = superset
    special_src = tmp_path / "src 'quote' ?q #h" / "sspsygene.db"
    special_src.parent.mkdir(parents=True)
    shutil.copyfile(src, special_src)

    out = tmp_path / "new_db_dir" / "prod.db"
    old_umask = os.umask(0o022)
    try:
        subset_db(special_src, out, "prod", config_root=config_root)
    finally:
        os.umask(old_umask)

    assert stat.S_IMODE(out.parent.stat().st_mode) == 0o2775
    assert stat.S_IMODE(out.stat().st_mode) == 0o664
    assert _rows(out, "SELECT table_name FROM data_tables") == {(MEMBER,)}
