"""Git preflight, remote-tracking push/check, and server-side git pull steps."""

from __future__ import annotations

import dataclasses
import re
import shlex
from typing import Any

import click

from processing.ops.ssh import LOCAL_TIMEOUT, PSYGENE, DeployError

GIT_BRANCH = "main"

# The GitHub repository every server checkout `git pull`s from (`owner/repo`).
# A deploy ships whatever is on this repo's GIT_BRANCH, so step 1 locates the
# local remote pointing here rather than trusting the current branch's upstream
# — the two can differ (a fork, a second remote), and a bare `git push` to the
# wrong one would leave the servers pulling stale code while the deploy still
# reported success.
DEPLOY_REPO = "sspsygene-dracc/psypheno"


def _facade() -> Any:
    import processing.deploy as deploy

    return deploy


def _preflight_checks() -> None:
    """Verify the local repo is clean and on the expected branch."""
    deploy = _facade()
    click.secho("Preflight checks", bold=True)

    # Uncommitted changes to TRACKED files? Untracked files (--untracked-files=no
    # excludes them) are harmless to a deploy — only modifications/staging/
    # deletions of tracked files should block, since those are what a deploy's
    # git pull would conflict with.
    result = deploy.subprocess.run(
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
    result = deploy.subprocess.run(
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


def _git(*args: str) -> Any:
    """Run a local git command quietly and return the result (never raises)."""
    deploy = _facade()
    return deploy.subprocess.run(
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
    deploy = _facade()
    for name in _git_out("remote").split():
        url = _git_out("remote", "get-url", name)
        if deploy._github_repo_slug(url) == deploy.DEPLOY_REPO.lower():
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
    deploy = _facade()
    deploy_remote = deploy._find_deploy_remote()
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
            deploy._run_local(
                ["git", "fetch", deploy_remote, GIT_BRANCH],
                desc=f"git fetch {deploy_remote} {GIT_BRANCH}",
            )
            return PushResult(
                expected_sha=_git_out("rev-parse", f"{deploy_remote}/{GIT_BRANCH}")
            )
        click.secho(f"\n[{step}] Pushing local changes", bold=True)
        deploy._run_local(["git", "push"], desc="git push")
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
    deploy._run_local(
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


# Inline stdlib-only Python executed on psygene after `git pull` to restore
# any dataset `in_path` file that the pull untracked and added to `.gitignore`
# (git deletes working-tree copies on pull when a commit transitions a file
# from tracked -> deleted+gitignored). Only files still referenced by a live
# `data/datasets/<name>/config.yaml` `in_path:` and missing on disk are
# restored, preserving 0o664 group-writable permissions.
_RESTORE_UNTRACKED_INPUTS_PY = """
import os, re, subprocess
from pathlib import Path

def git(*args, text=True):
    return subprocess.run(
        ["git", "-c", "safe.directory=*", *args],
        capture_output=True, text=text,
    )

old_r = git("rev-parse", "-q", "--verify", "ORIG_HEAD")
new_r = git("rev-parse", "-q", "--verify", "HEAD")
old_sha = old_r.stdout.strip()
new_sha = new_r.stdout.strip()
if old_r.returncode != 0 or new_r.returncode != 0 or not old_sha or old_sha == new_sha:
    raise SystemExit(0)

diff_r = git("diff", "--name-only", "--diff-filter=D", old_sha, new_sha, "--", "data/datasets/")
if diff_r.returncode != 0:
    raise SystemExit(0)

in_path_re = re.compile(r"^\\s*in_path:\\s*['\\\"]?([^'\\\"#\\n]+?)['\\\"]?\\s*(?:#.*)?$")
os.umask(0o002)
for rel in [line.strip() for line in diff_r.stdout.splitlines() if line.strip()]:
    dest = Path(rel)
    if dest.exists():
        continue
    parts = dest.parts
    if len(parts) < 4 or parts[0] != "data" or parts[1] != "datasets":
        continue
    if git("check-ignore", "-q", "--no-index", rel).returncode != 0:
        continue
    cfg = Path(parts[0], parts[1], parts[2], "config.yaml")
    if not cfg.is_file():
        continue
    subpath = Path(*parts[3:]).as_posix()
    in_paths = set()
    for line in cfg.read_text(encoding="utf-8", errors="replace").splitlines():
        m = in_path_re.match(line)
        if m:
            in_paths.add(m.group(1).strip())
    if subpath not in in_paths:
        continue
    blob = git("show", f"{old_sha}:{rel}", text=False)
    if blob.returncode != 0:
        continue
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(blob.stdout)
    os.chmod(dest, 0o664)
    print(f"Restored newly-gitignored dataset input: {rel}")
""".strip()


def _step_pull_all(
    instances: list[str], *, expected_sha: str | None = None
) -> None:
    """Pull latest code on the selected sites before any build/load-db steps.

    The pull, newly-gitignored dataset input preservation, and chmod sweep are
    run as separate SSH steps with their own heartbeats, rather than one
    compound command.
    """
    deploy = _facade()
    click.secho("\n[2/5] Pulling latest code on psygene", bold=True)
    for inst in instances:
        path = deploy.INSTANCE_PATHS[inst]
        # Step one: the pull itself. check=True (the default) so a failed pull
        # fails the deploy — we must not build/load-db on stale code.
        q_path = shlex.quote(path)
        deploy._run_ssh(
            PSYGENE,
            f"cd {q_path} && git -c safe.directory='*' pull",
            desc=f"git pull ({path})",
        )
        if expected_sha:
            deploy._verify_site_has_commit(path, expected_sha)
        # Step two: if the pull crossed a commit that untracked and gitignored
        # a cleaned dataset input still referenced by config.yaml, restore it
        # from ORIG_HEAD so load-db doesn't lose its input file.
        deploy._run_ssh(
            PSYGENE,
            f"cd {q_path} && python3 -c {shlex.quote(_RESTORE_UNTRACKED_INPUTS_PY)}",
            desc=f"preserve newly-gitignored dataset inputs ({path})",
            check=False,
        )
        # Step three: best-effort group-write backstop, scoped to source + data
        # and pruning the npm dep/build trees (the slow, unimportant part).
        deploy._run_ssh(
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
    """Fail unless the site checkout contains *expected_sha* after its pull."""
    deploy = _facade()
    result = deploy._run_ssh(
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
