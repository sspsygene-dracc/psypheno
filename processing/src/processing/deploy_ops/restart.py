"""Web server restart helpers (both SSH-driven and local on psygene)."""

from __future__ import annotations

import getpass
import re
import time
from typing import Any

import click

from processing.ops.ssh import PSYGENE, DeployError


def _facade() -> Any:
    import processing.deploy as deploy

    return deploy


def _step_restart_psygene(instances: list[str]) -> None:
    """Restart Next.js processes on psygene for the given instances."""
    deploy = _facade()
    ports = [deploy.INSTANCE_PORTS[i] for i in instances]
    labels = ", ".join(deploy.INSTANCE_LABELS[i] for i in instances)
    click.secho(f"\n[4/5] Restarting web servers on psygene ({labels})", bold=True)

    port_alts = "|".join(str(p) for p in ports)
    grep_cmd = (
        'ps -fu "$USER" | '
        f"grep -E 'npm start --port ({port_alts})' | "
        "grep -v grep"
    )
    result = deploy._run_ssh(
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

        deploy._run_ssh(
            PSYGENE,
            f"kill {' '.join(pids)}",
            desc=f"Killing {len(pids)} process(es)",
        )
        click.echo("  Processes killed — systemd should restart them automatically.")

    for inst in instances:
        port = deploy.INSTANCE_PORTS[inst]
        url = f"http://localhost:{port}/api/full-datasets"
        click.echo(f"  Waiting for {deploy.INSTANCE_LABELS[inst]} ({url} on {PSYGENE})...")
        probe = deploy._run_ssh(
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
                f"Timed out after 60s waiting for {deploy.INSTANCE_LABELS[inst]} to "
                f"respond at {url} on {PSYGENE}"
            )
        click.echo(f"    -> {deploy.INSTANCE_LABELS[inst]} is up.")


def _find_npm_pids_local(ports: list[int]) -> list[tuple[str, str]]:
    """Return (pid, full ps line) for `npm start --port P` processes owned by
    the current user, for any P in *ports*."""
    deploy = _facade()
    user = getpass.getuser()
    result = deploy.subprocess.run(["ps", "-fu", user], capture_output=True, text=True)
    pattern = re.compile(
        r"npm start --port (?:" + "|".join(str(p) for p in ports) + r")\b"
    )
    matches: list[tuple[str, str]] = []
    for line in result.stdout.splitlines():
        if not pattern.search(line):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            matches.append((parts[1], line.strip()))
    return matches


def _wait_for_local_service(port: int, label: str, timeout: int = 60) -> None:
    """Poll localhost:PORT until the instance answers (or *timeout* elapses)."""
    deploy = _facade()
    url = f"http://localhost:{port}/api/full-datasets"
    click.echo(f"  Waiting for {label} ({url}) to respond...")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        probe = deploy.subprocess.run(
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
    `npm start --port NNNN` parent; systemd respawns the unit."""
    deploy = _facade()
    labels = ", ".join(deploy.INSTANCE_LABELS[i] for i in instances)
    ports = [deploy.INSTANCE_PORTS[i] for i in instances]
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
            deploy._run_local(["kill", *pids], desc=f"Killing {len(pids)} process(es)")
            click.echo("  Processes killed — systemd should restart them automatically.")

    for inst in instances:
        _wait_for_local_service(
            deploy.INSTANCE_PORTS[inst], deploy.INSTANCE_LABELS[inst]
        )

    click.secho("\nRestart complete!", fg="green", bold=True)
