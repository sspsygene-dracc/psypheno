"""Deployment automation for SSPsyGene.

Automates the full deployment workflow. The three instances are independent
deploys, not a staging chain — dev is the staging instance for prod (public
datasets land on dev first, then prod); int is a parallel site for embargoed
datasets whose dataset set may be disjoint from prod's. When `--instances`
lists more than one, they're processed in dev→int→prod order for log clarity,
but they don't gate each other.

Implementation lives under ``processing.deploy_ops``; this module serves as the
top-level orchestrator and backward-compatible facade for callers and tests.
"""

from __future__ import annotations

import subprocess  # noqa: F401  (re-exported for test monkeypatching)

import click

from processing.deploy_ops.git_ops import (  # noqa: F401
    DEPLOY_REPO,
    GIT_BRANCH,
    PushResult,
    _branch_upstream_remote,
    _echo_push_warning,
    _find_deploy_remote,
    _github_repo_slug,
    _preflight_checks,
    _step_pull_all,
    _step_push,
    _verify_site_has_commit,
)
from processing.deploy_ops.promote import (  # noqa: F401
    _DERIVED_DBS,
    DB_FILENAME,
    META_DB_FILENAME,
    OVERVIEW_DB_FILENAME,
    PROMOTE_JOURNAL_FILENAME,
    _assert_source_db,
    _db_file,
    _on_hive_host,
    _promote_journal_path,
    _promote_sequence,
    _read_build_uuid,
    _refresh_derived_dbs,
    _remote_verify_destination,
    _resolve_promote_local,
    _rollback_swap,
    _run_promote,
    _site_sspsygene_cmd,
    _sqlite_rows,
    _sqlite_scalar,
    _stale_derived_dbs,
    _subset_db_filename,
    _subset_exports_dirname,
    _verify_promoted,
    run_promote_dev_to,
    run_promote_dev_to_int,
    run_promote_dev_to_prod,
)
from processing.deploy_ops.restart import (  # noqa: F401
    _find_npm_pids_local,
    _step_restart_psygene,
    _wait_for_local_service,
    run_restart,
)
from processing.deploy_ops.site_steps import (  # noqa: F401
    DEV_ENV,
    INSTANCE_ENVS,
    INT_ENV,
    PREPROCESS_MAX_WORKERS,
    PROD_ENV,
    _detect_missing_dependency,
    _detect_missing_input_file,
    _site_env,
    _step_deploy_site,
    _step_meta_analysis_site,
    _step_overview_matrix_site,
    _step_overview_matrix_sites,
    _step_preprocess_site,
    _step_run_tests_site,
)
from processing.instances import (  # noqa: F401
    DEV_PATH,
    INSTANCE_E2E_URLS,
    INSTANCE_LABELS,
    INSTANCE_ORDER,
    INSTANCE_PATHS,
    INSTANCE_PORTS,
    INT_PATH,
    PROD_PATH,
)
from processing.ops.ssh import (  # noqa: F401
    BUILD_TIMEOUT,
    CONDA_ENV,
    CONDA_INIT,
    HEARTBEAT_INTERVAL,
    LOAD_DB_TIMEOUT,
    LOCAL_TIMEOUT,
    PREPROCESS_TIMEOUT,
    PSYGENE,
    PSYGENE_PROXY_JUMP,
    PSYGENE_SSH_HOST,
    SSH_TIMEOUT,
    TEST_TIMEOUT,
    DeployError,
    _Heartbeat,
)
from processing.ops.ssh import format_env_prefix as _format_env_prefix  # noqa: F401
from processing.ops.ssh import run_local as _run_local  # noqa: F401
from processing.ops.ssh import run_ssh as _run_ssh  # noqa: F401
from processing.ops.ssh import ssh_command as _ssh_command  # noqa: F401


def _resolve_instances(instances: str | None) -> list[str]:
    """Parse the --instances string and return the requested instances in INSTANCE_ORDER."""
    if instances is None:
        return list(INSTANCE_ORDER)
    tokens = [t.strip() for t in instances.split(",") if t.strip()]
    if not tokens:
        raise click.ClickException(
            "--instances must list at least one of: " + ", ".join(INSTANCE_ORDER)
        )
    valid = set(INSTANCE_ORDER)
    unknown = sorted({t for t in tokens if t not in valid})
    if unknown:
        raise click.ClickException(
            f"Unknown --instances value(s): {', '.join(unknown)}. "
            f"Valid: {', '.join(INSTANCE_ORDER)}."
        )
    requested = set(tokens)
    return [i for i in INSTANCE_ORDER if i in requested]


def _run_build_pipeline(
    selected: list[str],
    *,
    load_db: bool,
    build: bool,
    restart: bool,
    preprocess: bool,
    run_tests: bool,
    include_meta_analysis: bool = False,
    include_overview_matrix: bool = False,
    expected_sha: str | None = None,
) -> None:
    """Steps 2–5 of a deploy (pull → preprocess/load-db/build → restart →
    tests) on the selected psygene sites."""
    _step_pull_all(selected, expected_sha=expected_sha)

    if preprocess:
        click.secho("\n[3a/5] Running preprocess.py on selected sites", bold=True)
        for inst in selected:
            site_path = INSTANCE_PATHS[inst]
            _step_preprocess_site(
                site_path,
                label=INSTANCE_LABELS[inst],
                env_vars=_site_env(site_path),
                instance=inst,
            )

    click.secho("\n[3/5] Deploying sites on psygene", bold=True)
    for inst in selected:
        site_path = INSTANCE_PATHS[inst]
        _step_deploy_site(
            site_path,
            label=INSTANCE_LABELS[inst],
            load_db=load_db,
            build=build,
            env_vars=_site_env(site_path),
        )

    if include_meta_analysis:
        click.secho(
            "\n[3c/5] Refreshing meta-analysis on selected sites "
            "(--include-meta-analysis)",
            bold=True,
        )
        for inst in selected:
            site_path = INSTANCE_PATHS[inst]
            _step_meta_analysis_site(
                site_path,
                label=INSTANCE_LABELS[inst],
                env_vars=_site_env(site_path),
            )

    if include_overview_matrix:
        click.secho(
            "\n[3d/5] Rebuilding the overview matrix on selected sites "
            "(--include-overview-matrix)",
            bold=True,
        )
        _step_overview_matrix_sites(selected)

    if restart:
        _step_restart_psygene(selected)
    elif build:
        click.secho(
            "\n[4/5] Skipping restart (--no-restart) AFTER --build. Heads up: ",
            bold=True,
        )
        click.echo(
            "      `npm run build` invalidated the running service's served HTML;"
        )
        click.echo(
            "      users may hit 404s on `_buildManifest.js` until you restart."
        )
    else:
        click.secho(
            "\n[4/5] Skipping restart (default for data-only deploys).",
            bold=True,
        )

    if run_tests:
        click.secho("\n[5/5] Running test suite on selected sites", bold=True)
        for inst in selected:
            site_path = INSTANCE_PATHS[inst]
            _step_run_tests_site(
                site_path,
                label=INSTANCE_LABELS[inst],
                base_url=INSTANCE_E2E_URLS[inst],
                env_vars=_site_env(site_path),
            )

    click.secho("\nDeployment complete!", fg="green", bold=True)


def _confirm_prod_db_rebuild(
    selected: list[str],
    *,
    load_db: bool,
    preprocess: bool,
) -> None:
    """Refuse to rebuild the dataset DB directly on int or prod (#178, #225)."""
    targets = [inst for inst in selected if inst in ("int", "prod")]
    if not targets or not (load_db or preprocess):
        return
    names = " and ".join(INSTANCE_LABELS[t].upper() for t in targets)
    promote = "\n".join(
        f"    sspsygene promote-dev-to-{t}" for t in targets
    )
    raise DeployError(
        f"Refusing to rebuild the dataset DB directly on {names}.\n\n"
        f"  Since #225 the dataset DB is built once, on dev, and each other\n"
        f"  instance's DB is derived from it by `subset-db` at promotion time,\n"
        f"  restricted to the datasets whose `deployTo` names that instance.\n"
        f"  Rebuilding in place would need this checkout to hold every dev\n"
        f"  dataset's gitignored payloads — the exact thing that design\n"
        f"  prevents — and would bypass the destination check entirely.\n\n"
        f"  Build on dev, then promote:\n\n"
        f"    sspsygene deploy --load-db --instances dev\n"
        f"{promote}\n\n"
        f"  A code-only deploy to {names.lower()} is still fine — just drop\n"
        f"  --load-db / --preprocess."
    )


def run_deploy(
    *,
    load_db: bool = False,
    no_push: bool = False,
    instances: str | None = None,
    build: bool = False,
    restart: bool | None = None,
    preprocess: bool = False,
    run_tests: bool = False,
    include_meta_analysis: bool = False,
    include_overview_matrix: bool = False,
    allow_undeployed_commits: bool = False,
) -> None:
    """Run the full deployment pipeline from a laptop (SSHes into psygene)."""
    if restart is None:
        restart = build

    selected = _resolve_instances(instances)

    _preflight_checks()
    _confirm_prod_db_rebuild(selected, load_db=load_db, preprocess=preprocess)

    push = _step_push(
        no_push=no_push, allow_undeployed_commits=allow_undeployed_commits
    )

    _run_build_pipeline(
        selected,
        load_db=load_db,
        build=build,
        restart=restart,
        preprocess=preprocess,
        run_tests=run_tests,
        include_meta_analysis=include_meta_analysis,
        include_overview_matrix=include_overview_matrix,
        expected_sha=push.expected_sha,
    )
    _echo_push_warning(push)


def run_deploy_meta_analysis(
    *,
    no_push: bool = False,
    instances: str | None = None,
    no_r_cache: bool = False,
    allow_undeployed_commits: bool = False,
    force: bool = False,
) -> None:
    """Refresh sspsygene-meta.db on the selected psygene sites (issue #176)."""
    selected = _resolve_instances(instances)
    _preflight_checks()

    push = _step_push(
        step="1/3",
        no_push=no_push,
        allow_undeployed_commits=allow_undeployed_commits,
    )

    _step_pull_all(selected, expected_sha=push.expected_sha)

    click.secho("\n[3/3] Running meta-analysis on selected sites", bold=True)
    for inst in selected:
        site_path = INSTANCE_PATHS[inst]
        _step_meta_analysis_site(
            site_path,
            label=INSTANCE_LABELS[inst],
            no_r_cache=no_r_cache,
            env_vars=_site_env(site_path),
            force=force,
        )

    click.secho("\nMeta-analysis deployment complete!", fg="green", bold=True)
    _echo_push_warning(push)


def run_deploy_overview(
    *,
    no_push: bool = False,
    instances: str | None = None,
    min_sig_groups: int = 2,
    allow_undeployed_commits: bool = False,
) -> None:
    """Refresh sspsygene-overview.db on the selected psygene sites (#222)."""
    selected = _resolve_instances(instances)
    _preflight_checks()

    push = _step_push(
        step="1/3",
        no_push=no_push,
        allow_undeployed_commits=allow_undeployed_commits,
    )

    _step_pull_all(selected, expected_sha=push.expected_sha)

    click.secho("\n[3/3] Running overview-matrix on selected sites", bold=True)
    _step_overview_matrix_sites(selected, min_sig_groups=min_sig_groups)

    click.secho("\nOverview-matrix deployment complete!", fg="green", bold=True)
    _echo_push_warning(push)
