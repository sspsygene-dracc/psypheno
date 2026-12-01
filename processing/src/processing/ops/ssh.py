"""Shared SSH, ProxyJump, local-runner, heartbeat, and conda-runner helpers.

Unifies the low-level command execution and SSH transport plumbing used by
``deploy``, ``pull_data``, and ``push_data``.
"""

from __future__ import annotations

import logging
import re
import shlex
import subprocess
import threading
import time
from collections.abc import Mapping

import click

logger = logging.getLogger(__name__)

# Remote server constants.
# psygene isn't reachable directly from off-campus, so SSH traffic proxies
# through hgwdev via `-J hgwdev`.
PSYGENE = "psygene"
PSYGENE_SSH_HOST = "psygene"
PSYGENE_PROXY_JUMP = "hgwdev"

CONDA_ENV = "sspsygene"
# Source conda.sh from whichever common location exists for this user, so
# remote commands work regardless of where miniconda/anaconda is installed.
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

# Seconds between "still running" pings for a captured (non-streaming) step.
HEARTBEAT_INTERVAL = 15

_ENV_KEY_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*", re.ASCII)


class DeployError(click.ClickException):
    """A deployment or remote command step failed."""

    def __init__(self, message: str, detail: str = "") -> None:
        self.detail = detail
        super().__init__(message)

    def format_message(self) -> str:
        msg = self.message
        if self.detail:
            indented = "\n".join(f"  {line}" for line in self.detail.splitlines())
            msg += "\n" + indented
        return msg


def format_env_prefix(env_vars: Mapping[str, str] | None) -> str:
    """Format environment assignments with ``shlex.quote`` for shell safety."""
    if not env_vars:
        return ""
    parts: list[str] = []
    for k, v in env_vars.items():
        if not _ENV_KEY_RE.fullmatch(k):
            raise ValueError(f"Invalid environment variable name: {k!r}")
        parts.append(f"{k}={shlex.quote(v)}")
    return " ".join(parts) + " "


def conda_command(
    path: str,
    cmd: str,
    *,
    env_vars: Mapping[str, str] | None = None,
    conda_env: str = CONDA_ENV,
) -> str:
    """Build a remote shell command that runs *cmd* inside *conda_env* at *path*."""
    env_prefix = format_env_prefix(env_vars)
    return (
        f"cd {shlex.quote(path)} && {CONDA_INIT} && "
        f"{env_prefix}conda run --no-capture-output -n {conda_env} {cmd}"
    )


class Heartbeat:
    """Emit a periodic "still running" line while a blocking step executes."""

    def __init__(self, desc: str, interval: int | float = HEARTBEAT_INTERVAL) -> None:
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

    def __enter__(self) -> Heartbeat:
        self._start = time.monotonic()
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._stop.set()
        self._thread.join(timeout=1)


_Heartbeat = Heartbeat


def ssh_command(
    host: str,
    *,
    tty: bool = False,
    forward_agent: bool | None = None,
    accept_new_host_key: bool = False,
) -> list[str]:
    """Build the ssh argv prefix for *host* (without the remote command).

    For ``PSYGENE`` we always inject ``-J hgwdev`` and ``accept-new`` host-key
    handling, and forward the SSH agent (``-A``) unless ``forward_agent=False``.
    For other hosts (e.g. ``hgwdev``), returns ``["ssh", host]`` when
    ``accept_new_host_key=False`` and ``forward_agent`` is None/False.
    """
    cmd = ["ssh"]
    if tty:
        cmd.append("-t")
    use_agent = (host == PSYGENE) if forward_agent is None else forward_agent
    if use_agent:
        cmd.append("-A")
    if host == PSYGENE or accept_new_host_key:
        cmd.extend(["-o", "StrictHostKeyChecking=accept-new"])
    if host == PSYGENE:
        cmd.extend(["-J", PSYGENE_PROXY_JUMP, PSYGENE_SSH_HOST])
    else:
        cmd.append(host)
    return cmd


def run_local(
    cmd: list[str],
    *,
    desc: str,
    timeout: int = LOCAL_TIMEOUT,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    """Run a local command; raise DeployError on failure when *check* is True."""
    click.echo(f"  -> {desc}")
    logger.debug("Running local command: %s", cmd)
    try:
        with Heartbeat(desc):
            result = subprocess.run(
                cmd, capture_output=True, text=True, timeout=timeout
            )
    except subprocess.TimeoutExpired as e:
        raise DeployError(f"Timed out after {timeout}s: {desc}") from e
    if check and result.returncode != 0:
        output = (result.stderr or result.stdout or "").strip()
        raise DeployError(f"Failed: {desc}", detail=output)
    return result


def run_ssh(
    host: str,
    remote_cmd: str,
    *,
    desc: str,
    timeout: int = SSH_TIMEOUT,
    check: bool = True,
    stream: bool = False,
    forward_agent: bool | None = None,
    accept_new_host_key: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Run a command on *host* via SSH; raise DeployError on failure."""
    click.echo(f"  -> [{host}] {desc}")
    logger.debug("Running SSH command on %s: %s", host, desc)
    try:
        if stream:
            argv = [
                *ssh_command(
                    host,
                    tty=True,
                    forward_agent=forward_agent,
                    accept_new_host_key=accept_new_host_key,
                ),
                remote_cmd,
            ]
            proc = subprocess.run(argv, timeout=timeout)
            result = subprocess.CompletedProcess(
                proc.args, proc.returncode, stdout="", stderr=""
            )
        else:
            argv = [
                *ssh_command(
                    host,
                    forward_agent=forward_agent,
                    accept_new_host_key=accept_new_host_key,
                ),
                remote_cmd,
            ]
            with Heartbeat(f"[{host}] {desc}"):
                result = subprocess.run(
                    argv,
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
