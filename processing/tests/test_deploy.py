"""Tests for the `sspsygene deploy` SSH plumbing.

Network-free guards for the two deploy fixes that are easy to regress:

1. `_ssh_command(PSYGENE)` forwards the SSH agent (`-A`). The server checkouts
   pull from GitHub over SSH, so the deploy's `git pull` authenticates *from
   psygene* using the deployer's forwarded laptop agent. Drop `-A` and every
   wrangler without a personal GitHub key on psygene gets
   `Permission denied (publickey)`.
2. The pull and the group-write chmod backstop run as two SEPARATE SSH steps.
   The pull is its own command with default check=True, so a failed pull fails
   the deploy. The backstop is best-effort (check=False) and prunes the heavy
   node_modules/.next/.git trees so it doesn't walk them — fusing the two (the
   old design) both mislabeled the slow chmod as "git pull" and let the chmod's
   `|| true` mask a failed pull.
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from processing import deploy
from processing.deploy import (
    PSYGENE,
    DeployError,
    _detect_missing_dependency,
    _detect_missing_input_file,
    _run_ssh,
    _ssh_command,
)


def test_ssh_command_psygene_forwards_agent_and_proxy_jumps() -> None:
    argv = _ssh_command(PSYGENE)
    assert argv[0] == "ssh"
    # Agent forwarding so the server-side `git pull` can auth to GitHub.
    assert "-A" in argv
    # Proxy-jump through hgwdev + non-interactive host-key trust.
    assert "-J" in argv and "hgwdev" in argv
    assert "StrictHostKeyChecking=accept-new" in argv
    # The bare psygene hostname is the connection target (last token).
    assert argv[-1] == PSYGENE
    # No TTY unless explicitly requested.
    assert "-t" not in argv
    assert "-t" in _ssh_command(PSYGENE, tty=True)


def test_ssh_command_other_host_is_plain() -> None:
    argv = _ssh_command("hgwdev")
    assert argv == ["ssh", "hgwdev"]
    # Agent forwarding / proxy-jump are psygene-only.
    assert "-A" not in argv
    assert "-J" not in argv


def test_pull_and_backstop_are_separate_steps(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Pull and the group-write chmod backstop must run as two separate SSH
    steps, not one fused command.

    Two invariants matter:
    * The pull is its own command (no fused chmod, no trailing `|| true`) and
      uses the default check=True, so a failed pull fails the deploy instead of
      being masked by the chmod backstop's `|| true`.
    * The backstop is a separate best-effort step (check=False) that PRUNES the
      heavy node_modules/.next/.git trees — walking those was what made the old
      fused step take ~a minute while mislabeled as "git pull".
    """
    calls: list[tuple[str, str, dict[str, object]]] = []

    def fake_run_ssh(host: str, remote_cmd: str, **kwargs: object) -> None:
        calls.append((host, remote_cmd, kwargs))

    monkeypatch.setattr(deploy, "_run_ssh", fake_run_ssh)
    deploy._step_pull_all(["dev"])

    assert len(calls) == 3, (
        "expected a pull step, an untracked-input preserve step, and a separate backstop step"
    )
    (
        (pull_host, pull_cmd, pull_kwargs),
        (restore_host, restore_cmd, restore_kwargs),
        (bk_host, bk_cmd, bk_kwargs),
    ) = calls
    assert pull_host == PSYGENE and restore_host == PSYGENE and bk_host == PSYGENE

    # 1. The pull is its own command: the pull, nothing fused after it.
    assert "git -c safe.directory='*' pull" in pull_cmd
    assert "chmod" not in pull_cmd
    assert "|| true" not in pull_cmd
    # A failed pull must fail the deploy → default check (NOT check=False).
    assert pull_kwargs.get("check", True) is True

    # 2. The preserve step runs best-effort to restore newly-gitignored in_path files.
    assert "ORIG_HEAD" in restore_cmd
    assert restore_kwargs.get("check") is False

    # 3. The backstop is best-effort and prunes the heavy build/dep trees.
    assert "chmod g+w" in bk_cmd
    assert "-name node_modules" in bk_cmd
    assert "-name .next" in bk_cmd
    assert "-prune" in bk_cmd
    # Best-effort: a chmod hiccup must never fail the deploy.
    assert bk_kwargs.get("check") is False


def test_restore_untracked_dataset_inputs_preserves_live_in_path_only(
    tmp_path: Path,
) -> None:
    """When `git pull` crosses a commit that untracks + gitignores a dataset's
    `in_path` file (plus PDFs / logs), the post-pull snippet restores ONLY the
    live `in_path` file with 0o664 permissions."""
    import stat

    from processing.deploy_ops.git_ops import _RESTORE_UNTRACKED_INPUTS_PY

    origin = tmp_path / "origin.git"
    work = tmp_path / "work"
    site = tmp_path / "site"

    def git(cwd: Path, *args: str) -> None:
        subprocess.run(
            ["git", *args],
            cwd=cwd,
            check=True,
            capture_output=True,
            text=True,
        )

    subprocess.run(["git", "init", "--bare", str(origin)], check=True, capture_output=True)
    subprocess.run(["git", "clone", str(origin), str(work)], check=True, capture_output=True)
    git(work, "config", "user.email", "test@example.com")
    git(work, "config", "user.name", "Test")

    ds = work / "data" / "datasets" / "demo_ds"
    ds.mkdir(parents=True)
    (ds / "config.yaml").write_text(
        "tables:\n  - table: demo_tbl\n    in_path: cleaned.tsv\n",
        encoding="utf-8",
    )
    (ds / "cleaned.tsv").write_text("gene\tp\nCHD8\t0.01\n", encoding="utf-8")
    (ds / "paper.pdf").write_bytes(b"%PDF-1.4")
    (ds / "log.txt").write_text("old log\n", encoding="utf-8")
    git(work, "add", "-A")
    git(work, "commit", "-m", "initial tracked dataset")
    git(work, "push", "origin", "HEAD:main")

    subprocess.run(
        ["git", "clone", "-b", "main", str(origin), str(site)],
        check=True,
        capture_output=True,
    )

    # Second commit untracks cleaned.tsv, paper.pdf, and log.txt and ignores them.
    (ds / ".gitignore").write_text("cleaned.tsv\n*.pdf\nlog.txt\n", encoding="utf-8")
    git(work, "rm", "data/datasets/demo_ds/cleaned.tsv", "data/datasets/demo_ds/paper.pdf", "data/datasets/demo_ds/log.txt")
    git(work, "add", "data/datasets/demo_ds/.gitignore")
    git(work, "commit", "-m", "untrack cleaned output, pdf, and log")
    git(work, "push", "origin", "HEAD:main")

    # Pulling on `site` removes all three from the working tree.
    git(site, "pull")
    site_ds = site / "data" / "datasets" / "demo_ds"
    assert not (site_ds / "cleaned.tsv").exists()
    assert not (site_ds / "paper.pdf").exists()
    assert not (site_ds / "log.txt").exists()

    # Running the post-pull snippet restores ONLY cleaned.tsv (0o664).
    proc = subprocess.run(
        ["python3", "-c", _RESTORE_UNTRACKED_INPUTS_PY],
        cwd=site,
        check=True,
        capture_output=True,
        text=True,
    )
    assert "cleaned.tsv" in proc.stdout
    assert (site_ds / "cleaned.tsv").read_text(encoding="utf-8") == "gene\tp\nCHD8\t0.01\n"
    assert stat.S_IMODE((site_ds / "cleaned.tsv").stat().st_mode) == 0o664
    assert not (site_ds / "paper.pdf").exists()
    assert not (site_ds / "log.txt").exists()


def _completed(returncode: int) -> "subprocess.CompletedProcess[str]":
    return subprocess.CompletedProcess(
        args=["ssh"], returncode=returncode, stdout="", stderr="boom"
    )


@pytest.mark.parametrize("stream", [False, True])
def test_run_ssh_raises_on_nonzero_exit(
    monkeypatch: pytest.MonkeyPatch, stream: bool
) -> None:
    """A non-zero remote exit must raise (abort the deploy), whether the step
    captures output or streams it — no step fails silently."""
    monkeypatch.setattr(
        subprocess, "run", lambda *a, **k: _completed(1)
    )
    with pytest.raises(DeployError) as exc:
        _run_ssh(PSYGENE, "false", desc="a failing remote step", stream=stream)
    assert "a failing remote step" in str(exc.value)


def test_run_ssh_check_false_does_not_raise(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """check=False (used only for the restart step's `ps|grep`, which exits 1
    when no process matches) returns the result instead of raising."""
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _completed(1))
    result = _run_ssh(PSYGENE, "grep x", desc="find procs", check=False)
    assert result.returncode == 1


@pytest.mark.parametrize(
    "output, expected",
    [
        # pandas' optional-dependency error (the velmeshev_2019 / xlrd case
        # that motivated #204).
        (
            "ImportError: Missing optional dependency 'xlrd'. "
            "Install xlrd >= 2.0.1 for xls Excel support.",
            "xlrd",
        ),
        ("ModuleNotFoundError: No module named 'requests'", "requests"),
        # Dotted submodule names are captured whole.
        (
            "ModuleNotFoundError: No module named 'sklearn.linear_model'",
            "sklearn.linear_model",
        ),
        ("Traceback ...\nImportError: No module named scipy", "scipy"),
        # Not a dependency problem — must not be mistaken for one.
        ("KeyError: 'gene_symbol' column not found", None),
        ("ValueError: Length mismatch", None),
        ("", None),
    ],
)
def test_detect_missing_dependency(output: str, expected: str | None) -> None:
    """A missing-package traceback is turned into the package name so the
    deploy can print an actionable install hint; unrelated errors return
    None so we don't mislabel them as install problems (#204)."""
    assert _detect_missing_dependency(output) == expected


@pytest.mark.parametrize(
    "output, expected",
    [
        # What pandas/openpyxl actually raise when a dataset's raw download
        # isn't on the box — the case that sent a wrangler looking for a
        # forgotten push-data.
        (
            "  File \"pandas/io/common.py\", line 873, in get_handle\n"
            "FileNotFoundError: [Errno 2] No such file or directory: "
            "'/hive/groups/SSPsyGene/x/data/datasets/sfari/genes.csv'",
            "/hive/groups/SSPsyGene/x/data/datasets/sfari/genes.csv",
        ),
        (
            "OSError: [Errno 2] No such file or directory: 'supp_table_1.xlsx'",
            "supp_table_1.xlsx",
        ),
        # A missing *package* is a different remedy — don't conflate them.
        ("ModuleNotFoundError: No module named 'xlrd'", None),
        # Unrelated failures stay undiagnosed rather than getting a wrong hint.
        ("KeyError: 'gene_symbol' column not found", None),
        ("", None),
    ],
)
def test_detect_missing_input_file(output: str, expected: str | None) -> None:
    """A missing-input traceback is turned into the path preprocess.py tried
    to open, so the deploy can tell the wrangler to push/pull the data files
    instead of just reporting that N jobs failed."""
    assert _detect_missing_input_file(output) == expected


def _record_overview_steps(
    monkeypatch: pytest.MonkeyPatch,
) -> list[tuple[str, bool]]:
    """Stub every server step of the build pipeline; record overview builds as
    (site path, all_destinations)."""
    built: list[tuple[str, bool]] = []
    monkeypatch.setattr(deploy, "_step_pull_all", lambda *a, **k: None)
    monkeypatch.setattr(deploy, "_step_deploy_site", lambda *a, **k: None)
    monkeypatch.setattr(deploy, "_step_restart_psygene", lambda *a, **k: None)
    monkeypatch.setattr(
        deploy,
        "_step_overview_matrix_site",
        lambda path, **k: built.append((path, k.get("all_destinations", False))),
    )
    return built


def test_include_overview_matrix_rebuilds_after_load_db(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """`deploy --include-overview-matrix` does what a follow-up
    `deploy-overview` would: the prod-only matrix on every selected site, plus
    dev's all-destinations preview (#241) — the file dev's /matrix serves."""
    built = _record_overview_steps(monkeypatch)
    deploy._run_build_pipeline(
        ["dev", "int"],
        load_db=True,
        build=False,
        restart=False,
        preprocess=False,
        run_tests=False,
        include_overview_matrix=True,
    )
    dev, int_ = deploy.INSTANCE_PATHS["dev"], deploy.INSTANCE_PATHS["int"]
    assert built == [(dev, False), (dev, True), (int_, False)]


def test_overview_matrix_is_off_by_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    built = _record_overview_steps(monkeypatch)
    deploy._run_build_pipeline(
        ["dev"],
        load_db=True,
        build=False,
        restart=False,
        preprocess=False,
        run_tests=False,
    )
    assert built == []


def test_deploy_cli_passes_include_overview_matrix(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from click.testing import CliRunner

    from processing.click.main import cli

    seen: dict[str, object] = {}
    monkeypatch.setattr(deploy, "run_deploy", lambda **k: seen.update(k))
    result = CliRunner().invoke(
        cli,
        ["deploy", "--instances", "dev", "--load-db", "--include-overview-matrix"],
    )
    assert result.exit_code == 0, result.output
    assert seen["include_overview_matrix"] is True
    assert seen["load_db"] is True


def test_ssh_builders_quote_env_vars_and_evaluate_rscript_dynamically(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import shlex

    tricky_rscript = "/opt/my R/bin/Rscript; echo PWNED"
    monkeypatch.setenv("SSPSYGENE_RSCRIPT", tricky_rscript)

    ssh_cmds: list[str] = []
    monkeypatch.setattr(
        deploy,
        "_run_ssh",
        lambda host, cmd, **kw: ssh_cmds.append(cmd)
        or subprocess.CompletedProcess(["ssh"], 0, stdout="", stderr=""),
    )
    monkeypatch.setattr(
        deploy,
        "_run_promote",
        lambda local, cmd, **kw: ssh_cmds.append(cmd)
        or subprocess.CompletedProcess(["bash"], 0, stdout="", stderr=""),
    )

    quoted_rscript = shlex.quote(tricky_rscript)
    assert f"SSPSYGENE_RSCRIPT={quoted_rscript}" in deploy._site_sspsygene_cmd(
        "/hive/custom", ["verify-destination"]
    )
    assert "cd /hive/custom" in deploy._site_sspsygene_cmd(
        "/hive/custom", ["verify-destination"]
    )
    assert deploy.INSTANCE_PATHS["dev"] not in deploy._site_sspsygene_cmd(
        "/hive/custom", ["verify-destination"]
    )

    deploy._step_deploy_site(
        "/hive/custom",
        label="CUSTOM",
        load_db=True,
        build=True,
        env_vars=deploy._site_env("/hive/custom"),
    )
    deploy._step_meta_analysis_site(
        "/hive/custom", label="CUSTOM", env_vars=deploy._site_env("/hive/custom")
    )
    deploy._step_overview_matrix_site(
        "/hive/custom", label="CUSTOM", env_vars=deploy._site_env("/hive/custom")
    )

    # load-db, npm install, npm run build, npm chmod sweep, meta-analysis, overview-matrix
    assert any(f"SSPSYGENE_RSCRIPT={quoted_rscript}" in c for c in ssh_cmds)
    assert sum(f"SSPSYGENE_RSCRIPT={quoted_rscript}" in c for c in ssh_cmds) == 3
    assert any(
        'find node_modules .next -user "$(id -un)"' in c and "chmod g+ws" in c
        for c in ssh_cmds
    )

    # _step_run_tests_site quotes env vars inside bash -c inner command
    monkeypatch.setattr(
        deploy.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(["test.sh"], 0, stdout="", stderr=""),
    )
    ssh_cmds.clear()
    deploy._step_run_tests_site(
        "/hive/custom",
        label="CUSTOM",
        base_url="http://localhost:3000",
        env_vars=deploy._site_env("/hive/custom"),
    )
    assert len(ssh_cmds) == 1
    assert "SSPSYGENE_RSCRIPT=" in ssh_cmds[0]
    assert "echo PWNED" in ssh_cmds[0]
    assert "; echo PWNED conda" not in ssh_cmds[0]

    # _step_preprocess_site quotes env_vars and runs data/datasets repair sweep
    monkeypatch.setattr(
        deploy,
        "_run_ssh",
        lambda host, cmd, **kw: ssh_cmds.append(cmd)
        or subprocess.CompletedProcess(
            ["ssh"], 0, stdout="data/datasets/ds1\n", stderr=""
        ),
    )
    proc_cmds: list[list[str]] = []

    def fake_proc_run(cmd: list[str], **kw: object) -> subprocess.CompletedProcess[str]:
        proc_cmds.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(deploy.subprocess, "run", fake_proc_run)
    ssh_cmds.clear()
    deploy._step_preprocess_site(
        "/hive/custom",
        label="CUSTOM",
        env_vars=deploy._site_env("/hive/custom"),
        instance="dev",
    )
    assert any(f"SSPSYGENE_RSCRIPT={quoted_rscript}" in c[-1] for c in proc_cmds)
    assert any(
        'find data/datasets -user "$(id -un)"' in c and "chmod g+rws,o+rx" in c
        for c in ssh_cmds
    )


def test_dynamic_rscript_reaches_deploy_orchestrators(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import shlex

    tricky = "/tmp/dynamic R/Rscript"
    monkeypatch.setenv("SSPSYGENE_RSCRIPT", tricky)
    seen_envs: list[dict[str, str] | None] = []

    monkeypatch.setattr(deploy, "_preflight_checks", lambda: None)
    monkeypatch.setattr(deploy, "_step_push", lambda **k: deploy.PushResult())
    monkeypatch.setattr(deploy, "_step_pull_all", lambda *a, **k: None)
    monkeypatch.setattr(
        deploy,
        "_step_meta_analysis_site",
        lambda *a, **k: seen_envs.append(k.get("env_vars")),
    )
    monkeypatch.setattr(
        deploy,
        "_step_overview_matrix_site",
        lambda *a, **k: seen_envs.append(k.get("env_vars")),
    )
    monkeypatch.setattr(
        deploy,
        "_step_deploy_site",
        lambda *a, **k: seen_envs.append(k.get("env_vars")),
    )

    deploy.run_deploy_meta_analysis(no_push=True, instances="dev")
    deploy._step_overview_matrix_sites(["dev"])
    deploy._run_build_pipeline(
        ["dev"],
        load_db=True,
        build=False,
        restart=False,
        preprocess=False,
        run_tests=False,
    )
    assert len(seen_envs) == 4
    for env in seen_envs:
        assert env is not None
        assert env.get("SSPSYGENE_RSCRIPT") == tricky
        assert f"SSPSYGENE_RSCRIPT={shlex.quote(tricky)}" in deploy._format_env_prefix(env)


def test_pid_validation_filters_non_digits(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ps_out = (
        "user  12345  1 0 10:00 ? 00:00:01 npm start --port 3000\n"
        "user  -9999  1 0 10:00 ? 00:00:01 npm start --port 3000\n"
        "user  abc    1 0 10:00 ? 00:00:01 npm start --port 3000\n"
    )
    monkeypatch.setattr(
        deploy.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(["ps"], 0, stdout=ps_out, stderr=""),
    )
    assert deploy._find_npm_pids_local([3000]) == [
        ("12345", "user  12345  1 0 10:00 ? 00:00:01 npm start --port 3000")
    ]

    ssh_cmds: list[str] = []

    def fake_run_ssh(host: str, cmd: str, **kw: object) -> subprocess.CompletedProcess[str]:
        ssh_cmds.append(cmd)
        if "grep -E" in cmd:
            return subprocess.CompletedProcess(["ssh"], 0, stdout=ps_out, stderr="")
        return subprocess.CompletedProcess(["ssh"], 0, stdout="", stderr="")

    monkeypatch.setattr(deploy, "_run_ssh", fake_run_ssh)
    deploy._step_restart_psygene(["dev"])
    kill_cmds = [c for c in ssh_cmds if c.startswith("kill ")]
    assert kill_cmds == ["kill 12345"]


def test_preflight_checks_raises_on_nonzero_git_exit(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        deploy.subprocess,
        "run",
        lambda *a, **k: subprocess.CompletedProcess(
            ["git"], 128, stdout="", stderr="fatal: not a git repository"
        ),
    )
    with pytest.raises(DeployError, match="git status"):
        deploy._preflight_checks()

    calls = iter(
        [
            subprocess.CompletedProcess(["git"], 0, stdout="", stderr=""),
            subprocess.CompletedProcess(
                ["git"], 128, stdout="", stderr="fatal: bad HEAD"
            ),
        ]
    )
    monkeypatch.setattr(deploy.subprocess, "run", lambda *a, **k: next(calls))
    with pytest.raises(DeployError, match="git rev-parse"):
        deploy._preflight_checks()


def test_sqlite_probes_handle_special_paths_empty_scalar_and_bad_table(
    tmp_path: Path,
) -> None:
    import sqlite3

    db = tmp_path / "a'b c?d#e.db"
    conn = sqlite3.connect(db)
    conn.executescript(
        "CREATE TABLE items (name TEXT);"
        "INSERT INTO items VALUES ('alpha'), ('beta');"
        "CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);"
        "INSERT INTO build_info VALUES ('build_uuid', 'u123');"
    )
    conn.commit()
    conn.close()

    assert deploy._sqlite_scalar(
        True, str(db), "SELECT count(*) FROM items WHERE name = ?", params=("alpha",), desc="count"
    ) == 1
    assert deploy._sqlite_scalar(
        True, str(db), "SELECT 1 FROM items WHERE name = ?", params=("missing",), desc="empty"
    ) is None
    assert deploy._sqlite_rows(
        True, str(db), "SELECT name FROM items WHERE name != ? ORDER BY name", params=("alpha",), desc="rows"
    ) == ["beta"]
    assert deploy._read_build_uuid(True, str(db), "build_info", "build_uuid", desc="uuid") == "u123"
    with pytest.raises(ValueError, match="Invalid SQL identifier"):
        deploy._read_build_uuid(True, str(db), "bad;table", "build_uuid", desc="bad")


def test_step_deploy_site_build_uses_npm_ci_not_npm_install(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ssh_cmds: list[str] = []
    monkeypatch.setattr(
        deploy,
        "_run_ssh",
        lambda _host, cmd, **_kw: ssh_cmds.append(cmd)
        or subprocess.CompletedProcess(["ssh"], 0, stdout="", stderr=""),
    )
    deploy._step_deploy_site("/hive/custom", label="CUSTOM", load_db=False, build=True)

    assert any("npm ci" in c for c in ssh_cmds)
    assert not any("npm install" in c for c in ssh_cmds)
    assert any("npm run build" in c for c in ssh_cmds)


def test_deploy_facade_exports_and_ops_wiring() -> None:
    """Verify backward-compatible facade exports and clean ops/ imports."""
    import ast
    import inspect

    required_deploy_symbols = [
        "PSYGENE",
        "PSYGENE_PROXY_JUMP",
        "PSYGENE_SSH_HOST",
        "DEV_PATH",
        "INT_PATH",
        "PROD_PATH",
        "INSTANCE_PATHS",
        "DEPLOY_REPO",
        "DeployError",
        "PushResult",
        "_run_ssh",
        "_ssh_command",
        "_preflight_checks",
        "_step_push",
        "_github_repo_slug",
        "_find_deploy_remote",
        "_step_pull_all",
        "_step_deploy_site",
        "_step_restart_psygene",
        "_site_sspsygene_cmd",
        "_verify_promoted",
        "_confirm_prod_db_rebuild",
        "_run_promote",
        "_resolve_promote_local",
        "_run_build_pipeline",
        "run_deploy",
        "run_deploy_meta_analysis",
        "run_deploy_overview",
        "run_restart",
        "run_promote_dev_to",
        "run_promote_dev_to_prod",
        "run_promote_dev_to_int",
        "_detect_missing_dependency",
        "_detect_missing_input_file",
        "subprocess",
    ]
    for sym in required_deploy_symbols:
        assert hasattr(deploy, sym), f"processing.deploy missing {sym}"

    # _verify_promoted dropped unused target_path while preserving exports_dir.
    sig = inspect.signature(deploy._verify_promoted)
    assert "target_path" not in sig.parameters
    assert "exports_dir" in sig.parameters

    # push_data, pull_data, and preprocess_local must not import from deploy
    # (and push_data must not import from pull_data) nor reference my_logger.
    src_root = Path(deploy.__file__).resolve().parent
    for rel, forbidden_modules in [
        ("push_data.py", {"processing.deploy", "processing.pull_data"}),
        ("pull_data.py", {"processing.deploy"}),
        ("preprocess_local.py", {"processing.deploy"}),
        ("deploy.py", set()),
        ("deploy_ops/git_ops.py", set()),
        ("deploy_ops/site_steps.py", set()),
        ("deploy_ops/restart.py", set()),
        ("deploy_ops/promote.py", set()),
    ]:
        source = (src_root / rel).read_text(encoding="utf-8")
        assert "my_logger" not in source, f"{rel} still references my_logger"
        tree = ast.parse(source)
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module in forbidden_modules:
                raise AssertionError(
                    f"{rel} must not import from {node.module}"
                )

