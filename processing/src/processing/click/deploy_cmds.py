"""Deployment, promotion, restart, and live E2E CLI commands."""

from __future__ import annotations

import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

import click

from processing.click.common import cli

_F = TypeVar("_F", bound=Callable[..., object])


@cli.command()
@click.option(
    "--load-db",
    is_flag=True,
    default=False,
    help="Run sspsygene load-db on each deployed site.",
)
@click.option(
    "--no-push",
    is_flag=True,
    default=False,
    help="Skip the local git push step.",
)
@click.option(
    "--allow-undeployed-commits",
    is_flag=True,
    default=False,
    help="Only matters when your branch doesn't push to the repository the "
    "servers pull from (sspsygene-dracc/psypheno): deploy that repository's "
    "main as-is even though HEAD has commits it doesn't. Those commits are NOT "
    "deployed; a warning is printed at the start and end of the run.",
)
@click.option(
    "--instances",
    type=str,
    default=None,
    help="Comma-separated subset of {dev, int, prod} to deploy to. Order in "
    "the list is ignored — instances are iterated in dev→int→prod order. "
    "Note: the three sites are independent (dev stages prod's public datasets; "
    "int is a parallel site for embargoed data) — this is not a staging chain. "
    "Default: all three.",
)
@click.option(
    "--build/--no-build",
    default=False,
    help="Run `npm install` + `npm run build` on each selected site. Default "
    "is off — wranglers running data/preprocess-only deploys never need this. "
    "Pass --build when JS/TS under web/ has changed. Implies --restart unless "
    "--no-restart is passed (the build mints a new Next.js build ID that "
    "invalidates the running service's served HTML).",
)
@click.option(
    "--restart/--no-restart",
    default=None,
    help="Restart web servers on psygene for the deployed instances after "
    "build/load-db (and before --run-tests, so e2e hits the new build). "
    "Default tracks --build: if you're building, you're restarting. Note "
    "the restart step uses kill-and-respawn against npm processes you own, "
    "so it only effectively bounces services whose systemd unit's User= "
    "matches the SSH'd user — currently `jbirgmei`. For other wranglers it "
    "silently no-ops; ask Johannes to restart, or `sudo systemctl restart "
    "sspsygene-dev` if you have sudo and don't mind the prompt.",
)
@click.option(
    "--preprocess",
    is_flag=True,
    default=False,
    help="Run each dataset's preprocess.py on every selected site before "
    "load-db. Independent of --load-db; running preprocess alone refreshes "
    "the processed CSVs without rebuilding the DB.",
)
@click.option(
    "--run-tests",
    is_flag=True,
    default=False,
    help="Run scripts/test.sh all on each selected site after build/load-db "
    "and (if --restart is set) restart, so the e2e tests hit the freshly "
    "deployed code. Includes the built-DB sanity check and playwright "
    "e2e against the deployed URL. Hard-aborts on first failure.",
)
@click.option(
    "--include-meta-analysis",
    is_flag=True,
    default=False,
    help="Also refresh the separate meta DB (sspsygene-meta.db) on each "
    "selected site after load-db (issue #176). Off by default: the dataset "
    "deploy and the meta-analysis are on independent cadences. Equivalent to "
    "running `sspsygene deploy-meta-analysis` on the same instances afterward.",
)
@click.option(
    "--include-overview-matrix",
    is_flag=True,
    default=False,
    help="Also rebuild the overview matrix (sspsygene-overview.db, #222) on "
    "each selected site after load-db — on dev including the all-destinations "
    "preview that dev's /matrix serves (#241). Off by default. Equivalent to "
    "running `sspsygene deploy-overview` on the same instances afterward.",
)
def deploy(
    load_db: bool,
    no_push: bool,
    instances: str | None,
    build: bool,
    restart: bool | None,
    preprocess: bool,
    run_tests: bool,
    include_meta_analysis: bool,
    include_overview_matrix: bool,
    allow_undeployed_commits: bool,
) -> None:
    """Deploy to production, dev, and internal sites on psygene."""
    from processing import deploy as deploy_mod

    deploy_mod.run_deploy(
        load_db=load_db,
        no_push=no_push,
        instances=instances,
        build=build,
        restart=restart,
        preprocess=preprocess,
        run_tests=run_tests,
        include_meta_analysis=include_meta_analysis,
        include_overview_matrix=include_overview_matrix,
        allow_undeployed_commits=allow_undeployed_commits,
    )


@cli.command(name="deploy-meta-analysis")
@click.option(
    "--no-push",
    is_flag=True,
    default=False,
    help="Skip the local git push step.",
)
@click.option(
    "--allow-undeployed-commits",
    is_flag=True,
    default=False,
    help="Only matters when your branch doesn't push to the repository the "
    "servers pull from (sspsygene-dracc/psypheno): deploy that repository's "
    "main as-is even though HEAD has commits it doesn't. Those commits are NOT "
    "deployed; a warning is printed at the start and end of the run.",
)
@click.option(
    "--instances",
    type=str,
    default=None,
    help="Comma-separated subset of {dev, int, prod} to refresh meta on. "
    "Default: all three. The three sites are independent — this refreshes "
    "each site's sspsygene-meta.db from that site's own sspsygene.db.",
)
@click.option(
    "--no-r-cache",
    is_flag=True,
    default=False,
    help="Bypass the R meta-analysis result cache on the server, forcing "
    "every R job to re-run.",
)
@click.option(
    "--force",
    is_flag=True,
    default=False,
    help="Rebuild each site's meta DB even when its inputs are unchanged "
    "(passes --force to `sspsygene meta-analysis`).",
)
def deploy_meta_analysis(
    no_push: bool,
    allow_undeployed_commits: bool,
    instances: str | None,
    no_r_cache: bool,
    force: bool,
) -> None:
    """Refresh sspsygene-meta.db on psygene sites (separate from `deploy`).

    Pushes + pulls code, then runs `sspsygene meta-analysis` on each selected
    site against that site's existing sspsygene.db. Does not rebuild datasets,
    build the web app, or restart services. Invoke on your own cadence when you
    want the combined-p-value rankings refreshed (issue #176)."""
    from processing import deploy as deploy_mod

    deploy_mod.run_deploy_meta_analysis(
        no_push=no_push,
        instances=instances,
        no_r_cache=no_r_cache,
        allow_undeployed_commits=allow_undeployed_commits,
        force=force,
    )


@cli.command(name="deploy-overview")
@click.option(
    "--no-push",
    is_flag=True,
    default=False,
    help="Skip the local git push step.",
)
@click.option(
    "--allow-undeployed-commits",
    is_flag=True,
    default=False,
    help="Only matters when your branch doesn't push to the repository the "
    "servers pull from (sspsygene-dracc/psypheno): deploy that repository's "
    "main as-is even though HEAD has commits it doesn't. Those commits are NOT "
    "deployed; a warning is printed at the start and end of the run.",
)
@click.option(
    "--instances",
    type=str,
    default=None,
    help="Comma-separated subset of {dev, int, prod} to refresh the overview "
    "matrix on. Default: all three. The three sites are independent — this "
    "rebuilds each site's sspsygene-overview.db from that site's own "
    "sspsygene.db.",
)
@click.option(
    "--min-sig-groups",
    type=int,
    default=2,
    show_default=True,
    help="Eligibility floor for the expanded columns (see `overview-matrix`).",
)
def deploy_overview(
    no_push: bool,
    allow_undeployed_commits: bool,
    instances: str | None,
    min_sig_groups: int,
) -> None:
    """Refresh sspsygene-overview.db on psygene sites (separate from `deploy`).

    Pushes + pulls code, then runs `sspsygene overview-matrix` on each selected
    site against that site's existing sspsygene.db. Does not rebuild datasets,
    build the web app, or restart services — the web process auto-detects the
    new overview DB the same way it detects a rebuilt sspsygene.db. Multi-user
    safe (no systemd/kill interaction), mirroring `deploy-meta-analysis` (#222).

    On dev it also builds sspsygene-overview-all.db (`--all-destinations`, #241),
    the preview that includes dev- and int-only datasets; dev serves that one."""
    from processing import deploy as deploy_mod

    deploy_mod.run_deploy_overview(
        no_push=no_push,
        instances=instances,
        min_sig_groups=min_sig_groups,
        allow_undeployed_commits=allow_undeployed_commits,
    )


def _promote_options(fn: _F) -> _F:
    """Shared option stack for promote-dev-to-prod / promote-dev-to-int."""
    for decorator in reversed(
        [
            click.option(
                "--include-meta-analysis/--no-meta-analysis",
                "include_meta_analysis",
                default=True,
                help="Also copy dev's meta-analysis DB (sspsygene-meta.db) "
                "alongside the main dataset DB. On by default so the target's "
                "meta stays consistent with the promoted main DB. If dev's "
                "meta or overview DB is stale or missing relative to dev's "
                "main DB, it is rebuilt on dev first (slow: the meta-analysis "
                "runs R). With --no-meta-analysis the target keeps its "
                "current meta DB, and the destination check aborts the "
                "promotion if that one is stale.",
            ),
            click.option(
                "--local/--ssh",
                "local",
                default=None,
                help="Force running the promotion locally (on hgwdev/psygene) "
                "or over SSH (from a laptop, proxy-jumping through hgwdev). "
                "Default: auto-detect by whether the /hive trees are visible "
                "as local directories.",
            ),
            click.option(
                "--dry-run",
                is_flag=True,
                default=False,
                help="Print what would be built and copied without modifying "
                "any files.",
            ),
            click.option(
                "--resume-rollback",
                is_flag=True,
                default=False,
                help="Roll back an interrupted promotion recorded in the "
                "target's .promote-state.json journal and exit without "
                "promoting.",
            ),
        ]
    ):
        fn = decorator(fn)
    return fn


@cli.command(name="promote-dev-to-prod")
@_promote_options
def promote_dev_to_prod(
    include_meta_analysis: bool,
    local: bool | None,
    dry_run: bool,
    resume_rollback: bool,
) -> None:
    """Derive int's and prod's DBs from dev's build and swap them in.

    Promotes int first, then prod: every dataset on prod is also on int, so
    publishing is one step. If int fails, prod is left untouched.

    dev is the only site that builds. This subsets dev's superset down to the
    datasets whose `deployTo` includes `prod` (#225), verifies the result
    before and after the swap, and copies it plus dev's `sspsygene-meta.db` and
    `sspsygene-overview.db` into prod's db dir. dev and prod share /hive, so
    it is a local `cp` + `mv` on the server — no cross-host rsync and no
    service restart (the web app re-opens on inode change).

    \b
    The meta and overview DBs are copied verbatim rather than subsetted: they
    are computed from prod-labelled inputs only, so the same bytes are correct
    on every instance.

    \b
    On any destination-check failure the promotion aborts, prod is left
    untouched, and the command exits non-zero. There is no --force.

    \b
        # from a laptop
        sspsygene promote-dev-to-prod
        # on hgwdev or psygene
        sspsygene promote-dev-to-prod --local
    """
    from processing import deploy as deploy_mod

    deploy_mod.run_promote_dev_to_prod(
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
        resume_rollback=resume_rollback,
    )


@cli.command(name="promote-dev-to-int")
@_promote_options
def promote_dev_to_int(
    include_meta_analysis: bool,
    local: bool | None,
    dry_run: bool,
    resume_rollback: bool,
) -> None:
    """Derive int's DB from dev's build and swap it in (no rebuild on int).

    Updates int alone, e.g. for an embargoed dataset that must not go further;
    promote-dev-to-prod does this step too. Subsets to the datasets whose
    `deployTo` includes `int` (#225). int used to be neither a
    source nor a target — it built its own tree — which is why an embargoed
    dataset landing in dev could reach prod unnoticed. It is now a target of
    dev like prod is, with its dataset set declared in config rather than
    implied by which payloads someone rsynced. dev remains the only source.

    \b
        sspsygene promote-dev-to-int
        sspsygene promote-dev-to-int --local
    """
    from processing import deploy as deploy_mod

    deploy_mod.run_promote_dev_to_int(
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
        resume_rollback=resume_rollback,
    )


@cli.command(name="restart")
@click.argument(
    "instances",
    nargs=-1,
    type=click.Choice(["dev", "int", "prod"], case_sensitive=False),
)
def restart(instances: tuple[str, ...]) -> None:
    """Restart web server(s) on psygene by killing them so systemd respawns.

    Run this DIRECTLY ON psygene. For each named instance it finds the
    `npm start --port NNNN` process, kills it (systemd auto-restarts the
    unit), and waits for the service to come back on localhost. Pass one or
    more of {dev, int, prod}:

        sspsygene restart prod
        sspsygene restart dev int

    This is the standalone equivalent of `sspsygene deploy --restart`'s
    restart step, minus the SSH (it's already local) and minus push/pull/
    build/load-db. Caveat: the systemd units run as jbirgmei, so `kill` only
    bounces a service when you run this as jbirgmei. As another user it finds
    no matching processes and no-ops; ask Johannes, or `sudo systemctl
    restart sspsygene{,-dev,-int}` if you have sudo.
    """
    from processing import deploy as deploy_mod

    if not instances:
        raise click.UsageError(
            "Specify at least one instance to restart: "
            + ", ".join(deploy_mod.INSTANCE_ORDER)
        )
    requested = {i.lower() for i in instances}
    deploy_mod.run_restart([i for i in deploy_mod.INSTANCE_ORDER if i in requested])


@cli.command(name="e2e-deployed")
@click.argument(
    "instance", type=click.Choice(["dev", "int", "prod"], case_sensitive=False)
)
def e2e_deployed(instance: str) -> None:
    """Run playwright e2e tests locally against a deployed instance.

    Sets E2E_BASE_URL to the instance's public URL and delegates to
    scripts/test.sh e2e — playwright drives browsers from web/node_modules
    against the deployed site. No ssh, no rebuild, no DB rebuild.
    """
    from processing import deploy as deploy_mod

    base_url = deploy_mod.INSTANCE_E2E_URLS[instance.lower()]
    # deploy_cmds.py is at <repo>/processing/src/processing/click/deploy_cmds.py
    repo_root = Path(__file__).resolve().parents[4]
    test_sh = repo_root / "scripts" / "test.sh"
    if not test_sh.is_file():
        raise click.ClickException(f"scripts/test.sh not found at {test_sh}")

    click.echo(f">>> e2e against {base_url}")
    env = {**os.environ, "E2E_BASE_URL": base_url}
    rc = subprocess.run([str(test_sh), "e2e"], env=env).returncode
    if rc != 0:
        raise click.exceptions.Exit(rc)
