"""Deployment automation for SSPsyGene.

Automates the full deployment workflow. The three instances are independent
deploys, not a staging chain — dev is the staging instance for prod (public
datasets land on dev first, then prod); int is a parallel site for embargoed
datasets whose dataset set may be disjoint from prod's. When `--instances`
lists more than one, they're processed in dev→int→prod order for log clarity,
but they don't gate each other.

All steps run on psygene, which has /hive access just like hgwdev and is
also where the systemd-managed web servers live, so the restart step is
local rather than cross-host:
  1. git push (local) — or, if the branch pushes to a remote other than the
     repo the servers pull (DEPLOY_REPO), refuse when HEAD has commits not on
     it; the servers' pull is verified to contain the expected commit
  2. git pull on each selected site (psygene)
  3. Per-site preprocess.py (optional, --preprocess), load-db (optional,
     --load-db), npm install + npm run build (psygene)
  4. Restart web servers on psygene for the deployed instances (optional,
     --restart) — runs BEFORE tests so e2e hits the new build
  5. Run scripts/test.sh all on each deployed site (optional, --run-tests)
"""

from __future__ import annotations

import concurrent.futures
import dataclasses
import getpass
import json
import os
import re
import shlex
import subprocess
import threading
import time
from pathlib import Path

import click

from processing.sql_utils import sanitize_identifier

# Instance identity (names, /hive paths, labels, ports) lives in its own
# dependency-free module so config.py can validate `deployTo:` against the same
# list without importing the deploy stack (#225). Re-exported here because
# callers and tests have always imported these names from `processing.deploy`.
from processing.instances import (  # noqa: F401  (re-exported)
    DEV_PATH,
    INSTANCE_E2E_URLS,
    INSTANCE_LABELS,
    INSTANCE_ORDER,
    INSTANCE_PATHS,
    INSTANCE_PORTS,
    INT_PATH,
    PROD_PATH,
)

# ── Server / path configuration ──────────────────────────────────────────────

PSYGENE = "psygene"
GIT_BRANCH = "main"

# The GitHub repository every server checkout `git pull`s from (`owner/repo`).
# A deploy ships whatever is on this repo's GIT_BRANCH, so step 1 locates the
# local remote pointing here rather than trusting the current branch's upstream
# — the two can differ (a fork, a second remote), and a bare `git push` to the
# wrong one would leave the servers pulling stale code while the deploy still
# reported success.
DEPLOY_REPO = "sspsygene-dracc/psypheno"

# psygene isn't reachable directly from off-campus. Always proxy SSH through
# hgwdev so deploys work without each developer having to add
# `Host psygene / ProxyJump hgwdev` to their personal ~/.ssh/config. We use
# the bare hostname `psygene` (resolved on hgwdev's side) so the host key
# matches anyone who already has a `psygene` entry in known_hosts;
# `StrictHostKeyChecking=accept-new` auto-trusts on first contact rather
# than failing with "host key verification failed" in non-interactive mode.
PSYGENE_SSH_HOST = "psygene"
PSYGENE_PROXY_JUMP = "hgwdev"

def _site_env(path: str) -> dict[str, str]:
    env = {
        "SSPSYGENE_CONFIG_JSON": f"{path}/processing/src/processing/config.json",
        "SSPSYGENE_DATA_DIR": f"{path}/data",
        "SSPSYGENE_DATA_DB": f"{path}/data/db/sspsygene.db",
        # Force `import processing` to resolve to THIS site's checkout. The
        # conda env's editable install pins the package to whichever site
        # was last `pip install -e .`'d (currently int) — without this
        # override, load-db / preprocess.py / pytest for dev or prod would
        # silently run int's code, which can mismatch the deploying site's
        # config schema.
        "PYTHONPATH": f"{path}/processing/src",
    }
    # Pass SSPSYGENE_RSCRIPT through to the remote so the load-db on psygene
    # uses the same Rscript binary the deployer has chosen locally — avoids
    # the system-R / libgfortran mismatch reported on issue #174.
    rscript = os.environ.get("SSPSYGENE_RSCRIPT")
    if rscript:
        env["SSPSYGENE_RSCRIPT"] = rscript
    return env


PROD_ENV = _site_env(PROD_PATH)
DEV_ENV = _site_env(DEV_PATH)
INT_ENV = _site_env(INT_PATH)

INSTANCE_ENVS = {"dev": DEV_ENV, "int": INT_ENV, "prod": PROD_ENV}

_ENV_KEY_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)


def _format_env_prefix(env_vars: dict[str, str] | None) -> str:
    """Format environment assignments with ``shlex.quote`` for shell safety."""
    if not env_vars:
        return ""
    parts: list[str] = []
    for k, v in env_vars.items():
        if not _ENV_KEY_RE.fullmatch(k):
            raise ValueError(f"Invalid environment variable name: {k!r}")
        parts.append(f"{k}={shlex.quote(v)}")
    return " ".join(parts) + " "

CONDA_ENV = "sspsygene"
# Source conda.sh from whichever common location exists for this user, so
# the deploy works regardless of where they installed miniconda/anaconda.
# Each `source` candidate is tried in order; the first existing one wins.
CONDA_INIT = (
    'for f in "$HOME/opt_rocky9/miniconda3/etc/profile.d/conda.sh"'
    ' "$HOME/miniconda3/etc/profile.d/conda.sh"'
    ' "$HOME/anaconda3/etc/profile.d/conda.sh"'
    ' "/opt/conda/etc/profile.d/conda.sh"'
    '; do [ -f "$f" ] && source "$f" && break; done'
)

# Timeouts (seconds)
LOCAL_TIMEOUT = 120
SSH_TIMEOUT = 600
BUILD_TIMEOUT = 900
LOAD_DB_TIMEOUT = 1800
PREPROCESS_TIMEOUT = 1800
TEST_TIMEOUT = 1800


# ── Error handling ───────────────────────────────────────────────────────────


class DeployError(click.ClickException):
    """A deployment step failed."""

    def __init__(self, message: str, detail: str = "") -> None:
        self.detail = detail
        super().__init__(message)

    def format_message(self) -> str:
        msg = self.message
        if self.detail:
            indented = "\n".join(f"  {line}" for line in self.detail.splitlines())
            msg += "\n" + indented
        return msg


# ── Low-level helpers ────────────────────────────────────────────────────────

# Seconds between "still running" pings for a captured (non-streaming) step.
HEARTBEAT_INTERVAL = 15


class _Heartbeat:
    """Emit a periodic "still running" line while a blocking step executes.

    Captured subprocess calls (the non-streaming branch of `_run_local` /
    `_run_ssh`) print nothing between the initial `-> desc` line and the
    command returning, so a slow step — `npm run build`, a big `git pull`,
    a stuck remote — looks indistinguishable from a hang. This spins up a
    daemon thread that prints `... still running (Ns elapsed): <desc>` every
    `HEARTBEAT_INTERVAL` seconds, so the user always sees forward motion and
    a running elapsed time. Steps that already stream their own output
    (load-db, npm install, the test suites) don't use this — their live
    output is the progress signal.
    """

    def __init__(self, desc: str, interval: int = HEARTBEAT_INTERVAL) -> None:
        self._desc = desc
        self._interval = interval
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._beat, daemon=True)
        self._start = 0.0

    def _beat(self) -> None:
        # Event.wait returns True only when stopped; on timeout it returns
        # False, which is our cue to print one heartbeat and loop again.
        while not self._stop.wait(self._interval):
            elapsed = int(time.monotonic() - self._start)
            click.echo(f"     ... still running ({elapsed}s elapsed): {self._desc}")

    def __enter__(self) -> "_Heartbeat":
        self._start = time.monotonic()
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._stop.set()
        self._thread.join(timeout=1)


def _run_local(
    cmd: list[str], *, desc: str, timeout: int = LOCAL_TIMEOUT
) -> subprocess.CompletedProcess[str]:
    """Run a local command; raise DeployError on failure."""
    click.echo(f"  -> {desc}")
    try:
        with _Heartbeat(desc):
            result = subprocess.run(
                cmd, capture_output=True, text=True, timeout=timeout
            )
    except subprocess.TimeoutExpired as e:
        raise DeployError(f"Timed out after {timeout}s: {desc}") from e
    if result.returncode != 0:
        output = (result.stderr or result.stdout or "").strip()
        raise DeployError(f"Failed: {desc}", detail=output)
    return result


def _ssh_command(host: str, *, tty: bool = False) -> list[str]:
    """Build the ssh prefix for *host* (without the remote command).

    For PSYGENE we always inject `-J hgwdev` and `accept-new` host-key
    handling, so deploys succeed without per-user ~/.ssh/config entries
    for `psygene` and without an interactive host-key prompt on first run.

    We also force agent forwarding (`-A`) to psygene. The git remote on the
    server checkouts is `git@github.com:…` (SSH), so the `git pull` step
    authenticates to GitHub *from psygene* — which needs a GitHub-authorized
    key there. Without `-A`, the only ways that worked were a per-user key
    sitting in `~/.ssh` on psygene or a per-user `Host psygene → ForwardAgent
    yes` config block — neither of which the "you don't need a psygene config
    block" deploy design gives wranglers, so their pull failed with
    `Permission denied (publickey)`. `-A` forwards the deployer's *laptop*
    agent (the same one they push from) all the way to psygene, so the pull
    authenticates with no server-side setup. (Forwarding to the final hop of a
    `-J` jump requires `-A` on the command line; a ForwardAgent setting for the
    jump host alone does not reach psygene.)
    """
    cmd = ["ssh"]
    if tty:
        cmd.append("-t")
    if host == PSYGENE:
        cmd.extend(
            [
                "-A",
                "-o", "StrictHostKeyChecking=accept-new",
                "-J", PSYGENE_PROXY_JUMP,
                PSYGENE_SSH_HOST,
            ]
        )
    else:
        cmd.append(host)
    return cmd


def _run_ssh(
    host: str,
    remote_cmd: str,
    *,
    desc: str,
    timeout: int = SSH_TIMEOUT,
    check: bool = True,
    stream: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Run a command on *host* via SSH; raise DeployError on failure."""
    click.echo(f"  -> [{host}] {desc}")
    try:
        if stream:
            proc = subprocess.run(
                [*_ssh_command(host, tty=True), remote_cmd],
                timeout=timeout,
            )
            result = subprocess.CompletedProcess(
                proc.args, proc.returncode, stdout="", stderr=""
            )
        else:
            with _Heartbeat(f"[{host}] {desc}"):
                result = subprocess.run(
                    [*_ssh_command(host), remote_cmd],
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                )
    except subprocess.TimeoutExpired as e:
        raise DeployError(f"Timed out after {timeout}s on {host}: {desc}") from e
    if check and result.returncode != 0:
        output = (result.stderr or result.stdout or "").strip()
        raise DeployError(f"Failed on {host}: {desc}", detail=output)
    return result


# ── Preflight checks ────────────────────────────────────────────────────────


def _preflight_checks() -> None:
    """Verify the local repo is clean and on the expected branch."""
    click.secho("Preflight checks", bold=True)

    # Uncommitted changes to TRACKED files? Untracked files (--untracked-files=no
    # excludes them) are harmless to a deploy — only modifications/staging/
    # deletions of tracked files should block, since those are what a deploy's
    # git pull would conflict with.
    result = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=no"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise DeployError(
            "Preflight check failed: `git status` returned non-zero.",
            detail=(result.stderr or result.stdout or "").strip(),
        )
    if result.stdout.strip():
        raise DeployError(
            "Working directory has uncommitted changes to tracked files — "
            "commit or stash before deploying.",
            detail=result.stdout.strip(),
        )
    click.echo("  -> Tracked files are clean (untracked files ignored)")

    # Correct branch?
    result = subprocess.run(
        ["git", "rev-parse", "--abbrev-ref", "HEAD"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise DeployError(
            "Preflight check failed: `git rev-parse` returned non-zero.",
            detail=(result.stderr or result.stdout or "").strip(),
        )
    branch = result.stdout.strip()
    if branch != GIT_BRANCH:
        click.secho(
            f"  WARNING: On branch '{branch}', not '{GIT_BRANCH}'.",
            fg="yellow",
        )
        if not click.confirm("  Continue anyway?"):
            raise SystemExit(0)
    else:
        click.echo(f"  -> On branch {GIT_BRANCH}")


# ── Deployment steps ────────────────────────────────────────────────────────


@dataclasses.dataclass(frozen=True)
class PushResult:
    """Outcome of step 1: what the servers must end up on after their pull.

    `expected_sha` is the commit each server checkout must contain after
    `git pull` (None = unknown, skip the check). `warning` is set when the
    deploy knowingly ships without some local commits; callers repeat it at
    the end of the run so it isn't lost in the scrollback.
    """

    expected_sha: str | None = None
    warning: str | None = None


def _git(*args: str) -> subprocess.CompletedProcess[str]:
    """Run a local git command quietly and return the result (never raises)."""
    return subprocess.run(
        ["git", *args], capture_output=True, text=True, timeout=LOCAL_TIMEOUT
    )


def _git_out(*args: str) -> str:
    """Run a local git command; return stripped stdout or raise DeployError."""
    result = _git(*args)
    if result.returncode != 0:
        raise DeployError(
            f"Failed: git {' '.join(args)}",
            detail=(result.stderr or result.stdout or "").strip(),
        )
    return result.stdout.strip()


def _github_repo_slug(url: str) -> str | None:
    """`owner/repo` (lowercased) for a GitHub remote URL, else None.

    Accepts the scp-like ssh form (`git@github.com:owner/repo.git`), ssh:// and
    https:// URLs, with or without the `.git` suffix or a trailing slash.
    """
    m = re.match(
        r"^(?:[\w.-]+@github\.com:|(?:ssh|https?|git)://(?:[^@/]+@)?github\.com/)"
        r"([^/]+/[^/]+?)(?:\.git)?/?$",
        url.strip(),
    )
    return m.group(1).lower() if m else None


def _find_deploy_remote() -> str | None:
    """Name of the local remote pointing at DEPLOY_REPO, if any."""
    for name in _git_out("remote").split():
        url = _git_out("remote", "get-url", name)
        if _github_repo_slug(url) == DEPLOY_REPO.lower():
            return name
    return None


def _branch_upstream_remote(branch: str) -> str | None:
    """The remote `git push` would push *branch* to, or None if unset."""
    result = _git("config", "--get", f"branch.{branch}.remote")
    if result.returncode != 0:
        return None
    return result.stdout.strip() or None


def _step_push(
    *,
    step: str = "1/5",
    no_push: bool = False,
    allow_undeployed_commits: bool = False,
) -> PushResult:
    """Step 1: make sure the commit the servers will pull is the one intended.

    The servers pull GIT_BRANCH from DEPLOY_REPO. Three layouts:

    * The current branch pushes to the DEPLOY_REPO remote (the normal case):
      push as always; the servers must then contain HEAD.
    * The branch pushes somewhere else: never push on the deploy's behalf.
      Fetch the DEPLOY_REPO remote and refuse if HEAD has commits missing from
      its GIT_BRANCH — they would silently not be deployed. With
      `allow_undeployed_commits`, deploy that remote's GIT_BRANCH as-is, loudly.
    * No local remote points at DEPLOY_REPO: fall back to a bare `git push`.
    """
    deploy_remote = _find_deploy_remote()
    branch = _git_out("rev-parse", "--abbrev-ref", "HEAD")
    pushes_to_deploy_remote = (
        deploy_remote is not None
        and _branch_upstream_remote(branch) == deploy_remote
    )

    if deploy_remote is None or pushes_to_deploy_remote:
        if no_push:
            click.secho(f"\n[{step}] Skipping git push (--no-push)", bold=True)
            if deploy_remote is None:
                return PushResult()
            _run_local(
                ["git", "fetch", deploy_remote, GIT_BRANCH],
                desc=f"git fetch {deploy_remote} {GIT_BRANCH}",
            )
            return PushResult(
                expected_sha=_git_out("rev-parse", f"{deploy_remote}/{GIT_BRANCH}")
            )
        click.secho(f"\n[{step}] Pushing local changes", bold=True)
        _run_local(["git", "push"], desc="git push")
        return PushResult(expected_sha=_git_out("rev-parse", "HEAD"))

    remote_ref = f"{deploy_remote}/{GIT_BRANCH}"
    click.secho(
        f"\n[{step}] Checking {remote_ref} (what the servers pull) — not pushing",
        bold=True,
    )
    click.echo(
        f"  -> '{branch}' pushes to "
        f"'{_branch_upstream_remote(branch) or '(no upstream)'}', but the servers "
        f"pull {DEPLOY_REPO} ('{deploy_remote}'); the deploy won't push there."
    )
    _run_local(
        ["git", "fetch", deploy_remote, GIT_BRANCH],
        desc=f"git fetch {deploy_remote} {GIT_BRANCH}",
    )
    expected_sha = _git_out("rev-parse", remote_ref)
    undeployed = _git_out(
        "log", "--format=%h %s", f"{remote_ref}..HEAD"
    ).splitlines()
    remote_only = int(_git_out("rev-list", "--count", f"HEAD..{remote_ref}"))
    if remote_only:
        click.echo(
            f"  -> {remote_ref} has {remote_only} commit(s) not in your checkout; "
            "the servers will get them too."
        )
    if not undeployed:
        click.echo(f"  -> HEAD is on {remote_ref}; deploying {expected_sha[:10]}")
        return PushResult(expected_sha=expected_sha)

    listing = "\n".join(undeployed[:20])
    if len(undeployed) > 20:
        listing += f"\n… and {len(undeployed) - 20} more"
    if not allow_undeployed_commits:
        raise DeployError(
            f"{len(undeployed)} local commit(s) are not on {remote_ref}, which is "
            f"what the servers pull — they would not be deployed. Push them to "
            f"{deploy_remote} first (rebase onto {remote_ref} if it has moved), "
            f"or pass --allow-undeployed-commits to deploy {remote_ref} without "
            "them.",
            detail=listing,
        )
    warning = (
        f"WARNING: deploying {remote_ref} ({expected_sha[:10]}) WITHOUT "
        f"{len(undeployed)} local commit(s) (--allow-undeployed-commits):\n"
        f"{listing}"
    )
    click.secho(warning, fg="yellow", bold=True)
    return PushResult(expected_sha=expected_sha, warning=warning)


def _echo_push_warning(push: PushResult | None) -> None:
    """Repeat step 1's warning at the end of a run (see PushResult)."""
    if push is not None and push.warning:
        click.secho(f"\n{push.warning}", fg="yellow", bold=True)


def _step_pull_all(
    instances: list[str], *, expected_sha: str | None = None
) -> None:
    """Pull latest code on the selected sites before any build/load-db steps.

    This ensures shared resources (e.g. the processing package installed
    from one site but used by others) are up-to-date before any site
    runs load-db or npm build.

    The pull is wrapped with `safe.directory='*'` so wranglers don't need
    a per-user `git config --add safe.directory ...` for the server
    checkout paths (they're owned by whoever deployed first, which trips
    git's CVE-2022-24765 mitigation otherwise).

    After the pull we run a backstop chmod over files the deploying user
    owns, to keep the shared checkout group-writable for the next
    deployer. The repo's `.githooks/post-merge` already does this for
    `git pull`, but we belt-and-suspenders it here so a deploy that hits
    a checkout missing the hook config still self-heals.

    The pull and the chmod sweep are run as **two separate SSH steps** with
    their own heartbeats, rather than one compound command. Previously they
    were fused under a single `git pull (...)` heartbeat, which made a slow
    chmod look like a slow pull — confusing, because the pull is near-instant
    and it was the *sweep* eating the wall time. Keeping them separate also
    lets the pull fail the deploy (check=True) while the sweep stays
    best-effort (check=False).

    The sweep is scoped to source + data and **prunes the npm dependency /
    build trees** (`node_modules`, `.next`) plus `.git`. Those are gitignored,
    don't need to be group-writable for the next deployer, and — at tens of
    thousands of files — were the entire reason the sweep took ~a minute. The
    cost was never `chmod` itself (it's batched via `-exec … +`); it was the
    `find` tree-walk + per-file `stat` over `node_modules`. A plain
    `chmod -R g+w` would have been just as slow for the same reason. Pruning
    those dirs cuts the file count ~99% and the sweep drops to a few seconds.
    Everything left — `data/` and its (gitignored) payloads, and all tracked
    source — is what actually needs to stay group-writable.
    """
    click.secho("\n[2/5] Pulling latest code on psygene", bold=True)
    for inst in instances:
        path = INSTANCE_PATHS[inst]
        # Step one: the pull itself. check=True (the default) so a failed pull
        # fails the deploy — we must not build/load-db on stale code.
        q_path = shlex.quote(path)
        _run_ssh(
            PSYGENE,
            f"cd {q_path} && git -c safe.directory='*' pull",
            desc=f"git pull ({path})",
        )
        if expected_sha:
            _verify_site_has_commit(path, expected_sha)
        # Step two: best-effort group-write backstop, scoped to source + data
        # and pruning the npm dep/build trees (the slow, unimportant part).
        # check=False so a chmod hiccup (files owned by another wrangler, etc.)
        # never fails the deploy.
        _run_ssh(
            PSYGENE,
            f"cd {q_path} && "
            f"find . \\( -name node_modules -o -name .next -o -name .git \\) "
            f"-prune -o -user \"$(id -un)\" ! -perm -g+w "
            f"\\( -type d -exec chmod g+ws {{}} + "
            f"-o -type f -exec chmod g+w {{}} + \\) 2>/dev/null; true",
            desc=f"group-write backstop ({path})",
            check=False,
        )


def _verify_site_has_commit(path: str, expected_sha: str) -> None:
    """Fail unless the site checkout contains *expected_sha* after its pull.

    "Contains" (ancestor-or-equal) rather than "equals": a wrangler pushing to
    the same branch between step 1 and this pull legitimately moves the server
    past the expected commit. Exit 1 (not an ancestor) and 128 (unknown commit)
    both mean the server is missing what step 1 said it would get.
    """
    result = _run_ssh(
        PSYGENE,
        f"cd {shlex.quote(path)} && git -c safe.directory='*' merge-base --is-ancestor "
        f"{shlex.quote(expected_sha)} HEAD",
        desc=f"verify {expected_sha[:10]} is deployed ({path})",
        check=False,
    )
    if result.returncode != 0:
        raise DeployError(
            f"{path} does not contain {expected_sha[:10]} after git pull — the "
            f"servers pull {GIT_BRANCH} of {DEPLOY_REPO}, and that commit isn't "
            f"there. Make sure it is pushed to {DEPLOY_REPO} {GIT_BRANCH} "
            "(not another branch or remote), then re-run.",
            detail=(result.stderr or result.stdout or "").strip(),
        )


PREPROCESS_MAX_WORKERS = 8


# Patterns that mean "preprocess.py died because a Python package isn't
# installed in the sspsygene conda env", in priority order. The capture group
# is the missing package name. pandas' "Missing optional dependency" is the
# common one (it's what xlrd/openpyxl/etc. surface as); the bare ImportError /
# ModuleNotFoundError forms cover everything else. #204.
_MISSING_DEP_PATTERNS = (
    re.compile(r"Missing optional dependency ['\"]([\w.\-]+)['\"]"),
    re.compile(r"ModuleNotFoundError: No module named ['\"]([\w.\-]+)['\"]"),
    re.compile(r"ImportError: No module named ['\"]?([\w.\-]+)['\"]?"),
)


def _detect_missing_dependency(output: str) -> str | None:
    """Return the missing package name if `output` looks like a preprocess.py
    failure caused by an uninstalled dependency, else None. Used to turn a raw
    pandas/import traceback into an actionable "install X into the env" hint."""
    for pattern in _MISSING_DEP_PATTERNS:
        match = pattern.search(output)
        if match:
            return match.group(1)
    return None


# Patterns that mean "preprocess.py died because its input data file isn't
# there". The capture group is the path it tried to open. This is the single
# most common preprocess failure for a wrangler: raw downloads and cleaned
# <table>.tsv outputs are gitignored, so `git pull` never brings them and the
# tree looks complete while the data isn't. pandas/openpyxl both surface the
# plain FileNotFoundError form.
_MISSING_INPUT_PATTERNS = (
    re.compile(
        r"FileNotFoundError: \[Errno 2\] No such file or directory: "
        r"['\"]([^'\"]+)['\"]"
    ),
    re.compile(
        r"OSError: \[Errno 2\] No such file or directory: ['\"]([^'\"]+)['\"]"
    ),
)


def _detect_missing_input_file(output: str) -> str | None:
    """Return the path preprocess.py failed to open, if `output` looks like a
    missing-input-file failure, else None. Turns a raw traceback into an
    actionable "the data files never left your laptop" hint."""
    for pattern in _MISSING_INPUT_PATTERNS:
        match = pattern.search(output)
        if match:
            return match.group(1)
    return None


def _step_preprocess_site(
    path: str,
    *,
    label: str,
    env_vars: dict[str, str],
    instance: str,
) -> None:
    """Run every dataset's preprocess.py in parallel under the conda env.

    Each dataset gets its own ssh + `conda run python preprocess.py`
    invocation, dispatched through a ThreadPoolExecutor (PREPROCESS_MAX_WORKERS
    concurrent jobs). Each job logs a `START` line when it begins and an
    `OK`/`FAIL` line (with a running done/total count) when it finishes; its
    captured stdout/stderr is printed on completion, prefixed with the
    dataset name. A background heartbeat lists which datasets are still in
    flight (and for how long) every HEARTBEAT_INTERVAL seconds, so a slow or
    stuck dataset is visible immediately instead of looking like a hang.
    Waits for all in-flight jobs to finish before raising, so the user sees
    every failure rather than only the first one to hit.
    """
    click.echo(f"\n  --- {label} preprocess ({path}) ---")

    q_path = shlex.quote(path)
    list_result = _run_ssh(
        PSYGENE,
        f"cd {q_path} && find data/datasets -mindepth 2 -maxdepth 2 "
        f"-name preprocess.py -printf '%h\\n' | sort",
        desc="Listing datasets with preprocess.py",
    )
    dataset_dirs = [d for d in list_result.stdout.strip().splitlines() if d]
    if not dataset_dirs:
        click.echo("  No datasets with preprocess.py — skipping.")
        return

    env_prefix = _format_env_prefix(env_vars)
    workers = min(PREPROCESS_MAX_WORKERS, len(dataset_dirs))
    click.echo(
        f"  Running preprocess.py for {len(dataset_dirs)} dataset(s) "
        f"with {workers} parallel workers..."
    )

    total = len(dataset_dirs)
    # in_flight maps a currently-running dataset name -> its start time, so the
    # heartbeat can report which jobs are live and for how long. `completed`
    # is the running done count. Both are touched from worker threads, the
    # heartbeat thread, and the main loop, so guard them with `lock`.
    in_flight: dict[str, float] = {}
    completed = 0
    lock = threading.Lock()

    def run_one(dataset_dir: str) -> tuple[str, int, str]:
        name = dataset_dir.removeprefix("data/datasets/")
        with lock:
            in_flight[name] = time.monotonic()
        click.echo(f"  START [preprocess] {name}")
        inner = f"cd {shlex.quote(dataset_dir)} && python preprocess.py"
        cmd = (
            f"cd {q_path} && {CONDA_INIT} && "
            f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} "
            f"bash -c {shlex.quote(inner)}"
        )
        try:
            proc = subprocess.run(
                [*_ssh_command(PSYGENE), cmd],
                capture_output=True,
                text=True,
                timeout=PREPROCESS_TIMEOUT,
            )
        except subprocess.TimeoutExpired:
            return dataset_dir, -1, f"Timed out after {PREPROCESS_TIMEOUT}s"
        finally:
            with lock:
                in_flight.pop(name, None)
        output = (proc.stdout or "") + (proc.stderr or "")
        return dataset_dir, proc.returncode, output

    stop_beat = threading.Event()

    def heartbeat() -> None:
        while not stop_beat.wait(HEARTBEAT_INTERVAL):
            with lock:
                snapshot = sorted(
                    (time.monotonic() - started, n)
                    for n, started in in_flight.items()
                )
                done = completed
            if snapshot:
                running = ", ".join(f"{n} ({int(e)}s)" for e, n in snapshot)
                click.echo(
                    f"     ... preprocess {done}/{total} done; "
                    f"{len(snapshot)} in flight: {running}"
                )

    beat = threading.Thread(target=heartbeat, daemon=True)
    beat.start()

    failures: list[str] = []
    # dataset name -> missing package, for the actionable summary at the end.
    missing_deps: dict[str, str] = {}
    # dataset name -> input file it couldn't open, same idea.
    missing_inputs: dict[str, str] = {}
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(run_one, d) for d in dataset_dirs]
            for future in concurrent.futures.as_completed(futures):
                dataset_dir, rc, output = future.result()
                name = dataset_dir.removeprefix("data/datasets/")
                with lock:
                    completed += 1
                    done = completed
                if rc == 0:
                    click.echo(f"  OK   [preprocess] {name} ({done}/{total})")
                else:
                    click.secho(
                        f"  FAIL [preprocess] {name} (exit {rc}) ({done}/{total})",
                        fg="red",
                    )
                    missing = _detect_missing_dependency(output)
                    if missing:
                        # Surface an actionable hint above the raw traceback so
                        # the wrangler doesn't have to decode a pandas error
                        # to know what to install (#204).
                        missing_deps[name] = missing
                        click.secho(
                            f"    -> missing dependency '{missing}' — install "
                            f"it into the {CONDA_ENV} conda env "
                            f"(conda run -n {CONDA_ENV} pip install {missing}), "
                            f"and consider adding it to processing/pyproject.toml.",
                            fg="yellow",
                        )
                    missing_input = _detect_missing_input_file(output)
                    if missing_input:
                        # Same idea as the dependency hint above: say what to
                        # do, not just what broke. Data files are gitignored,
                        # so a wrangler whose `git pull` succeeded has no
                        # reason to suspect the files simply aren't there.
                        missing_inputs[name] = missing_input
                        click.secho(
                            f"    -> missing input file "
                            f"'{Path(missing_input).name}' — dataset data "
                            f"files are gitignored, so `git pull` never "
                            f"brings them. Push them from your laptop: "
                            f"sspsygene push-data {name} "
                            f"--instance {instance}",
                            fg="yellow",
                        )
                    for line in output.strip().splitlines():
                        click.echo(f"    | {line}")
                    failures.append(name)
    finally:
        stop_beat.set()
        beat.join(timeout=1)
        _run_ssh(
            PSYGENE,
            f"cd {q_path} && "
            'find data/datasets -user "$(id -un)" '
            r"\( -type d ! -perm -2775 -exec chmod g+rws,o+rx {} + "
            r"-o -type f ! -perm -0664 -exec chmod g+rw,o+r {} + \) 2>/dev/null; true",
            desc=f"group-write sweep on data/datasets ({path})",
            check=False,
        )

    if failures:
        # Remediation lines are carried on the DeployError's `detail` so they
        # print *with* the final "Error:" line. The per-failure hints above
        # scroll away behind dozens of traceback lines, which is exactly how a
        # wrangler ends up staring at "2 preprocess job(s) failed" with no idea
        # what to do next.
        detail: list[str] = []
        if missing_deps:
            # Group the missing-dependency failures into one install line so the
            # operator can fix them all at once before re-running the deploy.
            pkgs = " ".join(sorted(set(missing_deps.values())))
            affected = ", ".join(
                f"{name} ({pkg})" for name, pkg in sorted(missing_deps.items())
            )
            detail += [
                f"{len(missing_deps)} dataset(s) failed on a missing Python "
                f"dependency: {affected}.",
                f"Install into the {CONDA_ENV} env on psygene, then re-deploy:",
                f"    conda run -n {CONDA_ENV} pip install {pkgs}",
                "",
            ]
        if missing_inputs:
            names = " ".join(sorted(missing_inputs))
            affected = ", ".join(
                f"{name} ({Path(path_).name})"
                for name, path_ in sorted(missing_inputs.items())
            )
            detail += [
                f"{len(missing_inputs)} dataset(s) failed because their input "
                f"data files are missing on {instance}: {affected}.",
                "Raw downloads and cleaned <table>.tsv files are gitignored, "
                "so `git pull` never brings them — they have to be copied "
                "separately. From your laptop:",
                f"    sspsygene push-data {names} --instance {instance}",
                "If your laptop doesn't have them either, pull them from an "
                "instance that does first:",
                f"    sspsygene pull-data --dataset {sorted(missing_inputs)[0]}"
                f" --instance dev",
                "",
            ]
        unexplained = [
            f
            for f in failures
            if f not in missing_deps and f not in missing_inputs
        ]
        if unexplained:
            detail += [
                f"No automatic diagnosis for: {', '.join(sorted(unexplained))} "
                "— scroll up for each one's captured output (the '|'-prefixed "
                "lines above its FAIL line).",
                "",
            ]
        raise DeployError(
            f"{len(failures)}/{len(dataset_dirs)} preprocess job(s) failed on "
            f"{instance}: " + ", ".join(failures),
            detail="\n".join(detail).rstrip(),
        )


def _step_run_tests_site(
    path: str,
    *,
    label: str,
    base_url: str,
    env_vars: dict[str, str],
) -> None:
    """Run scripts/test.sh server on the deployed site (via ssh), then
    scripts/test.sh e2e locally against base_url. Splits like this because
    psygene doesn't have playwright browsers and `npx playwright install`
    needs system deps that aren't there — so e2e has to run from a
    developer laptop, where web/node_modules already has playwright +
    its browsers. Aborts on first failure (raises DeployError)."""
    click.echo(f"\n  --- {label} tests ({path}) ---")

    # 1. Server-side suites on psygene (python + web-tsc + web-unit + db).
    test_env = {
        **env_vars,
        "SSPSYGENE_TEST_HOMOLOGY_DIR": f"{path}/data/homology",
    }
    env_prefix = _format_env_prefix(test_env)
    inner = (
        "set -e; "
        # Hand scripts/test.sh the conda env's pytest — the local default of
        # processing/.venv-claude/bin/pytest doesn't exist on psygene.
        'PYTEST="$(command -v pytest)" '
        f"{env_prefix}"
        "scripts/test.sh server"
    )
    cmd = (
        f"cd {shlex.quote(path)} && {CONDA_INIT} && "
        f"conda run --no-capture-output -n {CONDA_ENV} bash -c {shlex.quote(inner)}"
    )
    _run_ssh(
        PSYGENE,
        cmd,
        desc="Running scripts/test.sh server (python + web + db)",
        timeout=TEST_TIMEOUT,
        stream=True,
    )

    # 2. e2e suite locally against base_url. Playwright drives browsers from
    # the laptop's web/node_modules; the deployed Next.js server only
    # serves HTTP requests.
    repo_root = Path(__file__).resolve().parents[3]
    test_sh = repo_root / "scripts" / "test.sh"
    if not test_sh.is_file():
        raise DeployError(f"scripts/test.sh not found at {test_sh}")
    click.echo(
        f"  -> Running scripts/test.sh e2e locally against {base_url}"
    )
    e2e_env = {**os.environ, "E2E_BASE_URL": base_url}
    try:
        proc = subprocess.run(
            [str(test_sh), "e2e"], env=e2e_env, timeout=TEST_TIMEOUT
        )
    except subprocess.TimeoutExpired as e:
        raise DeployError(
            f"e2e tests timed out after {TEST_TIMEOUT}s against {base_url}"
        ) from e
    if proc.returncode != 0:
        raise DeployError(
            f"e2e tests failed (exit {proc.returncode}) against {base_url}"
        )


def _step_deploy_site(
    path: str,
    *,
    label: str,
    load_db: bool,
    build: bool,
    env_vars: dict[str, str] | None = None,
) -> None:
    """Optionally rebuild DB, and optionally build the web app on psygene.

    `build` is off by default because (a) wranglers running data deploys
    don't need it, and (b) the resulting service restart only works
    cleanly for the user who owns the systemd unit (see restart step).
    """
    click.echo(f"\n  --- {label} ({path}) ---")

    q_path = shlex.quote(path)
    if load_db:
        env_prefix = _format_env_prefix(env_vars)
        cmd = (
            f"cd {q_path} && "
            f"{CONDA_INIT} && "
            f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} sspsygene load-db"
        )
        _run_ssh(
            PSYGENE,
            cmd,
            desc="sspsygene load-db (this may take a while)",
            timeout=LOAD_DB_TIMEOUT,
            stream=True,
        )

    if not build:
        click.echo(
            "  Skipping npm install + npm run build (default — pass --build "
            "when web/ code has changed)."
        )
        return

    q_web = shlex.quote(f"{path}/web")
    try:
        # Sync npm deps from package-lock.json before building so a package.json
        # bump in the just-pulled commit doesn't get built against a stale
        # node_modules.
        _run_ssh(
            PSYGENE,
            f"cd {q_web} && npm install",
            desc="npm install",
            timeout=BUILD_TIMEOUT,
            stream=True,
        )

        # Stream the build (like npm install above) so its per-route compilation
        # progress is visible live rather than buffered until the build finishes
        # — a captured build is a multi-minute silent black box.
        _run_ssh(
            PSYGENE,
            f"cd {q_web} && npm run build",
            desc="npm run build (this may take a few minutes)",
            timeout=BUILD_TIMEOUT,
            stream=True,
        )
    finally:
        _run_ssh(
            PSYGENE,
            f"cd {q_web} && "
            'find node_modules .next -user "$(id -un)" ! -perm -g+w '
            r"\( -type d -exec chmod g+ws {} + "
            r"-o -type f -exec chmod g+w {} + \) 2>/dev/null; true",
            desc=f"group-write sweep on web/node_modules and web/.next ({path})",
            check=False,
        )


def _step_meta_analysis_site(
    path: str,
    *,
    label: str,
    no_r_cache: bool = False,
    env_vars: dict[str, str] | None = None,
    force: bool = False,
) -> None:
    """Run `sspsygene meta-analysis` on one psygene site.

    The command itself skips the computation (re-stamping the existing meta DB
    through the same group-writable atomic swap) when the inputs are unchanged;
    `force` passes --force to always rebuild.

    Reads that site's already-built sspsygene.db and writes its sibling
    sspsygene-meta.db via atomic swap (issue #176). No build / restart needed:
    the web process auto-detects the new meta DB file the same way it detects a
    rebuilt sspsygene.db (web/lib/db.ts re-stats both files). Multi-user-safe —
    it only creates/replaces the meta DB file under the deployer's account (no
    systemd / kill interaction), so unlike the restart step it works the same
    for any wrangler in the protein group."""
    click.echo(f"\n  --- meta-analysis: {label} ({path}) ---")
    env_prefix = _format_env_prefix(env_vars)
    flags = (" --no-r-cache" if no_r_cache else "") + (
        " --force" if force else ""
    )
    cmd = (
        f"cd {shlex.quote(path)} && "
        f"{CONDA_INIT} && "
        f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} "
        f"sspsygene meta-analysis{flags}"
    )
    _run_ssh(
        PSYGENE,
        cmd,
        desc="sspsygene meta-analysis (this may take a while)",
        timeout=LOAD_DB_TIMEOUT,
        stream=True,
    )


def run_deploy_meta_analysis(
    *,
    no_push: bool = False,
    instances: str | None = None,
    no_r_cache: bool = False,
    allow_undeployed_commits: bool = False,
    force: bool = False,
) -> None:
    """Refresh sspsygene-meta.db on the selected psygene sites (issue #176).

    The meta chain is independent of the dataset/deploy chain: it pushes +
    pulls code (so the server runs the current meta-analysis logic), then runs
    `sspsygene meta-analysis` on each selected site against that site's existing
    sspsygene.db. It does NOT rebuild datasets, build the web app, or restart
    services. The maintainer invokes this on their own cadence, e.g. after a
    batch of dataset additions has settled."""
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


def _step_overview_matrix_site(
    path: str,
    *,
    label: str,
    min_sig_groups: int = 2,
    env_vars: dict[str, str] | None = None,
    all_destinations: bool = False,
) -> None:
    """Run `sspsygene overview-matrix` on one psygene site.

    Reads that site's already-built sspsygene.db and writes its sibling
    sspsygene-overview.db via atomic swap (#222). No build / restart needed: the
    web process auto-detects the new overview DB file the same way it detects a
    rebuilt sspsygene.db (web/lib/db.ts re-stats it). Multi-user-safe — it only
    creates/replaces the overview DB file under the deployer's account (no
    systemd / kill interaction), so unlike the restart step it works the same
    for any wrangler in the protein group. Mirrors _step_meta_analysis_site."""
    scope = " (all destinations)" if all_destinations else ""
    click.echo(f"\n  --- overview-matrix{scope}: {label} ({path}) ---")
    env_prefix = _format_env_prefix(env_vars)
    cmd = (
        f"cd {shlex.quote(path)} && "
        f"{CONDA_INIT} && "
        f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} "
        f"sspsygene overview-matrix --min-sig-groups {min_sig_groups}"
        + (" --all-destinations" if all_destinations else "")
    )
    _run_ssh(
        PSYGENE,
        cmd,
        desc="sspsygene overview-matrix",
        timeout=LOAD_DB_TIMEOUT,
        stream=True,
    )


def run_deploy_overview(
    *,
    no_push: bool = False,
    instances: str | None = None,
    min_sig_groups: int = 2,
    allow_undeployed_commits: bool = False,
) -> None:
    """Refresh sspsygene-overview.db on the selected psygene sites (#222).

    The overview chain is independent of the dataset/deploy chain, exactly like
    the meta-analysis chain (#176): it pushes + pulls code (so the server runs
    the current materializer), then runs `sspsygene overview-matrix` on each
    selected site against that site's existing sspsygene.db. It does NOT rebuild
    datasets, build the web app, or restart services. Invoke on your own cadence
    when the matrix needs refreshing (e.g. after adding a perturbation dataset
    or retuning the expansion threshold)."""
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


def _step_overview_matrix_sites(
    selected: list[str], *, min_sig_groups: int = 2
) -> None:
    """Run `sspsygene overview-matrix` on each selected site — the body shared
    by `deploy-overview` and `deploy --include-overview-matrix`."""
    for inst in selected:
        site_path = INSTANCE_PATHS[inst]
        env_vars = _site_env(site_path)
        _step_overview_matrix_site(
            site_path,
            label=INSTANCE_LABELS[inst],
            min_sig_groups=min_sig_groups,
            env_vars=env_vars,
        )
        # dev also gets its all-destinations preview (#241), which its web app
        # serves; the prod-only file above is what promotion copies onward.
        if inst == "dev":
            _step_overview_matrix_site(
                site_path,
                label=INSTANCE_LABELS[inst],
                min_sig_groups=min_sig_groups,
                env_vars=env_vars,
                all_destinations=True,
            )


def _step_restart_psygene(instances: list[str]) -> None:
    """Restart Next.js processes on psygene for the given instances.

    Kills the `npm start --port NNNN` parents matching each instance's port;
    systemd respawns the unit (which terminates the next-server child along
    with it). Then waits for each instance's public URL to respond before
    returning, so subsequent steps (e.g. e2e tests) don't race the restart.
    """
    ports = [INSTANCE_PORTS[i] for i in instances]
    labels = ", ".join(INSTANCE_LABELS[i] for i in instances)
    click.secho(f"\n[4/5] Restarting web servers on psygene ({labels})", bold=True)

    port_alts = "|".join(str(p) for p in ports)
    grep_cmd = (
        'ps -fu "$USER" | '
        f"grep -E 'npm start --port ({port_alts})' | "
        "grep -v grep"
    )
    result = _run_ssh(
        PSYGENE,
        grep_cmd,
        desc=f"Finding npm processes for ports {', '.join(str(p) for p in ports)}",
        check=False,
    )

    if not result.stdout.strip():
        click.secho(
            f"  No running npm processes found for {labels} — nothing to restart.",
            fg="yellow",
        )
    else:
        lines = result.stdout.strip().splitlines()
        pids: list[str] = []
        for line in lines:
            parts = line.split()
            if len(parts) >= 2 and parts[1].isdigit():
                pids.append(parts[1])

        if not pids:
            click.secho("  Could not parse PIDs from process list.", fg="yellow")
            return

        click.echo(f"  Found {len(pids)} process(es):")
        for line in lines:
            click.echo(f"    {line}")

        _run_ssh(
            PSYGENE,
            f"kill {' '.join(pids)}",
            desc=f"Killing {len(pids)} process(es)",
        )
        click.echo("  Processes killed — systemd should restart them automatically.")

    # Wait for each instance to come back. systemd respawn is usually quick
    # (<5s) but the first request after restart can take a few seconds while
    # Next.js warms up.
    #
    # Probe localhost on psygene rather than the public URL, mirroring
    # `_wait_for_local_service`: the public hostnames sit behind Apache basic
    # auth (int today, dev soon), and Apache answers 401 for *every* path
    # without ever proxying to Next.js. An unauthenticated public probe
    # therefore fails on a healthy instance — and treating its 401 as success
    # would be worse, passing even when the service is dead. localhost hits the
    # process we just respawned, needs no credentials, and so behaves the same
    # for every wrangler.
    #
    # The retry loop runs remotely so waiting costs one SSH round-trip per
    # instance instead of one per poll.
    for inst in instances:
        port = INSTANCE_PORTS[inst]
        url = f"http://localhost:{port}/api/full-datasets"
        click.echo(f"  Waiting for {INSTANCE_LABELS[inst]} ({url} on {PSYGENE})...")
        probe = _run_ssh(
            PSYGENE,
            f'end=$(( $(date +%s) + 60 )); '
            f'while [ "$(date +%s)" -lt "$end" ]; do '
            f"curl -fsS --max-time 5 {url} >/dev/null 2>&1 && exit 0; "
            f"sleep 2; done; exit 1",
            desc=f"Polling {url} until it answers",
            check=False,
        )
        if probe.returncode != 0:
            raise DeployError(
                f"Timed out after 60s waiting for {INSTANCE_LABELS[inst]} to "
                f"respond at {url} on {PSYGENE}"
            )
        click.echo(f"    -> {INSTANCE_LABELS[inst]} is up.")


# ── Standalone restart (run directly on psygene) ─────────────────────────────


def _find_npm_pids_local(ports: list[int]) -> list[tuple[str, str]]:
    """Return (pid, full ps line) for `npm start --port P` processes owned by
    the current user, for any P in *ports*.

    Mirrors the grep the SSH-based restart step uses, but runs `ps` locally
    (no SSH) and filters in Python so a `grep`-finds-nothing exit code isn't
    mistaken for an error. `ps -fu` scopes to the current user, so a process
    owned by another user (e.g. the systemd unit's User=jbirgmei) won't show
    up — which is exactly why a non-owner's kill no-ops.
    """
    user = getpass.getuser()
    result = subprocess.run(["ps", "-fu", user], capture_output=True, text=True)
    pattern = re.compile(
        r"npm start --port (?:" + "|".join(str(p) for p in ports) + r")\b"
    )
    matches: list[tuple[str, str]] = []
    for line in result.stdout.splitlines():
        if not pattern.search(line):
            continue
        # `ps -f` columns: UID PID PPID C STIME TTY TIME CMD — PID is field 2.
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            matches.append((parts[1], line.strip()))
    return matches


def _wait_for_local_service(port: int, label: str, timeout: int = 60) -> None:
    """Poll localhost:PORT until the instance answers (or *timeout* elapses).

    Probes the local Next.js server directly rather than the public URL, so
    the check reflects the actual respawned process on this box, independent
    of Apache's reverse proxy / off-campus DNS.
    """
    url = f"http://localhost:{port}/api/full-datasets"
    click.echo(f"  Waiting for {label} ({url}) to respond...")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        probe = subprocess.run(
            ["curl", "-fsS", "--max-time", "5", url],
            capture_output=True,
            text=True,
        )
        if probe.returncode == 0:
            click.echo(f"    -> {label} is up.")
            return
        time.sleep(2)
    raise DeployError(
        f"Timed out after {timeout}s waiting for {label} to respond at {url}"
    )


def run_restart(instances: list[str]) -> None:
    """Restart Next.js web servers locally on psygene by killing their
    `npm start --port NNNN` parent; systemd respawns the unit (which also
    terminates the next-server child).

    Unlike _step_restart_psygene (which drives the kill over SSH from a
    developer laptop as part of a deploy), this is meant to be run *directly
    on psygene*: it greps the local process table, kills the matching PIDs,
    and waits for each service to answer on localhost:PORT again.

    Multi-user caveat: `kill` only signals processes you own, and the systemd
    units run as User=jbirgmei, so this only actually bounces a service when
    run by jbirgmei. For another user it finds no matching processes (they're
    owned by jbirgmei) and no-ops with a warning — ask Johannes, or
    `sudo systemctl restart sspsygene{,-dev,-int}` if you have sudo.
    """
    labels = ", ".join(INSTANCE_LABELS[i] for i in instances)
    ports = [INSTANCE_PORTS[i] for i in instances]
    click.secho(f"Restarting web servers on psygene ({labels})", bold=True)

    matches = _find_npm_pids_local(ports)
    if not matches:
        click.secho(
            f"  No npm processes found for {labels} owned by "
            f"{getpass.getuser()} — nothing to kill.\n"
            "  (The systemd units run as jbirgmei, so `kill` only finds them "
            "when you run this AS jbirgmei. As another user this is expected; "
            "ask Johannes or use `sudo systemctl restart sspsygene{,-dev,-int}`.)",
            fg="yellow",
        )
    else:
        click.echo(f"  Found {len(matches)} process(es):")
        for _, line in matches:
            click.echo(f"    {line}")
        pids = [pid for pid, _ in matches if pid.isdigit()]
        if not pids:
            click.secho("  Could not parse PIDs from process list.", fg="yellow")
        else:
            _run_local(["kill", *pids], desc=f"Killing {len(pids)} process(es)")
            click.echo("  Processes killed — systemd should restart them automatically.")

    for inst in instances:
        _wait_for_local_service(INSTANCE_PORTS[inst], INSTANCE_LABELS[inst])

    click.secho("\nRestart complete!", fg="green", bold=True)


# ── Promote dev → prod (copy built DBs, no rebuild) ──────────────────────────
#
# dev and prod live on the same /hive filesystem (both reachable from psygene
# and hgwdev), so "promote" is a local `cp` of dev's already-built SQLite
# file(s) into prod's db dir followed by an atomic `mv` swap — never a
# cross-host rsync or a rebuild on prod. The web process re-opens its read-only
# handle when the file inode changes (web/lib/db.ts re-stats sspsygene.db and
# sspsygene-meta.db), exactly as it does after `load-db` / `meta-analysis`, so
# no service restart is needed — which makes this multi-user-safe (no
# systemd/kill interaction, unlike `deploy --restart`).
#
# Direction is asymmetric on purpose (issue #178): only dev → prod, and now
# also dev → int (#225). There is no copy-from-prod and no copy-from-int — dev
# is the only source, because dev is the only site that builds. int used to be
# neither a source nor a target; it is now a *target* of dev (still never a
# source), because its dataset set is a declared subset of dev's rather than an
# independently-built tree.
#
# Since #225 a promotion is no longer a straight file copy of the main DB. dev
# builds the superset; `subset-db` derives the destination's DB from it on dev,
# the destination guard checks the result before anything is copied and again
# after the swap, and the `-meta` / `-overview` DBs are copied verbatim because
# they are computed from prod-labelled inputs only and are therefore
# destination-independent by construction.

DB_FILENAME = "sspsygene.db"
META_DB_FILENAME = "sspsygene-meta.db"
# The overview DB was never promoted before #225, so prod's went stale after
# every promote with no warning.
OVERVIEW_DB_FILENAME = "sspsygene-overview.db"


def _subset_db_filename(destination: str) -> str:
    """Where `subset-db` stages a destination's DB, inside *dev's* db dir."""
    return f"sspsygene-{destination}.db"


def _subset_exports_dirname(destination: str) -> str:
    """Where `subset-db` stages a destination's exports dir, inside *dev's* db dir."""
    return f"sspsygene-{destination}-exports"


def _db_file(site_path: str, filename: str) -> str:
    return f"{site_path}/data/db/{filename}"


def _on_hive_host() -> bool:
    """True when dev and prod's /hive trees are visible as local directories.

    This is what distinguishes a developer laptop (paths absent → must SSH)
    from psygene/hgwdev (paths present → run the copy locally)."""
    return Path(DEV_PATH).is_dir() and Path(PROD_PATH).is_dir()


def _resolve_promote_local(local: bool | None) -> bool:
    """Decide whether to run the promote copy locally or over SSH.

    `local=None` auto-detects via `_on_hive_host()`; an explicit `local=True`
    off a /hive host is a hard error (the local `cp` would have nothing to copy).
    """
    if local is None:
        local = _on_hive_host()
    if local and not _on_hive_host():
        raise DeployError(
            "--local was requested but this host can't see the /hive trees "
            f"({DEV_PATH} is not a local directory). Run promote-dev-to-prod "
            "directly on hgwdev or psygene, or drop --local to SSH in from a "
            "laptop."
        )
    return local


def _run_promote(
    local: bool,
    shell_cmd: str,
    *,
    desc: str,
    timeout: int = SSH_TIMEOUT,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Run a promote shell command on psygene/hgwdev — locally or over SSH.

    The promote path is the one place that still needs the laptop-vs-server
    duality the old `_Transport` gave `deploy` (issue #178: "run on a laptop
    or on hgwdev/psygene"). `deploy` itself is SSH-only again, so rather than
    resurrect the whole transport abstraction we keep one tiny dispatcher: SSH
    delegates to `_run_ssh`; local runs `bash -c` and captures output with the
    same `check` semantics, so a smoke check like `test -f` can tolerate a
    non-zero exit.
    """
    if not local:
        return _run_ssh(PSYGENE, shell_cmd, desc=desc, timeout=timeout, check=check)
    click.echo(f"  -> [psygene-local] {desc}")
    try:
        result = subprocess.run(
            ["bash", "-c", shell_cmd], capture_output=True, text=True, timeout=timeout
        )
    except subprocess.TimeoutExpired as e:
        raise DeployError(
            f"Timed out after {timeout}s on psygene-local: {desc}"
        ) from e
    if check and result.returncode != 0:
        output = (result.stderr or result.stdout or "").strip()
        raise DeployError(f"Failed on psygene-local: {desc}", detail=output)
    return result


def _sqlite_scalar(
    local: bool,
    db_path: str,
    query: str,
    *,
    params: tuple[object, ...] | list[object] = (),
    desc: str,
    check: bool = True,
) -> int | None:
    """Run a scalar SELECT against *db_path* read-only and return the int.

    Uses the stdlib `sqlite3` via `python3 -c` rather than the `sqlite3` CLI
    (not guaranteed on a bare psygene PATH; python3 + its bundled sqlite3 are).
    Opens the file in read-only URI mode so a smoke check never perturbs a DB
    that's being served. Returns None when `check=False` and the query fails
    (e.g. file missing / table absent), so callers can treat that as "unknown".
    """
    code = (
        "import json, sqlite3, sys\n"
        "from contextlib import closing\n"
        "from pathlib import Path\n"
        "uri = Path(sys.argv[1]).resolve().as_uri() + '?mode=ro'\n"
        "with closing(sqlite3.connect(uri, uri=True)) as c:\n"
        "    r = c.execute(sys.argv[2], json.loads(sys.argv[3])).fetchone()\n"
        "    print('' if r is None or r[0] is None else r[0])\n"
    )
    cmd = (
        f"python3 -c {shlex.quote(code)} "
        f"{shlex.quote(db_path)} {shlex.quote(query)} "
        f"{shlex.quote(json.dumps(list(params)))}"
    )
    result = _run_promote(local, cmd, desc=desc, check=check)
    if result.returncode != 0:
        return None
    try:
        return int(result.stdout.strip())
    except (ValueError, AttributeError):
        return None


def _sqlite_rows(
    local: bool,
    db_path: str,
    query: str,
    *,
    params: tuple[object, ...] | list[object] = (),
    desc: str,
    check: bool = True,
) -> list[str] | None:
    """Like `_sqlite_scalar`, but for a single-column SELECT of strings.

    The exact-set source check needs table *names*, not a count, and shells out
    the same way (`python3 -c`, read-only URI) so the local-transport tests
    exercise the real command without SSH.
    """
    code = (
        "import json, sqlite3, sys\n"
        "from contextlib import closing\n"
        "from pathlib import Path\n"
        "uri = Path(sys.argv[1]).resolve().as_uri() + '?mode=ro'\n"
        "with closing(sqlite3.connect(uri, uri=True)) as c:\n"
        "    print('\\n'.join(str(r[0]) for r in c.execute(sys.argv[2], json.loads(sys.argv[3])) if r[0] is not None))\n"
    )
    cmd = (
        f"python3 -c {shlex.quote(code)} "
        f"{shlex.quote(db_path)} {shlex.quote(query)} "
        f"{shlex.quote(json.dumps(list(params)))}"
    )
    result = _run_promote(local, cmd, desc=desc, check=check)
    if result.returncode != 0:
        return None
    return [line for line in (result.stdout or "").splitlines() if line.strip()]


def _assert_source_db(
    local: bool, db_path: str, *, label: str, destination: str
) -> set[str]:
    """Refuse to promote unless dev's *db_path* exists and is complete.

    Returns the set of tables labelled for `destination`, which the caller uses
    as the expected content of the promoted DB.

    Before #225 this was `count >= --min-data-tables`, which is fail-open: it
    passes for any build that isn't empty, including one that silently dropped
    half its datasets. The check is now the exact set the labels call for.
    """
    exists = _run_promote(
        local,
        f"test -f {shlex.quote(db_path)}",
        desc=f"Checking {label} exists ({db_path})",
        check=False,
    )
    if exists.returncode != 0:
        raise DeployError(
            f"Source {label} not found on dev at {db_path}. Build it on dev "
            "first (`sspsygene deploy --load-db --instances dev`)."
        )

    labelled = _sqlite_rows(
        local,
        db_path,
        "SELECT DISTINCT table_name FROM dataset_destinations "
        "WHERE destination = ?",
        params=(destination,),
        desc=f"Reading {label} destination labels for {destination}",
        check=False,
    )
    if labelled is None:
        raise DeployError(
            f"Source {label} has no readable `dataset_destinations` table. A "
            f"DB built before #225 cannot have its contents attributed to a "
            f"destination, so it must not be promoted. Rebuild dev with "
            f"`sspsygene deploy --load-db --instances dev` first."
        )
    if not labelled:
        raise DeployError(
            f"No dataset in dev's {label} is labelled `deployTo: [{destination}]`. "
            f"Refusing to promote an empty dataset set — check the deployTo "
            f"lists in data/datasets/*/config.yaml."
        )

    built = _sqlite_rows(
        local,
        db_path,
        "SELECT table_name FROM data_tables",
        desc=f"Reading {label} data_tables",
    )
    missing = set(labelled) - set(built or [])
    if missing:
        raise DeployError(
            f"Source {label} is missing {len(missing)} table(s) labelled for "
            f"{destination}: {sorted(missing)}. Promoting would publish an "
            f"incomplete dataset set. Rebuild dev (a partial build usually "
            f"means `--skip-missing-datasets` hid a missing input file)."
        )
    click.echo(
        f"  -> {label}: {len(built or [])} data_tables row(s), "
        f"{len(labelled)} labelled for {destination} — OK"
    )
    return set(labelled)


def _site_sspsygene_cmd(site_path: str, argv: list[str]) -> str:
    """Shell command running `sspsygene <argv>` inside *site_path*'s checkout.

    The single place that builds a conda invocation for the promote path. The
    promote path otherwise uses plain `python3` (the `sspsygene` entry point
    isn't on a bare psygene PATH), but subset-db and verify-destination are
    real subcommands, so they need the env — the same shape `_step_deploy_site`
    uses. Factored out so the promote tests can drive the real cp/mv transport
    against temp dirs while substituting a locally-runnable invocation.
    """
    env_prefix = _format_env_prefix(dict(sorted(_site_env(site_path).items())))
    args = " ".join(shlex.quote(a) for a in argv)
    return (
        f"cd {shlex.quote(site_path)} && {CONDA_INIT} && "
        f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} "
        f"sspsygene {args}"
    )


def _read_build_uuid(
    local: bool, db_path: str, table: str, key: str, *, desc: str
) -> str | None:
    """Read one `key` from a build-info-shaped table; None if absent/unreadable."""
    safe_table = sanitize_identifier(table)
    rows = _sqlite_rows(
        local,
        db_path,
        f'SELECT value FROM "{safe_table}" WHERE key = ?',
        params=(key,),
        desc=desc,
        check=False,
    )
    return rows[0] if rows else None


# (label, dev filename, info table, `sspsygene` subcommand that rebuilds it)
_DERIVED_DBS = {
    "meta": ("meta DB", META_DB_FILENAME, "meta_analysis_info", "meta-analysis"),
    "overview": (
        "overview DB", OVERVIEW_DB_FILENAME, "overview_matrix_info",
        "overview-matrix",
    ),
}


def _stale_derived_dbs(
    local: bool, src_main: str, kinds: list[str]
) -> list[str]:
    """Which of dev's derived DBs (`kinds`) don't match dev's main-DB build.

    `load-db` stamps a fresh build UUID; `meta-analysis` and `overview-matrix`
    record the UUID they were computed from. Re-running `load-db` on dev
    without refreshing the other two leaves them stale, and the destination
    guard rejects the pair. A derived DB that is missing, or records no source
    UUID, counts as stale too — nothing proves it matches.
    """
    main_uuid = _read_build_uuid(
        local, src_main, "build_info", "build_uuid",
        desc="Reading main DB build UUID",
    )
    if main_uuid is None:
        return []  # pre-#225 main DB: nothing to compare against
    stale = []
    for kind in kinds:
        label, filename, info_table, _ = _DERIVED_DBS[kind]
        source_uuid = _read_build_uuid(
            local, _db_file(DEV_PATH, filename), info_table,
            "source_build_uuid", desc=f"Reading {label} source build UUID",
        )
        if source_uuid is None or source_uuid != main_uuid:
            stale.append(kind)
    return stale


def _refresh_derived_dbs(local: bool, src_main: str, stale: list[str]) -> None:
    """Rebuild dev's stale derived DBs in place, then confirm they now match.

    The same `sspsygene meta-analysis` / `overview-matrix` that
    `deploy-meta-analysis` / `deploy-overview` run on dev — each atomically
    swaps its own file (group-writable, see `_checkpoint_and_swap`), so this
    adds no new write path and is as multi-user-safe as those commands. It runs
    dev's checked-out code, the code dev is serving.
    """
    for kind in stale:
        label, _, _, subcommand = _DERIVED_DBS[kind]
        result = _run_promote(
            local,
            _site_sspsygene_cmd(DEV_PATH, [subcommand]),
            desc=f"sspsygene {subcommand} on dev (this may take a while)",
            timeout=LOAD_DB_TIMEOUT,
            check=False,
        )
        if result.returncode != 0:
            raise DeployError(
                f"Rebuilding dev's {label} (`sspsygene {subcommand}`) failed; "
                f"nothing was changed on the target.",
                detail=(result.stderr or result.stdout or "").strip(),
            )
        click.echo(f"  -> rebuilt dev's {label}")
    still = _stale_derived_dbs(local, src_main, stale)
    if still:
        labels = " and ".join(_DERIVED_DBS[k][0] for k in still)
        raise DeployError(
            f"dev's {labels} still don't match the main DB build after being "
            f"rebuilt — was dev's main DB rebuilt meanwhile? Nothing was "
            f"changed on the target; re-run the promotion."
        )


def _remote_verify_destination(
    local: bool,
    site_path: str,
    db_path: str,
    destination: str,
    *,
    when: str,
    aftermath: str,
    exports_dir: str | None = None,
) -> None:
    """Run `sspsygene verify-destination` against *db_path*, from *site_path*.

    `aftermath` says what state the target was left in; only the caller knows
    whether a swap has already happened.
    """
    argv = [
        "verify-destination",
        db_path,
        "--destination",
        destination,
        "--config-root",
        f"{site_path}/data/datasets",
    ]
    if exports_dir is not None:
        argv.extend(["--exports-dir", exports_dir])
    cmd = _site_sspsygene_cmd(site_path, argv)
    result = _run_promote(
        local, cmd, desc=f"Verifying {destination} DB ({when})",
        timeout=LOAD_DB_TIMEOUT, check=False,
    )
    if result.returncode != 0:
        raise DeployError(
            f"Destination check FAILED {when}:\n\n"
            f"{result.stdout}\n{result.stderr}\n\n"
            f"{aftermath}"
        )


def _verify_promoted(
    local: bool,
    dst_main: str,
    destination: str,
    expected: set[str],
    target_path: str,
    *,
    exports_dir: str | None = None,
) -> None:
    """Step 5 of a promotion: the live target DB, re-checked after the swap."""
    promoted = _sqlite_rows(
        local, dst_main, "SELECT table_name FROM data_tables",
        desc=f"Re-reading {destination} main DB (data_tables)",
    )
    if set(promoted or []) != expected:
        raise DeployError(
            f"Post-swap check failed: {destination}'s main DB has "
            f"{len(promoted or [])} data table(s) but {len(expected)} are "
            f"labelled for {destination}. Unexpected: "
            f"{sorted(set(promoted or []) - expected)}; missing: "
            f"{sorted(expected - set(promoted or []))}."
        )
    _remote_verify_destination(
        local, DEV_PATH, dst_main, destination, when="after the swap",
        aftermath="",
        exports_dir=exports_dir,
    )


def _rollback_swap(
    local: bool,
    pairs: list[tuple[str, str, str]],
    destination: str,
    *,
    exports_dir: str | None = None,
) -> str:
    """Undo step 4's swap from the `.prev` backups; return what happened.

    Never raises: this runs while another error is already propagating, and the
    operator needs to hear about both.
    """
    click.secho(
        f"  !! post-swap check failed — rolling {destination} back", fg="red"
    )
    restore_parts = [
        f"if [ -e {shlex.quote(dst + '.prev')} ]; then "
        f"mv -f {shlex.quote(dst + '.prev')} {shlex.quote(dst)}; "
        f"else rm -f {shlex.quote(dst)}; fi"
        for _, dst, _ in pairs
    ]
    if exports_dir is not None:
        q_exp = shlex.quote(exports_dir)
        q_prev = shlex.quote(exports_dir + ".prev")
        restore_parts.append(
            f"if [ -e {q_prev} ]; then "
            f"rm -rf {q_exp} && mv -f {q_prev} {q_exp}; "
            f"else rm -rf {q_exp}; fi"
        )
    restore_lines = "\n".join(restore_parts)
    try:
        _run_promote(
            local, "set -e\n" + restore_lines,
            desc=f"roll back {destination} to its previous DB(s)",
            timeout=LOAD_DB_TIMEOUT,
        )
    except DeployError as rollback_error:
        dir_ = pairs[0][1].rsplit("/", 1)[0]
        return (
            f"ROLLBACK FAILED ({rollback_error.message}). {destination} may be "
            f"serving the promoted DB(s). Restore by hand in {dir_}: "
            f"`mv -f X.prev X` for each of "
            f"{', '.join(dst.rsplit('/', 1)[1] for _, dst, _ in pairs)}."
        )
    return (
        f"{destination} was rolled back to the DB(s) it served before this "
        f"promotion."
    )


def run_promote_dev_to(
    destination: str,
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
) -> None:
    """Derive `destination`'s DB from dev's superset build and swap it in.

    dev is the only site that builds (issue #178, extended by #225). A
    promotion:

      1. checks dev's build is complete for this destination — the exact set of
         tables its `deployTo` labels call for, not merely "non-empty" — and
         rebuilds dev's meta / overview DBs if they are stale or missing;
      2. runs `subset-db` on dev to derive the destination's main DB, which
         verifies its own output before writing it;
      3. copies that file plus dev's `-meta` and `-overview` DBs into the
         target's db dir as `.new` siblings;
      4. verifies the staged `.new` main DB, keeps the live files as `.prev`,
         then renames all three back-to-back;
      5. verifies again on the target, after the swap, and restores the
         `.prev` files if that fails.

    The meta and overview DBs are copied *verbatim* rather than subsetted: they
    are computed from prod-labelled inputs only (#225), so the same bytes are
    correct on every instance, and rebuilding them per site would miss the
    entire R cache (it keys on the p-value bytes).

    No restart: the web app re-opens on inode change, which is what makes this
    multi-user-safe — no systemd/kill interaction, unlike `deploy --restart`.
    """
    if destination not in ("int", "prod"):
        raise DeployError(
            f"promote target must be 'int' or 'prod', got {destination!r}. "
            f"dev is the source, never a target."
        )
    target_path = INSTANCE_PATHS[destination]
    local = _resolve_promote_local(local)
    where = "locally" if local else "over SSH (proxy-jump hgwdev)"
    click.secho(
        f"Promote dev → {destination} (subset + copy built DB files, "
        f"running {where})",
        bold=True,
    )

    src_main = _db_file(DEV_PATH, DB_FILENAME)
    subset_main = _db_file(DEV_PATH, _subset_db_filename(destination))
    dst_main = _db_file(target_path, DB_FILENAME)
    src_exports = _db_file(DEV_PATH, "exports")
    subset_exports = _db_file(DEV_PATH, _subset_exports_dirname(destination))
    dst_exports = _db_file(target_path, "exports")
    src_meta = _db_file(DEV_PATH, META_DB_FILENAME)
    dst_meta = _db_file(target_path, META_DB_FILENAME)
    src_overview = _db_file(DEV_PATH, OVERVIEW_DB_FILENAME)
    dst_overview = _db_file(target_path, OVERVIEW_DB_FILENAME)

    # ── 1. Sanity-check the source build on dev ──────────────────────────────
    click.secho("\n[1/5] Checking dev source build", bold=True)
    expected = _assert_source_db(
        local, src_main, label="main DB", destination=destination
    )

    # The meta and overview DBs must come from the same main-DB build as the
    # one being promoted, or the guard rejects the pair. When dev's are stale
    # (`load-db` re-run without refreshing them) or missing, rebuild them here
    # rather than fail; when they're current this costs two tiny reads.
    copy_meta = include_meta_analysis
    copy_overview = True
    kinds = (["meta"] if copy_meta else []) + ["overview"]
    stale = _stale_derived_dbs(local, src_main, kinds)
    if not stale:
        click.echo("  -> meta / overview DBs match the main DB build — OK")
    elif dry_run:
        for kind in stale:
            label, _, _, subcommand = _DERIVED_DBS[kind]
            click.echo(
                f"  [dry-run] dev's {label} is stale or missing; would run "
                f"`sspsygene {subcommand}` on dev"
            )
    else:
        click.secho(
            f"  dev's {' and '.join(_DERIVED_DBS[k][0] for k in stale)} "
            f"{'is' if len(stale) == 1 else 'are'} stale or missing relative to "
            f"its main DB — rebuilding on dev first.",
            fg="yellow",
        )
        _refresh_derived_dbs(local, src_main, stale)

    if dry_run:
        click.echo(
            f"  [dry-run] would subset {src_main} -> {subset_main} "
            f"({len(expected)} tables), then copy:"
        )
        click.echo(f"  [dry-run]   {subset_main} -> {dst_main}")
        click.echo(f"  [dry-run]   {subset_exports} -> {dst_exports}")
        if copy_meta:
            click.echo(f"  [dry-run]   {src_meta} -> {dst_meta}")
        if copy_overview:
            click.echo(f"  [dry-run]   {src_overview} -> {dst_overview}")
        click.secho("\n[dry-run] No files were modified.", fg="yellow", bold=True)
        return

    # ── 2. Derive the destination's DB, on dev ───────────────────────────────
    click.secho(f"\n[2/5] Building the {destination} subset on dev", bold=True)
    subset_cmd = _site_sspsygene_cmd(
        DEV_PATH,
        [
            "subset-db",
            "--destination", destination,
            "--from", src_main,
            "--to", subset_main,
            "--source-exports-dir", src_exports,
            "--exports-dir", subset_exports,
            "--config-root", f"{DEV_PATH}/data/datasets",
        ],
    )
    result = _run_promote(
        local, subset_cmd,
        desc=f"sspsygene subset-db --destination {destination}",
        timeout=LOAD_DB_TIMEOUT, check=False,
    )
    if result.returncode != 0:
        raise DeployError(
            f"subset-db failed; {destination} was left untouched:\n\n"
            f"{result.stdout}\n{result.stderr}"
        )
    click.echo(f"  -> wrote {subset_main} and {subset_exports}")

    # ── 3. Copy DBs and hardlink exports into target as `.new` siblings ──────
    click.secho(f"\n[3/5] Copying into {destination}", bold=True)
    pairs = [(subset_main, dst_main, "main DB")]
    if copy_meta:
        pairs.append((src_meta, dst_meta, "meta DB"))
    if copy_overview:
        pairs.append((src_overview, dst_overview, "overview DB"))

    copy_lines = "\n".join(
        f"cp -f {shlex.quote(src)} {shlex.quote(dst + '.new')}\n"
        # Keep the staged file group-writable so the next wrangler to promote
        # (a different protein-group user) can overwrite it. Best-effort: only
        # works on files we own, hence `|| true`.
        f"chmod g+w {shlex.quote(dst + '.new')} 2>/dev/null || true"
        for src, dst, _ in pairs
    )
    _run_promote(
        local, "set -e\n" + copy_lines,
        desc=f"cp dev DB(s) → {destination} .new",
        timeout=LOAD_DB_TIMEOUT,
    )
    for _, dst, lbl in pairs:
        click.echo(f"  -> staged {lbl} at {dst}.new")

    stage_exports_code = (
        "import os, shutil, stat, sys\n"
        "from pathlib import Path\n"
        "src = Path(sys.argv[1])\n"
        "dst = Path(sys.argv[2])\n"
        "if dst.is_symlink() or dst.is_file():\n"
        "    dst.unlink()\n"
        "elif dst.exists():\n"
        "    shutil.rmtree(dst)\n"
        "if not src.is_dir():\n"
        "    raise SystemExit(f'missing source exports dir: {src}')\n"
        "euid = os.geteuid()\n"
        "def chmod_owned(p: Path, mode: int) -> None:\n"
        "    st = os.lstat(p)\n"
        "    if not stat.S_ISLNK(st.st_mode) and st.st_uid == euid:\n"
        "        os.chmod(p, mode)\n"
        "dst.mkdir(parents=True, exist_ok=True)\n"
        "chmod_owned(dst, 0o2775)\n"
        "for dirpath, dirnames, filenames in os.walk(src, followlinks=False):\n"
        "    rel = Path(dirpath).relative_to(src)\n"
        "    cur_dst = dst / rel\n"
        "    cur_dst.mkdir(parents=True, exist_ok=True)\n"
        "    chmod_owned(cur_dst, 0o2775)\n"
        "    for d in dirnames:\n"
        "        sp = Path(dirpath) / d\n"
        "        if sp.is_symlink():\n"
        "            raise SystemExit(f'symlink not allowed in source exports: {sp}')\n"
        "        dp = cur_dst / d\n"
        "        dp.mkdir(exist_ok=True)\n"
        "        chmod_owned(dp, 0o2775)\n"
        "    for f in filenames:\n"
        "        sp = Path(dirpath) / f\n"
        "        if sp.is_symlink():\n"
        "            raise SystemExit(f'symlink not allowed in source exports: {sp}')\n"
        "        dp = cur_dst / f\n"
        "        try:\n"
        "            os.link(sp, dp)\n"
        "        except OSError:\n"
        "            shutil.copy2(sp, dp)\n"
        "        chmod_owned(dp, 0o664)\n"
    )
    stage_exports_cmd = (
        f"python3 -c {shlex.quote(stage_exports_code)} "
        f"{shlex.quote(subset_exports)} {shlex.quote(dst_exports + '.new')}"
    )
    _run_promote(
        local, stage_exports_cmd,
        desc=f"stage exports → {destination} exports.new",
        timeout=LOAD_DB_TIMEOUT,
    )
    click.echo(f"  -> staged exports at {dst_exports}.new")

    # ── 4. Verify the staged files, then swap DBs and exports back-to-back ───
    click.secho("\n[4/5] Verifying staged DB & exports, then swapping", bold=True)
    _remote_verify_destination(
        local, DEV_PATH, dst_main + ".new", destination, when="before the swap",
        aftermath=(
            f"The promotion has been aborted before the swap; {destination} "
            f"was left untouched (the staged .new files are not served)."
        ),
        exports_dir=dst_exports + ".new",
    )
    backup_lines = "\n".join(
        # Explicit `|| exit 1`: bash ignores `set -e` inside an `||` branch.
        f"if [ -e {shlex.quote(dst)} ]; then "
        f"if ! ln -f {shlex.quote(dst)} {shlex.quote(dst + '.prev')} "
        f"2>/dev/null; then "
        f"cp -p {shlex.quote(dst)} {shlex.quote(dst + '.prev')} || exit 1; "
        f"chmod g+w {shlex.quote(dst + '.prev')} 2>/dev/null || true; fi; "
        f"else rm -f {shlex.quote(dst + '.prev')}; fi"
        for _, dst, _ in pairs
    )
    swap_lines = "\n".join(
        f"mv -f {shlex.quote(dst + '.new')} {shlex.quote(dst)}" for _, dst, _ in pairs
    )
    q_exp = shlex.quote(dst_exports)
    q_exp_new = shlex.quote(dst_exports + ".new")
    q_exp_prev = shlex.quote(dst_exports + ".prev")
    exports_swap_lines = (
        f"rm -rf {q_exp_prev}\n"
        f"if [ -e {q_exp} ]; then mv -f {q_exp} {q_exp_prev}; fi\n"
        f"if ! mv -f {q_exp_new} {q_exp}; then\n"
        f"  if [ -e {q_exp_prev} ] && [ ! -e {q_exp} ]; then mv -f {q_exp_prev} {q_exp}; fi\n"
        f"  exit 1\n"
        f"fi"
    )
    _run_promote(
        local,
        "set -e\n" + backup_lines + "\n" + swap_lines + "\n" + exports_swap_lines,
        desc=f"atomic mv swap into {destination}",
        timeout=LOAD_DB_TIMEOUT,
    )
    for _, _, lbl in pairs:
        click.echo(f"  -> swapped {lbl} into {destination}")
    click.echo(f"  -> swapped exports into {destination}")

    # ── 5. Verify the target after the swap ──────────────────────────────────
    click.secho(f"\n[5/5] Verifying {destination}", bold=True)
    try:
        _verify_promoted(
            local,
            dst_main,
            destination,
            expected,
            target_path,
            exports_dir=dst_exports,
        )
    except DeployError as e:
        rolled_back = _rollback_swap(
            local, pairs, destination, exports_dir=dst_exports
        )
        raise DeployError(
            f"{e.message}\n\n{rolled_back}", detail=e.detail
        ) from e
    _run_promote(
        local,
        f"rm -rf {q_exp_prev}",
        desc=f"remove {destination} exports.prev",
        timeout=LOAD_DB_TIMEOUT,
        check=False,
    )
    click.echo(
        f"  -> {destination} main DB matches its labels "
        f"({len(expected)} data tables)."
    )
    if copy_meta:
        groups = _sqlite_scalar(
            local, dst_meta, "SELECT count(*) FROM combined_pvalue_groups",
            desc=f"Re-reading {destination} meta DB (combined_pvalue_groups)",
            check=False,
        )
        click.echo(
            f"  -> {destination} meta DB present "
            f"({groups if groups is not None else '?'} combined_pvalue_groups)."
        )
    if copy_overview:
        cols = _sqlite_scalar(
            local, dst_overview,
            "SELECT count(*) FROM overview_matrix_expanded_columns",
            desc=f"Re-reading {destination} overview DB",
            check=False,
        )
        click.echo(
            f"  -> {destination} overview DB present "
            f"({cols if cols is not None else '?'} expanded columns)."
        )

    click.secho(
        f"\nPromotion complete! {destination} now serves dev's build, subsetted "
        f"to its declared datasets. The web process picks up the new DB inode "
        f"on its next request — no restart needed.",
        fg="green",
        bold=True,
    )


def run_promote_dev_to_prod(
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
) -> None:
    """Promote dev's build to int, then prod. See `run_promote_dev_to`.

    Every dataset on prod is also on int (`deployTo` validation enforces it), so
    publishing is one step. int goes first: if it fails, prod is left alone.
    int-only datasets stay off prod; that subsetting is per destination.
    """
    click.secho("Promoting int first, then prod.\n", bold=True)
    try:
        run_promote_dev_to(
            "int",
            include_meta_analysis=include_meta_analysis,
            local=local,
            dry_run=dry_run,
        )
    except DeployError as e:
        raise DeployError(
            f"{e.message}\n\nprod was not touched.", detail=e.detail
        ) from e
    click.echo("")
    run_promote_dev_to(
        "prod",
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
    )


def run_promote_dev_to_int(
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
) -> None:
    """Promote dev's build to int. See `run_promote_dev_to`."""
    run_promote_dev_to(
        "int",
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
    )


# ── Main entry point ────────────────────────────────────────────────────────


def _resolve_instances(instances: str | None) -> list[str]:
    """Parse the --instances string and return the requested instances in INSTANCE_ORDER.

    Accepts None (= all three) or a comma-separated subset. Unknown tokens raise
    ClickException; duplicates are deduped silently. The returned order is the
    iteration order — the instances are independent deploys, not a promotion chain.
    """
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
    tests) on the selected psygene sites.

    Step 1 (git push) and the preflight checks live in `run_deploy` — they're
    laptop-only — so this helper is just the server-side build pipeline.
    """
    # Step 2 — git pull selected sites first (the processing package may be
    # installed from one site but used by others, so all selected must be
    # current before any runs load-db or npm build).
    _step_pull_all(selected, expected_sha=expected_sha)

    # Step 3 — build/load-db per site (iterated in INSTANCE_ORDER for log clarity)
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

    # Step 3c — optional convenience: refresh the separate meta DB on the same
    # sites (issue #176). Off by default; equivalent to following this deploy
    # with `sspsygene deploy-meta-analysis` on the same instances. Runs after
    # load-db so it reads the freshly-built datasets.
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

    # Step 3d — optional convenience: rebuild the overview matrix on the same
    # sites (#222). Off by default; equivalent to following this deploy with
    # `sspsygene deploy-overview` on the same instances. Runs after load-db so
    # it reads the freshly-built datasets; it doesn't read the meta DB, so its
    # order relative to 3c doesn't matter.
    if include_overview_matrix:
        click.secho(
            "\n[3d/5] Rebuilding the overview matrix on selected sites "
            "(--include-overview-matrix)",
            bold=True,
        )
        _step_overview_matrix_sites(selected)

    # Step 4 — restart web servers BEFORE tests so e2e hits the new build.
    # Default tracks --build: a build mints a new Next.js build ID that
    # invalidates the running service's served HTML (references to the old
    # build ID's manifest files 404 because the new build overwrote them on
    # disk), so any --build run also needs a restart. Data-only deploys
    # (--load-db / --preprocess) don't, since the web process auto-detects
    # DB inode/mtime changes via web/lib/db.ts.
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

    # Step 5 — run tests against each deployed site (after build/load-db AND
    # restart so the tests see the as-deployed code + DB). Hard-aborts on
    # first failure.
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
    """Refuse to rebuild the dataset DB directly on int or prod (#178, #225).

    This used to be a warning plus `click.confirm`. It is now a hard refusal,
    because since #225 an in-place rebuild on int or prod is not merely
    non-standard — it cannot be correct. Building a site's DB inside that
    site's checkout would require the checkout to hold every dev dataset's
    gitignored payloads, which is precisely what this design exists to avoid;
    and whatever it did build would bypass `subset-db` and the destination
    guard, so nothing would ever check what ended up in the file.

    Only fires when the site is actually a data-rebuild target. A code-only
    deploy (`--build`, no `--load-db` / `--preprocess`) is untouched — that
    still has to happen per site.
    """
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
    """Run the full deployment pipeline from a laptop (SSHes into psygene).

    `build` gates `npm install` + `npm run build` (default off — wranglers
    running data deploys never need it). When `build` is true, `restart`
    defaults to true because the new build mints a fresh Next.js build ID
    that invalidates the running service's served HTML; pass `restart=False`
    explicitly to opt out. `include_meta_analysis` additionally refreshes the
    separate meta DB on each site (off by default; issue #176), and
    `include_overview_matrix` the overview DB (off by default; #222).
    """
    if restart is None:
        restart = build

    selected = _resolve_instances(instances)

    _preflight_checks()
    _confirm_prod_db_rebuild(selected, load_db=load_db, preprocess=preprocess)

    # Step 1 — git push (or, when the branch pushes elsewhere, check what the
    # servers will pull)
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
