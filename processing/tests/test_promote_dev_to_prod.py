"""Tests for `promote-dev-to-prod` / `promote-dev-to-int` (#178, #225).

Since #225 a promotion is no longer a straight file copy: dev builds the
superset, `subset-db` derives the destination's DB on dev, and the destination
guard checks the result before the swap and again after it.

These tests drive the real LOCAL transport against temp dirs standing in for
the /hive trees (no SSH, no network), so they exercise the actual cp/mv swap
and the real guards. The one substitution is `_site_sspsygene_cmd`, which
normally builds a `conda run -n sspsygene …` invocation inside a site checkout;
here it runs the subcommand in-process against the temp tree instead — except
`meta-analysis` / `overview-matrix` (R, real data), which are replaced by a
stand-in that writes a derived DB stamped with dev's current build UUID.
"""

from __future__ import annotations

import shlex
import sqlite3
import sys
from pathlib import Path

import pytest
import yaml

from processing import deploy
from processing.deploy import (
    DeployError,
    _resolve_promote_local,
    run_promote_dev_to_int,
    run_promote_dev_to_prod,
)

PUBLIC = "public_degs"
EMBARGOED = "secret_degs"


def _make_dataset_db(path: Path, labels: dict[str, list[str]]) -> None:
    """A main DB shaped enough for subset-db and the guard to work on.

    `labels` maps dataset name -> deployTo. Each dataset owns one data table
    plus one link table, and one gene used by every table.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        -- Every column exports._list_data_tables selects, so the real
        -- write_exports runs against this fixture unmodified.
        CREATE TABLE data_tables (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            table_name TEXT, dataset TEXT, short_label TEXT, medium_label TEXT,
            long_label TEXT, description TEXT, gene_columns TEXT,
            gene_species TEXT, display_columns TEXT, scalar_columns TEXT,
            link_tables TEXT, links TEXT, categories TEXT, source TEXT,
            assay TEXT, condition TEXT, field_labels TEXT, column_labels TEXT,
            organism TEXT, organism_key TEXT,
            publication_title TEXT,
            publication_first_author TEXT, publication_last_author TEXT,
            publication_author_count INTEGER, publication_authors TEXT,
            publication_year INTEGER, publication_journal TEXT,
            publication_doi TEXT, publication_pmid TEXT,
            publication_sspsygene_grants TEXT,
            pvalue_column TEXT, fdr_column TEXT, effect_column TEXT,
            preprocessing TEXT);
        CREATE TABLE dataset_destinations (
            dataset TEXT NOT NULL, table_name TEXT NOT NULL,
            destination TEXT NOT NULL,
            PRIMARY KEY (dataset, table_name, destination)) WITHOUT ROWID;
        CREATE TABLE changelog_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            table_name TEXT, date TEXT, message TEXT);
        CREATE TABLE central_gene (
            id INTEGER PRIMARY KEY, human_symbol TEXT, human_entrez_gene INTEGER,
            hgnc_id TEXT, mouse_symbols TEXT, mouse_mgi_accession_ids TEXT,
            mouse_ensembl_genes TEXT, human_synonyms TEXT, mouse_synonyms TEXT,
            dataset_names TEXT, num_datasets INTEGER, manually_added BOOLEAN,
            kind TEXT NOT NULL DEFAULT 'gene');
        CREATE TABLE central_gene_usage (
            central_gene_id INTEGER NOT NULL, table_name TEXT NOT NULL,
            species TEXT NOT NULL, matched_name TEXT NOT NULL,
            PRIMARY KEY (central_gene_id, table_name, species, matched_name))
            WITHOUT ROWID;
        CREATE TABLE extra_gene_synonyms (
            id INTEGER PRIMARY KEY AUTOINCREMENT, central_gene_id INTEGER,
            species TEXT, synonym TEXT);
        CREATE TABLE extra_mouse_symbols (
            id INTEGER PRIMARY KEY, symbol TEXT, central_gene_id INTEGER);
        CREATE TABLE ensembl_to_symbol (
            ensembl_id TEXT PRIMARY KEY, symbol TEXT NOT NULL,
            central_gene_id INTEGER NOT NULL, species TEXT NOT NULL);
        CREATE TABLE assay_types (key TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE condition_types (key TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE organism_types (key TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE modalities (
            key TEXT PRIMARY KEY, label TEXT, assay_types TEXT,
            always_show INTEGER, sort_order INTEGER);
        CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        """
    )
    conn.execute("INSERT INTO build_info VALUES ('build_uuid', 'promote-test')")
    conn.execute("INSERT INTO assay_types VALUES ('expression', 'Expression')")
    for dataset, destinations in labels.items():
        table = f"{dataset}_degs"
        link = f"{table}__gene"
        conn.execute(
            "INSERT INTO data_tables (table_name, dataset, link_tables, "
            "display_columns, gene_columns, gene_species) VALUES (?,?,?,?,?,?)",
            (table, dataset, f"gene:{link}:target", "gene,pvalue", "gene", "human"),
        )
        for destination in destinations:
            conn.execute(
                "INSERT INTO dataset_destinations VALUES (?,?,?)",
                (dataset, table, destination),
            )
        conn.execute(f'CREATE TABLE "{table}" (id INTEGER, gene TEXT, pvalue REAL)')
        conn.execute(f'INSERT INTO "{table}" VALUES (1, ' "'TCF4', 0.01)")
        conn.execute(
            f'CREATE TABLE "{link}" (central_gene_id INTEGER NOT NULL, '
            f"id INTEGER NOT NULL, PRIMARY KEY (central_gene_id, id)) "
            f"WITHOUT ROWID"
        )
        conn.execute(f'INSERT INTO "{link}" VALUES (1, 1)')
        conn.execute(
            "INSERT INTO changelog_entries (table_name, date, message) "
            "VALUES (?, '2026-01-01', 'note')",
            (table,),
        )
        conn.execute(
            "INSERT INTO central_gene_usage VALUES (1, ?, 'human', 'TCF4')",
            (table,),
        )
    tables = sorted(f"{d}_degs" for d in labels)
    conn.execute(
        "INSERT INTO central_gene (id, human_symbol, dataset_names, "
        "num_datasets, manually_added, kind) VALUES (1, 'TCF4', ?, ?, 0, 'gene')",
        (",".join(tables), len(tables)),
    )
    conn.commit()
    conn.close()


def _make_simple_db(path: Path, table: str, n_rows: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.execute(f"CREATE TABLE {table}(x)")
    conn.executemany(f"INSERT INTO {table} VALUES(?)", [(i,) for i in range(n_rows)])
    conn.commit()
    conn.close()


def _write_configs(datasets_dir: Path, labels: dict[str, list[str]]) -> None:
    for dataset, destinations in labels.items():
        d = datasets_dir / dataset
        d.mkdir(parents=True, exist_ok=True)
        (d / "config.yaml").write_text(
            yaml.safe_dump(
                {
                    "deployTo": destinations,
                    "tables": [
                        {"table": f"{dataset}_degs", "description": "d"}
                    ],
                }
            )
        )


def _tables(path: Path) -> set[str]:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return {r[0] for r in conn.execute("SELECT table_name FROM data_tables")}
    finally:
        conn.close()


def _count(path: Path, table: str) -> int:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        return conn.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
    finally:
        conn.close()


LABELS = {"public": ["dev", "prod", "int"], "secret": ["dev"]}


@pytest.fixture
def hive(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Path]:
    """Temp /hive trees, plus a locally-runnable `sspsygene` invocation.

    `_site_sspsygene_cmd` normally builds a `conda run` command inside a site
    checkout. Here it runs the same subcommand through this interpreter against
    the temp tree, so the promote path's real subset-db and verify-destination
    steps actually execute.
    """
    dev = tmp_path / "sspsygene_website_dev"
    prod = tmp_path / "sspsygene_website"
    internal = tmp_path / "sspsygene_website_int"
    for site in (dev, prod, internal):
        (site / "data" / "db").mkdir(parents=True)
    _write_configs(dev / "data" / "datasets", LABELS)

    monkeypatch.setattr(deploy, "DEV_PATH", str(dev))
    monkeypatch.setattr(deploy, "PROD_PATH", str(prod))
    monkeypatch.setattr(deploy, "INT_PATH", str(internal))
    monkeypatch.setattr(
        deploy,
        "INSTANCE_PATHS",
        {"dev": str(dev), "int": str(internal), "prod": str(prod)},
    )

    def fake_cmd(site_path: str, argv: list[str]) -> str:
        args = " ".join(shlex.quote(a) for a in argv)
        return (
            f"{shlex.quote(sys.executable)} -c "
            f"{shlex.quote('from processing.click.main import cli; cli()')} {args}"
        )

    # The derived-DB rebuilds promotion triggers when dev's are stale. The
    # stand-in stamps dev's current build UUID (as the real commands do) and a
    # `rebuilt` marker table. `refresh` = "ok" | "fail" | "noop" (exits 0 but
    # leaves the file as it was — the "still stale afterwards" case).
    refresh = {"mode": "ok", "calls": []}
    info_tables = {
        "meta-analysis": ("sspsygene-meta.db", "meta_analysis_info"),
        "overview-matrix": ("sspsygene-overview.db", "overview_matrix_info"),
    }

    def fake_derived_cmd(site_path: str, argv: list[str]) -> str:
        refresh["calls"].append(argv[0])
        if refresh["mode"] == "fail":
            return "echo 'R job failed' >&2; exit 1"
        if refresh["mode"] == "noop":
            return "true"
        filename, info_table = info_tables[argv[0]]
        db_dir = f"{site_path}/data/db"
        code = (
            "import os, sqlite3\n"
            f"u = sqlite3.connect({db_dir + '/sspsygene.db'!r}).execute("
            "\"SELECT value FROM build_info WHERE key = 'build_uuid'\""
            ").fetchone()[0]\n"
            f"out = {db_dir + '/' + filename!r}\n"
            "if os.path.exists(out): os.remove(out)\n"
            "c = sqlite3.connect(out)\n"
            f"c.execute('CREATE TABLE {info_table} (key TEXT PRIMARY KEY, value TEXT)')\n"
            f"c.execute(\"INSERT INTO {info_table} VALUES ('source_build_uuid', ?)\", (u,))\n"
            "c.execute('CREATE TABLE rebuilt (x)')\n"
            "c.commit()\n"
        )
        return f"{shlex.quote(sys.executable)} -c {shlex.quote(code)}"

    def dispatch(site_path: str, argv: list[str]) -> str:
        if argv[0] in info_tables:
            return fake_derived_cmd(site_path, argv)
        return fake_cmd(site_path, argv)

    monkeypatch.setattr(deploy, "_site_sspsygene_cmd", dispatch)

    return {
        "refresh": refresh,  # type: ignore[dict-item]
        "dev": dev,
        "prod": prod,
        "int": internal,
        "dev_main": dev / "data/db/sspsygene.db",
        "dev_meta": dev / "data/db/sspsygene-meta.db",
        "dev_overview": dev / "data/db/sspsygene-overview.db",
        "dev_datasets": dev / "data/datasets",
        "prod_main": prod / "data/db/sspsygene.db",
        "prod_meta": prod / "data/db/sspsygene-meta.db",
        "prod_overview": prod / "data/db/sspsygene-overview.db",
        "prod_db_dir": prod / "data/db",
        "int_main": internal / "data/db/sspsygene.db",
        "int_db_dir": internal / "data/db",
    }


def test_resolve_local_off_hive_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Simulate an off-/hive host (e.g. a laptop) by pointing DEV_PATH/PROD_PATH
    # at absent dirs. This must be done explicitly rather than relying on the
    # host: the server-side `deploy --run-tests` suite runs ON psygene, where
    # the REAL /hive trees exist, so without these monkeypatches auto-detect
    # would (correctly) return local=True and this test would spuriously fail.
    monkeypatch.setattr(deploy, "DEV_PATH", str(tmp_path / "absent_dev"))
    monkeypatch.setattr(deploy, "PROD_PATH", str(tmp_path / "absent_prod"))
    assert _resolve_promote_local(None) is False
    with pytest.raises(DeployError, match="can't see the /hive trees"):
        _resolve_promote_local(True)


def test_resolve_auto_detects_local(hive: dict[str, Path]) -> None:
    assert _resolve_promote_local(None) is True
    assert _resolve_promote_local(True) is True
    assert _resolve_promote_local(False) is False


def _make_current_derived(path: Path, info_table: str, payload: str, n: int) -> None:
    """A derived DB stamped with the fixture main DB's build UUID."""
    _make_simple_db(path, payload, n)
    conn = sqlite3.connect(path)
    conn.execute(f"CREATE TABLE {info_table} (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute(
        f"INSERT INTO {info_table} VALUES ('source_build_uuid', 'promote-test')"
    )
    conn.commit()
    conn.close()


def test_promote_subsets_to_prod_and_swaps_all_three(
    hive: dict[str, Path]
) -> None:
    """The headline behaviour: prod gets the subset, not dev's superset, and
    current meta and overview DBs ride along verbatim, without a rebuild."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_current_derived(
        hive["dev_meta"], "meta_analysis_info", "combined_pvalue_groups", 3
    )
    _make_current_derived(
        hive["dev_overview"], "overview_matrix_info",
        "overview_matrix_expanded_columns", 7,
    )
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})  # stale
    inode_before = hive["prod_main"].stat().st_ino

    run_promote_dev_to_prod(local=True)

    assert hive["refresh"]["calls"] == []  # type: ignore[index]
    assert _tables(hive["dev_main"]) == {PUBLIC, EMBARGOED}
    assert _tables(hive["prod_main"]) == {PUBLIC}
    assert _count(hive["prod_meta"], "combined_pvalue_groups") == 3
    # The overview DB was never promoted before #225.
    assert _count(hive["prod_overview"], "overview_matrix_expanded_columns") == 7
    # Atomic swap → new inode (what the web app's inode-keyed reopen detects).
    assert hive["prod_main"].stat().st_ino != inode_before
    assert not list(hive["prod_db_dir"].glob("*.new"))


def test_promoted_prod_db_contains_no_trace_of_the_dev_only_dataset(
    hive: dict[str, Path]
) -> None:
    _make_dataset_db(hive["dev_main"], LABELS)
    run_promote_dev_to_prod(local=True, include_meta_analysis=False)

    conn = sqlite3.connect(f"file:{hive['prod_main']}?mode=ro", uri=True)
    try:
        objects = {
            r[0]
            for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        assert EMBARGOED not in objects
        assert f"{EMBARGOED}__gene" not in objects
        assert not conn.execute(
            "SELECT count(*) FROM central_gene_usage WHERE table_name = ?",
            (EMBARGOED,),
        ).fetchone()[0]
        names = conn.execute(
            "SELECT dataset_names FROM central_gene"
        ).fetchone()[0]
        assert EMBARGOED not in (names or "")
    finally:
        conn.close()


def test_promote_dev_to_int_is_the_mirror(hive: dict[str, Path]) -> None:
    """int is now a target of dev like prod is — it used to build its own tree,
    which is why an embargoed dataset in dev could reach prod unnoticed."""
    _make_dataset_db(hive["dev_main"], LABELS)
    run_promote_dev_to_int(local=True, include_meta_analysis=False)
    assert _tables(hive["int_main"]) == {PUBLIC}
    assert not list(hive["int_db_dir"].glob("*.new"))


def test_promote_to_prod_updates_int_first(hive: dict[str, Path]) -> None:
    """Publishing is one step, and int-only data stops at int."""
    labels = {**LABELS, "int_only": ["dev", "int"]}
    _write_configs(hive["dev_main"].parents[1] / "datasets", labels)
    _make_dataset_db(hive["dev_main"], labels)
    run_promote_dev_to_prod(local=True, include_meta_analysis=False)
    assert _tables(hive["prod_main"]) == {PUBLIC}
    assert _tables(hive["int_main"]) - {PUBLIC} == _tables(hive["dev_main"]) - {
        PUBLIC,
        EMBARGOED,
    }
    assert len(_tables(hive["int_main"])) == 2


def test_prod_is_untouched_when_the_int_step_fails(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})
    before = hive["prod_main"].read_bytes()
    real = deploy.run_promote_dev_to

    def fail_on_int(destination: str, **kwargs: object) -> None:
        if destination == "int":
            raise DeployError("int broke")
        real(destination, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "run_promote_dev_to", fail_on_int)
    with pytest.raises(DeployError, match="prod was not touched"):
        run_promote_dev_to_prod(local=True)
    assert hive["prod_main"].read_bytes() == before


def test_promote_refuses_missing_source(hive: dict[str, Path]) -> None:
    with pytest.raises(DeployError, match="Source main DB not found"):
        run_promote_dev_to_prod(local=True)


def test_promote_refuses_a_pre_225_source(hive: dict[str, Path]) -> None:
    """A DB with no dataset_destinations cannot have its contents attributed to
    a destination, so it must not be promotable at all."""
    _make_simple_db(hive["dev_main"], "data_tables", 9)
    with pytest.raises(DeployError, match="no readable `dataset_destinations`"):
        run_promote_dev_to_prod(local=True)


def test_promote_refuses_an_incomplete_source(hive: dict[str, Path]) -> None:
    """The old check was `count >= --min-data-tables`, which passes for any
    non-empty build including one that silently dropped half its datasets."""
    _make_dataset_db(hive["dev_main"], LABELS)
    conn = sqlite3.connect(hive["dev_main"])
    conn.execute("DELETE FROM data_tables WHERE table_name = ?", (PUBLIC,))
    conn.commit()
    conn.close()
    with pytest.raises(DeployError, match="missing 1 table"):
        run_promote_dev_to_prod(local=True)


def test_promote_refuses_when_nothing_is_labelled_for_the_destination(
    hive: dict[str, Path]
) -> None:
    _make_dataset_db(hive["dev_main"], {"public": ["dev"], "secret": ["dev"]})
    with pytest.raises(DeployError, match="labelled `deployTo"):
        run_promote_dev_to_prod(local=True)


def test_promote_aborts_and_leaves_prod_untouched_when_the_guard_fails(
    hive: dict[str, Path],
) -> None:
    """The abort path. dev's DB says the public dataset is prod-bound; the
    checkout's configs say it is dev-only. The guard catches the disagreement
    before anything is swapped."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})
    prod_inode = hive["prod_main"].stat().st_ino
    _write_configs(hive["dev_datasets"], {"public": ["dev"], "secret": ["dev"]})

    with pytest.raises(DeployError) as excinfo:
        run_promote_dev_to_prod(local=True)

    message = str(excinfo.value)
    assert "PROMOTION ABORTED" in message
    assert "psygene@ucsc.edu" in message
    # Prod is byte-for-byte what it was, and nothing was left staged.
    assert hive["prod_main"].stat().st_ino == prod_inode
    assert not list(hive["prod_db_dir"].glob("*.new"))


def test_promote_builds_derived_dbs_dev_lacks(hive: dict[str, Path]) -> None:
    """A missing meta / overview DB used to be skipped with a warning, leaving
    the target's old one beside the new main DB. Now it is built first."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_simple_db(hive["prod_meta"], "combined_pvalue_groups", 1)

    run_promote_dev_to_prod(local=True, include_meta_analysis=True)

    assert hive["refresh"]["calls"] == ["meta-analysis", "overview-matrix"]  # type: ignore[index]
    assert _tables(hive["prod_main"]) == {PUBLIC}
    assert _count(hive["prod_meta"], "rebuilt") == 0  # the table exists
    assert _count(hive["prod_overview"], "rebuilt") == 0


def test_promote_main_only_when_no_meta_flag(hive: dict[str, Path]) -> None:
    """--no-meta-analysis neither rebuilds nor copies the meta DB."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_simple_db(hive["dev_meta"], "combined_pvalue_groups", 4)
    _make_current_derived(
        hive["prod_meta"], "meta_analysis_info", "combined_pvalue_groups", 1
    )

    run_promote_dev_to_prod(local=True, include_meta_analysis=False)

    assert hive["refresh"]["calls"] == ["overview-matrix"]  # type: ignore[index]
    assert _tables(hive["prod_main"]) == {PUBLIC}
    assert _count(hive["prod_meta"], "combined_pvalue_groups") == 1


def test_promote_dry_run_writes_nothing(hive: dict[str, Path]) -> None:
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_simple_db(hive["dev_meta"], "combined_pvalue_groups", 3)
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})
    prod_inode = hive["prod_main"].stat().st_ino

    run_promote_dev_to_prod(local=True, dry_run=True)

    # dev's stale meta / missing overview are reported, not rebuilt.
    assert hive["refresh"]["calls"] == []  # type: ignore[index]
    assert _count(hive["dev_meta"], "combined_pvalue_groups") == 3
    assert not hive["dev_overview"].exists()

    assert hive["prod_main"].stat().st_ino == prod_inode
    assert not list(hive["prod_db_dir"].glob("*.new"))
    # The subset is not built either — dry-run returns before that step.
    assert not (hive["dev"] / "data/db/sspsygene-prod.db").exists()


def _make_derived_db(path: Path, info_table: str, source_uuid: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    conn.execute(f"CREATE TABLE {info_table} (key TEXT PRIMARY KEY, value TEXT)")
    conn.execute(
        f"INSERT INTO {info_table} VALUES ('source_build_uuid', ?)",
        (source_uuid,),
    )
    conn.commit()
    conn.close()


@pytest.mark.parametrize(
    ("key", "info_table", "subcommand"),
    [
        ("dev_meta", "meta_analysis_info", "meta-analysis"),
        ("dev_overview", "overview_matrix_info", "overview-matrix"),
    ],
)
def test_promote_rebuilds_only_the_stale_derived_db(
    hive: dict[str, Path], key: str, info_table: str, subcommand: str
) -> None:
    """dev's `load-db` was re-run without refreshing one derived DB. That used
    to pass every check up to the post-swap one, leaving prod half-promoted;
    now promotion rebuilds just that one and carries on."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_current_derived(
        hive["dev_meta"], "meta_analysis_info", "combined_pvalue_groups", 3
    )
    _make_current_derived(
        hive["dev_overview"], "overview_matrix_info",
        "overview_matrix_expanded_columns", 7,
    )
    hive[key].unlink()
    _make_derived_db(hive[key], info_table, "an-older-build")

    run_promote_dev_to_prod(local=True)

    assert hive["refresh"]["calls"] == [subcommand]  # type: ignore[index]
    assert _tables(hive["prod_main"]) == {PUBLIC}
    prod_key = key.replace("dev_", "prod_")
    assert _count(hive[prod_key], "rebuilt") == 0  # the rebuilt one was copied


def test_promote_aborts_when_a_rebuild_fails(hive: dict[str, Path]) -> None:
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})
    prod_inode = hive["prod_main"].stat().st_ino
    hive["refresh"]["mode"] = "fail"  # type: ignore[index]

    with pytest.raises(DeployError, match="Rebuilding dev's meta DB") as excinfo:
        run_promote_dev_to_prod(local=True)

    assert "R job failed" in excinfo.value.format_message()
    assert hive["prod_main"].stat().st_ino == prod_inode
    assert not list(hive["prod_db_dir"].glob("*.new"))
    assert not (hive["dev"] / "data/db/sspsygene-prod.db").exists()


def test_promote_aborts_when_a_rebuild_leaves_it_stale(
    hive: dict[str, Path],
) -> None:
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_derived_db(hive["dev_meta"], "meta_analysis_info", "an-older-build")
    hive["refresh"]["mode"] = "noop"  # type: ignore[index]

    with pytest.raises(DeployError, match="still don't match"):
        run_promote_dev_to_prod(local=True)

    assert not hive["prod_main"].exists()


def test_promote_cleans_up_prev_and_journal_after_verified_success(
    hive: dict[str, Path],
) -> None:
    """After verified success, `.prev` backups and `.promote-state.json` are
    removed so their presence unambiguously marks an in-progress or interrupted
    swap."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})
    old_inode = hive["prod_main"].stat().st_ino

    run_promote_dev_to_prod(local=True, include_meta_analysis=False)

    assert hive["prod_main"].stat().st_ino != old_inode
    assert not list(hive["prod_db_dir"].glob("*.prev"))
    assert not list(hive["prod_db_dir"].glob("*.new"))
    assert not (hive["prod_db_dir"] / deploy.PROMOTE_JOURNAL_FILENAME).exists()
    assert not (hive["int_db_dir"] / deploy.PROMOTE_JOURNAL_FILENAME).exists()


def test_promote_rolls_back_when_the_post_swap_check_fails(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """The swap has already happened when step 5 runs, so a failure there must
    restore the previous files rather than claim prod was left untouched."""
    _make_dataset_db(hive["dev_main"], LABELS)
    _make_simple_db(hive["dev_meta"], "combined_pvalue_groups", 3)
    _make_simple_db(hive["dev_overview"], "overview_matrix_expanded_columns", 7)
    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod"]})
    _make_simple_db(hive["prod_meta"], "combined_pvalue_groups", 1)
    # No overview DB on prod before: rollback must remove the promoted one.
    main_inode = hive["prod_main"].stat().st_ino
    meta_inode = hive["prod_meta"].stat().st_ino

    def fail(*args: object, **kwargs: object) -> None:
        raise DeployError("Destination check FAILED after the swap")

    monkeypatch.setattr(deploy, "_verify_promoted", fail)

    with pytest.raises(DeployError) as excinfo:
        run_promote_dev_to_prod(local=True)

    message = str(excinfo.value)
    assert "rolled back" in message
    assert "left untouched" not in message
    assert hive["prod_main"].stat().st_ino == main_inode
    assert hive["prod_meta"].stat().st_ino == meta_inode
    assert not hive["prod_overview"].exists()
    assert not list(hive["prod_db_dir"].glob("*.new"))
    assert not list(hive["prod_db_dir"].glob("*.prev"))


def test_promote_hardlinks_exports_builds_filtered_zip_and_sets_perms(
    hive: dict[str, Path],
) -> None:
    import os
    import stat
    import zipfile

    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    write_exports(hive["dev_main"])
    dev_exports = hive["dev"] / "data" / "db" / "exports"
    dev_public_inode = (dev_exports / "tables" / f"{PUBLIC}.tsv").stat().st_ino

    old_umask = os.umask(0o022)
    try:
        run_promote_dev_to_prod(local=True, include_meta_analysis=False)
    finally:
        os.umask(old_umask)

    prod_exports = hive["prod_db_dir"] / "exports"
    assert prod_exports.is_dir()
    assert stat.S_IMODE(prod_exports.stat().st_mode) == 0o2775
    assert stat.S_IMODE((prod_exports / "tables").stat().st_mode) == 0o2775
    assert stat.S_IMODE((prod_exports / "tables" / f"{PUBLIC}.tsv").stat().st_mode) == 0o664
    assert stat.S_IMODE((prod_exports / "all-tables.zip").stat().st_mode) == 0o664

    # Hardlinked all the way from dev -> subset -> prod.
    assert (prod_exports / "tables" / f"{PUBLIC}.tsv").stat().st_ino == dev_public_inode
    assert not (prod_exports / "tables" / f"{EMBARGOED}.tsv").exists()
    assert not (hive["prod_db_dir"] / "exports.prev").exists()
    assert not (hive["prod_db_dir"] / "exports.new").exists()

    with zipfile.ZipFile(prod_exports / "all-tables.zip") as zf:
        members = zf.namelist()
    assert f"tables/{PUBLIC}.tsv" in members
    assert not any(EMBARGOED in m for m in members)


def test_promote_falls_back_to_copy_when_hardlink_raises_permission_error(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    write_exports(hive["dev_main"])
    dev_exports = hive["dev"] / "data" / "db" / "exports"
    dev_public_inode = (dev_exports / "tables" / f"{PUBLIC}.tsv").stat().st_ino

    real_run_promote = deploy._run_promote

    def fake_run_promote(local: bool, cmd: str, **kw: object):
        if "stage exports" in str(kw.get("desc", "")):
            # Inject PermissionError on os.link inside the Step 3 staging script.
            prefix = (
                "import os as _os; "
                "_os.link = lambda *_a, **_k: (_ for _ in ()).throw(PermissionError()); "
            )
            cmd = cmd.replace("import os, shutil, stat, sys", prefix + "import os, shutil, stat, sys")
        return real_run_promote(local, cmd, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "_run_promote", fake_run_promote)
    run_promote_dev_to_prod(local=True, include_meta_analysis=False)

    prod_tsv = hive["prod_db_dir"] / "exports" / "tables" / f"{PUBLIC}.tsv"
    assert prod_tsv.is_file()
    assert prod_tsv.stat().st_ino != dev_public_inode


def test_promote_abort_and_rollback_preserve_existing_prod_exports(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    write_exports(hive["dev_main"])
    run_promote_dev_to_prod(local=True, include_meta_analysis=False)

    prod_exports = hive["prod_db_dir"] / "exports"
    sentinel_file = prod_exports / "tables" / f"{PUBLIC}.tsv"
    orig_inode = sentinel_file.stat().st_ino

    # 1. Step 4 guard abort leaves prod exports untouched.
    _write_configs(hive["dev_datasets"], {"public": ["dev"], "secret": ["dev"]})
    with pytest.raises(DeployError, match="PROMOTION ABORTED"):
        run_promote_dev_to_prod(local=True, include_meta_analysis=False)
    assert sentinel_file.stat().st_ino == orig_inode

    # 2. Restore configs, fail at Step 5 -> rollback restores prod exports from .prev.
    _write_configs(hive["dev_datasets"], LABELS)

    def fail_step5(*_a: object, **_k: object) -> None:
        raise DeployError("Destination check FAILED after the swap")

    monkeypatch.setattr(deploy, "_verify_promoted", fail_step5)
    with pytest.raises(DeployError, match="rolled back"):
        run_promote_dev_to_prod(local=True, include_meta_analysis=False)
    assert sentinel_file.stat().st_ino == orig_inode
    assert not (hive["prod_db_dir"] / "exports.prev").exists()


def test_promote_rolls_back_dbs_when_exports_swap_fails(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """If `exports_swap_lines` fails in Step 4 after `swap_lines` already
    swapped the DBs, `_rollback_swap` restores the previous DBs and preserves
    existing exports rather than leaving promoted DBs beside old exports."""
    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    _make_current_derived(
        hive["dev_meta"], "meta_analysis_info", "combined_pvalue_groups", 3
    )
    _make_current_derived(
        hive["dev_overview"],
        "overview_matrix_info",
        "overview_matrix_expanded_columns",
        7,
    )
    write_exports(hive["dev_main"])

    # Seed prod with an initial promotion (main + meta + overview + exports).
    run_promote_dev_to_prod(local=True)

    # Give prod's DBs distinct old state / inodes so we can verify rollback.
    prod_main_ino = hive["prod_main"].stat().st_ino
    prod_meta_ino = hive["prod_meta"].stat().st_ino
    prod_overview_ino = hive["prod_overview"].stat().st_ino
    prod_exports_tsv = hive["prod_db_dir"] / "exports" / "tables" / f"{PUBLIC}.tsv"
    prod_exports_ino = prod_exports_tsv.stat().st_ino

    real_run_promote = deploy._run_promote

    def fail_exports_swap(local: bool, cmd: str, **kw: object):
        if kw.get("desc") == "atomic mv swap into prod":
            # Simulate exports_swap_lines failing right after swap_lines swapped DBs
            # by removing exports.new before the swap command runs.
            import shutil

            shutil.rmtree(hive["prod_db_dir"] / "exports.new")
        return real_run_promote(local, cmd, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "_run_promote", fail_exports_swap)

    with pytest.raises(DeployError, match="rolled back"):
        run_promote_dev_to_prod(local=True)

    assert hive["prod_main"].stat().st_ino == prod_main_ino
    assert hive["prod_meta"].stat().st_ino == prod_meta_ino
    assert hive["prod_overview"].stat().st_ino == prod_overview_ino
    assert prod_exports_tsv.stat().st_ino == prod_exports_ino
    assert not list(hive["prod_db_dir"].glob("*.prev"))
    assert not (hive["prod_db_dir"] / "exports.prev").exists()


def test_verify_promoted_checks_tables_and_exports_without_target_path(
    hive: dict[str, Path],
) -> None:
    """_verify_promoted validates promoted table set + exports_dir cleanly."""
    from processing.exports import write_exports

    _make_dataset_db(hive["prod_main"], {"public": ["dev", "prod", "int"]})
    prod_exports = hive["prod_db_dir"] / "exports"
    write_exports(hive["prod_main"], exports_dir=prod_exports)

    deploy._verify_promoted(
        True,
        str(hive["prod_main"]),
        "prod",
        {PUBLIC},
        exports_dir=str(prod_exports),
    )

    with pytest.raises(DeployError, match="Post-swap check failed"):
        deploy._verify_promoted(
            True,
            str(hive["prod_main"]),
            "prod",
            {PUBLIC, EMBARGOED},
            exports_dir=str(prod_exports),
        )


def _seed_promoted_env(hive: dict[str, Path]) -> dict[str, int]:
    """Seed dev + initial prod/int promotion with all 3 DBs and exports; return prod inodes."""
    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    _make_current_derived(
        hive["dev_meta"], "meta_analysis_info", "combined_pvalue_groups", 3
    )
    _make_current_derived(
        hive["dev_overview"],
        "overview_matrix_info",
        "overview_matrix_expanded_columns",
        7,
    )
    write_exports(hive["dev_main"])
    run_promote_dev_to_prod(local=True)

    prod_exports_tsv = hive["prod_db_dir"] / "exports" / "tables" / f"{PUBLIC}.tsv"
    return {
        "main": hive["prod_main"].stat().st_ino,
        "meta": hive["prod_meta"].stat().st_ino,
        "overview": hive["prod_overview"].stat().st_ino,
        "exports_tsv": prod_exports_tsv.stat().st_ino,
    }


def _assert_all_old_and_clean(hive: dict[str, Path], orig_inodes: dict[str, int]) -> None:
    prod_exports_tsv = hive["prod_db_dir"] / "exports" / "tables" / f"{PUBLIC}.tsv"
    assert hive["prod_main"].stat().st_ino == orig_inodes["main"]
    assert hive["prod_meta"].stat().st_ino == orig_inodes["meta"]
    assert hive["prod_overview"].stat().st_ino == orig_inodes["overview"]
    assert prod_exports_tsv.stat().st_ino == orig_inodes["exports_tsv"]
    assert not list(hive["prod_db_dir"].glob("*.prev"))
    assert not list(hive["prod_db_dir"].glob("*.new"))
    assert not (hive["prod_db_dir"] / "exports.prev").exists()
    assert not (hive["prod_db_dir"] / "exports.new").exists()
    assert not (hive["prod_db_dir"] / deploy.PROMOTE_JOURNAL_FILENAME).exists()


def test_promote_fault_injection_fail_second_mv_rolls_back_all_old(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """When the 2nd `mv` fails inside the remote swap (1st DB swapped, 2nd
    fails, 3rd still hardlinked to `.prev`), rollback restores the 1st DB from
    `.prev` and cleanly unlinks the 3rd DB's `.prev` hardlink -> all-old."""
    orig_inodes = _seed_promoted_env(hive)
    real_run_promote = deploy._run_promote

    def fail_second_mv(local: bool, cmd: str, **kw: object):
        if kw.get("desc") == "atomic mv swap into prod":
            # Delete 2nd staged DB right before swap runs: 1st mv (main) succeeds,
            # 2nd mv (meta) fails, 3rd mv (overview) never runs (samefile as .prev).
            (hive["prod_db_dir"] / "sspsygene-meta.db.new").unlink()
        return real_run_promote(local, cmd, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "_run_promote", fail_second_mv)

    with pytest.raises(DeployError, match="rolled back"):
        deploy.run_promote_dev_to("prod", local=True)

    _assert_all_old_and_clean(hive, orig_inodes)


def test_promote_fault_injection_timeout_mid_swap_rolls_back_all_old(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A subprocess.TimeoutExpired during swap/verify automatically rolls back
    already-swapped files and leaves prod cleanly all-old."""
    import subprocess

    orig_inodes = _seed_promoted_env(hive)
    real_run_promote = deploy._run_promote

    def timeout_mid_swap(local: bool, cmd: str, **kw: object):
        if kw.get("desc") == "atomic mv swap into prod":
            # Simulate 1st DB already swapped before timeout hits.
            (hive["prod_db_dir"] / "sspsygene.db.new").replace(hive["prod_main"])
            raise subprocess.TimeoutExpired(cmd="swap", timeout=60)
        return real_run_promote(local, cmd, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "_run_promote", timeout_mid_swap)

    with pytest.raises(subprocess.TimeoutExpired):
        deploy.run_promote_dev_to("prod", local=True)

    _assert_all_old_and_clean(hive, orig_inodes)


def test_promote_fault_injection_keyboard_interrupt_mid_swap_rolls_back_all_old(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """A KeyboardInterrupt mid-swap (or during post-swap verification) runs
    rollback automatically before propagating KeyboardInterrupt."""
    orig_inodes = _seed_promoted_env(hive)
    real_verify = deploy._verify_promoted

    def interrupt_after_swap(
        local: bool, dst_main: str, destination: str, expected: set[str], **kw: object
    ) -> None:
        if destination == "prod":
            raise KeyboardInterrupt("operator hit Ctrl-C")
        real_verify(local, dst_main, destination, expected, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "_verify_promoted", interrupt_after_swap)

    with pytest.raises(KeyboardInterrupt):
        deploy.run_promote_dev_to("prod", local=True)

    _assert_all_old_and_clean(hive, orig_inodes)


def test_promote_blocks_on_interrupted_journal_and_resume_rollback_recovers(
    hive: dict[str, Path],
) -> None:
    """If `.promote-state.json` records an interrupted mid-swap promotion, a new
    promote refuses to start and directs the operator to `--resume-rollback`;
    `--resume-rollback` restores all-old cleanly and unblocks subsequent promotes."""
    import json
    import os

    orig_inodes = _seed_promoted_env(hive)

    # Simulate an abrupt mid-swap crash:
    # - main DB was already swapped (live is new, .prev holds original inode)
    # - meta DB was backed up as hardlink .prev but not yet swapped (.new still present)
    # - overview DB had no prior file? Keep overview backed up & unswapped to test both
    prod_dir = hive["prod_db_dir"]
    main_prev = prod_dir / "sspsygene.db.prev"
    meta_prev = prod_dir / "sspsygene-meta.db.prev"
    overview_prev = prod_dir / "sspsygene-overview.db.prev"
    os.link(hive["prod_main"], main_prev)
    os.link(hive["prod_meta"], meta_prev)
    os.link(hive["prod_overview"], overview_prev)

    # Overwrite live main DB with a brand-new inode (simulating completed 1st mv).
    new_main = prod_dir / "sspsygene.db.new"
    _make_dataset_db(new_main, {"public": ["dev", "prod"]})
    new_main.replace(hive["prod_main"])
    assert hive["prod_main"].stat().st_ino != orig_inodes["main"]

    # Leave meta.new and overview.new staged (simulating crash after 1st mv).
    _make_current_derived(
        prod_dir / "sspsygene-meta.db.new",
        "meta_analysis_info",
        "combined_pvalue_groups",
        9,
    )
    _make_current_derived(
        prod_dir / "sspsygene-overview.db.new",
        "overview_matrix_info",
        "overview_matrix_expanded_columns",
        9,
    )

    journal_path = prod_dir / deploy.PROMOTE_JOURNAL_FILENAME
    journal_path.write_text(
        json.dumps(
            {
                "id": "crashed-run-1",
                "user": "wrangler",
                "started": "2026-01-01T00:00:00+00:00",
                "target_instance": "prod",
                "phase": "mid-swap",
                "staged_files": [
                    str(prod_dir / "sspsygene.db.new"),
                    str(prod_dir / "sspsygene-meta.db.new"),
                    str(prod_dir / "sspsygene-overview.db.new"),
                ],
                "backup_files": [str(main_prev), str(meta_prev), str(overview_prev)],
                "live_files": [
                    str(hive["prod_main"]),
                    str(hive["prod_meta"]),
                    str(hive["prod_overview"]),
                ],
                "exports_dir": str(prod_dir / "exports"),
            }
        ),
        encoding="utf-8",
    )

    # 1. Normal promote refuses to run and instructs --resume-rollback.
    with pytest.raises(DeployError, match="--resume-rollback"):
        deploy.run_promote_dev_to("prod", local=True)

    # 2. --resume-rollback restores all-old and cleans up journal + .prev + .new.
    run_promote_dev_to_prod(local=True, resume_rollback=True)
    _assert_all_old_and_clean(hive, orig_inodes)

    # 3. Subsequent normal promote succeeds cleanly.
    deploy.run_promote_dev_to("prod", local=True)
    assert hive["prod_main"].stat().st_ino != orig_inodes["main"]
    assert not journal_path.exists()


def test_promote_respects_shared_atomic_publish_lock(hive: dict[str, Path]) -> None:
    """Holding `atomic_publish.acquire_db_lock` on a target DB blocks promote
    before any target files are modified."""
    from processing.atomic_publish import acquire_db_lock

    orig_inodes = _seed_promoted_env(hive)

    with acquire_db_lock(hive["prod_main"]):
        with pytest.raises(DeployError, match="Another build of .* is already running"):
            deploy.run_promote_dev_to("prod", local=True)

    _assert_all_old_and_clean(hive, orig_inodes)


def test_promote_no_meta_ignores_leftover_meta_new_from_aborted_run(
    hive: dict[str, Path],
) -> None:
    """A leftover `sspsygene-meta.db.new` from a prior aborted run must not
    fool destination_guard when `--no-meta-analysis` is used: the guard must
    still check the live (stale) `sspsygene-meta.db` and abort."""
    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    _make_current_derived(
        hive["dev_overview"],
        "overview_matrix_info",
        "overview_matrix_expanded_columns",
        7,
    )
    write_exports(hive["dev_main"])

    # Live prod meta DB is STALE (old build UUID); leftover .new has current UUID.
    _make_derived_db(hive["prod_meta"], "meta_analysis_info", "stale-old-build")
    leftover_meta_new = hive["prod_db_dir"] / "sspsygene-meta.db.new"
    _make_current_derived(
        leftover_meta_new, "meta_analysis_info", "combined_pvalue_groups", 3
    )

    with pytest.raises(DeployError, match="different dataset sets"):
        deploy.run_promote_dev_to("prod", local=True, include_meta_analysis=False)

    # Scoped cleanup: this run did not stage meta, so it did not touch leftover_meta_new.
    assert leftover_meta_new.exists()
    assert not (hive["prod_db_dir"] / "sspsygene.db.new").exists()
    assert not (hive["prod_db_dir"] / "sspsygene-overview.db.new").exists()
    assert not (hive["prod_db_dir"] / deploy.PROMOTE_JOURNAL_FILENAME).exists()


def test_promote_reports_site_divergence_in_both_directions(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """When promoting two sites, error messages clearly report divergence when
    the 2nd site fails after the 1st succeeded — in either direction."""
    _make_dataset_db(hive["dev_main"], LABELS)

    # Direction 1: int succeeds, prod fails.
    def fail_on_prod(destination: str, **kwargs: object) -> None:
        if destination == "prod":
            raise DeployError("prod swap failed")

    monkeypatch.setattr(deploy, "run_promote_dev_to", fail_on_prod)
    with pytest.raises(DeployError) as exc1:
        run_promote_dev_to_prod(local=True)
    msg1 = str(exc1.value)
    assert "SITE DIVERGENCE" in msg1
    assert "int was ALREADY promoted" in msg1
    assert "prod FAILED" in msg1

    # Direction 2: reverse order (prod succeeds, int fails).
    def fail_on_int(destination: str, **kwargs: object) -> None:
        if destination == "int":
            raise DeployError("int swap failed")

    monkeypatch.setattr(deploy, "run_promote_dev_to", fail_on_int)
    with pytest.raises(DeployError) as exc2:
        deploy._promote_sequence(["prod", "int"], local=True)
    msg2 = str(exc2.value)
    assert "SITE DIVERGENCE" in msg2
    assert "prod was ALREADY promoted" in msg2
    assert "int FAILED" in msg2


def test_promote_multi_user_permissions_0664_under_umask_022(
    hive: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Under umask 0022, `.promote-state.json`, `*.db.lock`, and swapped DBs
    all get mode 0o664, and a read-only existing lock file does not break promote."""
    import os
    import stat

    from processing.exports import write_exports

    _make_dataset_db(hive["dev_main"], LABELS)
    _make_current_derived(
        hive["dev_meta"], "meta_analysis_info", "combined_pvalue_groups", 3
    )
    _make_current_derived(
        hive["dev_overview"],
        "overview_matrix_info",
        "overview_matrix_expanded_columns",
        7,
    )
    write_exports(hive["dev_main"])

    observed_journal_modes: list[int] = []
    real_verify = deploy._verify_promoted

    def spy_verify(
        local: bool, dst_main: str, destination: str, expected: set[str], **kw: object
    ) -> None:
        journal = Path(dst_main).with_name(deploy.PROMOTE_JOURNAL_FILENAME)
        assert journal.exists()
        observed_journal_modes.append(stat.S_IMODE(journal.stat().st_mode))
        real_verify(local, dst_main, destination, expected, **kw)  # type: ignore[arg-type]

    monkeypatch.setattr(deploy, "_verify_promoted", spy_verify)

    # Pre-create a read-only lock file on int to simulate another wrangler's
    # non-group-writable lock file.
    int_lock = hive["int_db_dir"] / "sspsygene.db.lock"
    int_lock.write_text("{}", encoding="utf-8")
    os.chmod(int_lock, 0o444)

    old_umask = os.umask(0o022)
    try:
        run_promote_dev_to_prod(local=True)
    finally:
        os.umask(old_umask)
        if int_lock.exists():
            os.chmod(int_lock, 0o664)

    assert observed_journal_modes == [0o664, 0o664]
    for db_path in (hive["prod_main"], hive["prod_meta"], hive["prod_overview"]):
        assert stat.S_IMODE(db_path.stat().st_mode) == 0o664
        lock_file = db_path.with_name(db_path.name + ".lock")
        assert lock_file.exists()
        assert stat.S_IMODE(lock_file.stat().st_mode) == 0o664


