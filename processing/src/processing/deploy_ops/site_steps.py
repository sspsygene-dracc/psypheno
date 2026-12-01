"""Per-site deployment steps: preprocess, load-db, web build, meta, overview, tests."""

from __future__ import annotations

import concurrent.futures
import os
import re
import shlex
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import click

from processing.instances import DEV_PATH, INT_PATH, PROD_PATH
from processing.ops.ssh import (
    BUILD_TIMEOUT,
    CONDA_ENV,
    CONDA_INIT,
    HEARTBEAT_INTERVAL,
    LOAD_DB_TIMEOUT,
    PREPROCESS_TIMEOUT,
    PSYGENE,
    TEST_TIMEOUT,
    DeployError,
)

PREPROCESS_MAX_WORKERS = 8


def _facade() -> Any:
    import processing.deploy as deploy

    return deploy


def _site_env(path: str) -> dict[str, str]:
    env = {
        "SSPSYGENE_CONFIG_JSON": f"{path}/processing/src/processing/config.json",
        "SSPSYGENE_DATA_DIR": f"{path}/data",
        "SSPSYGENE_DATA_DB": f"{path}/data/db/sspsygene.db",
        # Force `import processing` to resolve to THIS site's checkout. The
        # conda env's editable install pins the package to whichever site
        # was last `pip install -e .`'d — without this override, load-db /
        # preprocess.py / pytest for dev or prod could silently run another
        # site's code.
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


# Patterns that mean "preprocess.py died because a Python package isn't
# installed in the sspsygene conda env", in priority order.
_MISSING_DEP_PATTERNS = (
    re.compile(r"Missing optional dependency ['\"]([\w.\-]+)['\"]"),
    re.compile(r"ModuleNotFoundError: No module named ['\"]([\w.\-]+)['\"]"),
    re.compile(r"ImportError: No module named ['\"]?([\w.\-]+)['\"]?"),
)


def _detect_missing_dependency(output: str) -> str | None:
    """Return the missing package name if `output` looks like a preprocess.py
    failure caused by an uninstalled dependency, else None."""
    for pattern in _MISSING_DEP_PATTERNS:
        match = pattern.search(output)
        if match:
            return match.group(1)
    return None


# Patterns that mean "preprocess.py died because its input data file isn't
# there". The capture group is the path it tried to open.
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
    missing-input-file failure, else None."""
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
    """Run every dataset's preprocess.py in parallel under the conda env."""
    deploy = _facade()
    click.echo(f"\n  --- {label} preprocess ({path}) ---")

    q_path = shlex.quote(path)
    list_result = deploy._run_ssh(
        PSYGENE,
        f"cd {q_path} && find data/datasets -mindepth 2 -maxdepth 2 "
        f"-name preprocess.py -printf '%h\\n' | sort",
        desc="Listing datasets with preprocess.py",
    )
    dataset_dirs = [d for d in list_result.stdout.strip().splitlines() if d]
    if not dataset_dirs:
        click.echo("  No datasets with preprocess.py — skipping.")
        return

    env_prefix = deploy._format_env_prefix(env_vars)
    workers = min(PREPROCESS_MAX_WORKERS, len(dataset_dirs))
    click.echo(
        f"  Running preprocess.py for {len(dataset_dirs)} dataset(s) "
        f"with {workers} parallel workers..."
    )

    total = len(dataset_dirs)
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
            proc = deploy.subprocess.run(
                [*deploy._ssh_command(PSYGENE), cmd],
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
    missing_deps: dict[str, str] = {}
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
                    missing = deploy._detect_missing_dependency(output)
                    if missing:
                        missing_deps[name] = missing
                        click.secho(
                            f"    -> missing dependency '{missing}' — install "
                            f"it into the {CONDA_ENV} conda env "
                            f"(conda run -n {CONDA_ENV} pip install {missing}), "
                            f"and consider adding it to processing/pyproject.toml.",
                            fg="yellow",
                        )
                    missing_input = deploy._detect_missing_input_file(output)
                    if missing_input:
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
        deploy._run_ssh(
            PSYGENE,
            f"cd {q_path} && "
            'find data/datasets -user "$(id -un)" '
            r"\( -type d ! -perm -2775 -exec chmod g+rws,o+rx {} + "
            r"-o -type f ! -perm -0664 -exec chmod g+rw,o+r {} + \) 2>/dev/null; true",
            desc=f"group-write sweep on data/datasets ({path})",
            check=False,
        )

    if failures:
        detail: list[str] = []
        if missing_deps:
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
    scripts/test.sh e2e locally against base_url."""
    deploy = _facade()
    click.echo(f"\n  --- {label} tests ({path}) ---")

    # 1. Server-side suites on psygene (python + web-tsc + web-unit + db).
    test_env = {
        **env_vars,
        "SSPSYGENE_TEST_HOMOLOGY_DIR": f"{path}/data/homology",
    }
    env_prefix = deploy._format_env_prefix(test_env)
    inner = (
        "set -e; "
        'PYTEST="$(command -v pytest)" '
        f"{env_prefix}"
        "scripts/test.sh server"
    )
    cmd = (
        f"cd {shlex.quote(path)} && {CONDA_INIT} && "
        f"conda run --no-capture-output -n {CONDA_ENV} bash -c {shlex.quote(inner)}"
    )
    deploy._run_ssh(
        PSYGENE,
        cmd,
        desc="Running scripts/test.sh server (python + web + db)",
        timeout=TEST_TIMEOUT,
        stream=True,
    )

    # 2. e2e suite locally against base_url.
    repo_root = Path(__file__).resolve().parents[4]
    test_sh = repo_root / "scripts" / "test.sh"
    if not test_sh.is_file():
        raise DeployError(f"scripts/test.sh not found at {test_sh}")
    click.echo(
        f"  -> Running scripts/test.sh e2e locally against {base_url}"
    )
    e2e_env = {**os.environ, "E2E_BASE_URL": base_url}
    try:
        proc = deploy.subprocess.run(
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
    """Optionally rebuild DB, and optionally build the web app on psygene."""
    deploy = _facade()
    click.echo(f"\n  --- {label} ({path}) ---")

    q_path = shlex.quote(path)
    if load_db:
        env_prefix = deploy._format_env_prefix(env_vars)
        cmd = (
            f"cd {q_path} && "
            f"{CONDA_INIT} && "
            f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} sspsygene load-db"
        )
        deploy._run_ssh(
            PSYGENE,
            cmd,
            desc="sspsygene load-db (this may take a while)",
            timeout=LOAD_DB_TIMEOUT,
            stream=True,
        )

    if not build:
        click.echo(
            "  Skipping npm ci + npm run build (default — pass --build "
            "when web/ code has changed)."
        )
        return

    q_web = shlex.quote(f"{path}/web")
    try:
        deploy._run_ssh(
            PSYGENE,
            f"cd {q_web} && npm ci",
            desc="npm ci",
            timeout=BUILD_TIMEOUT,
            stream=True,
        )

        deploy._run_ssh(
            PSYGENE,
            f"cd {q_web} && npm run build",
            desc="npm run build (this may take a few minutes)",
            timeout=BUILD_TIMEOUT,
            stream=True,
        )
    finally:
        deploy._run_ssh(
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
    """Run `sspsygene meta-analysis` on one psygene site."""
    deploy = _facade()
    click.echo(f"\n  --- meta-analysis: {label} ({path}) ---")
    env_prefix = deploy._format_env_prefix(env_vars)
    flags = (" --no-r-cache" if no_r_cache else "") + (
        " --force" if force else ""
    )
    cmd = (
        f"cd {shlex.quote(path)} && "
        f"{CONDA_INIT} && "
        f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} "
        f"sspsygene meta-analysis{flags}"
    )
    deploy._run_ssh(
        PSYGENE,
        cmd,
        desc="sspsygene meta-analysis (this may take a while)",
        timeout=LOAD_DB_TIMEOUT,
        stream=True,
    )


def _step_overview_matrix_site(
    path: str,
    *,
    label: str,
    min_sig_groups: int = 2,
    env_vars: dict[str, str] | None = None,
    all_destinations: bool = False,
) -> None:
    """Run `sspsygene overview-matrix` on one psygene site."""
    deploy = _facade()
    scope = " (all destinations)" if all_destinations else ""
    click.echo(f"\n  --- overview-matrix{scope}: {label} ({path}) ---")
    env_prefix = deploy._format_env_prefix(env_vars)
    cmd = (
        f"cd {shlex.quote(path)} && "
        f"{CONDA_INIT} && "
        f"{env_prefix}conda run --no-capture-output -n {CONDA_ENV} "
        f"sspsygene overview-matrix --min-sig-groups {min_sig_groups}"
        + (" --all-destinations" if all_destinations else "")
    )
    deploy._run_ssh(
        PSYGENE,
        cmd,
        desc="sspsygene overview-matrix",
        timeout=LOAD_DB_TIMEOUT,
        stream=True,
    )


def _step_overview_matrix_sites(
    selected: list[str], *, min_sig_groups: int = 2
) -> None:
    """Run `sspsygene overview-matrix` on each selected site."""
    deploy = _facade()
    for inst in selected:
        site_path = deploy.INSTANCE_PATHS[inst]
        env_vars = deploy._site_env(site_path)
        deploy._step_overview_matrix_site(
            site_path,
            label=deploy.INSTANCE_LABELS[inst],
            min_sig_groups=min_sig_groups,
            env_vars=env_vars,
        )
        # dev also gets its all-destinations preview (#241), which its web app
        # serves; the prod-only file above is what promotion copies onward.
        if inst == "dev":
            deploy._step_overview_matrix_site(
                site_path,
                label=deploy.INSTANCE_LABELS[inst],
                min_sig_groups=min_sig_groups,
                env_vars=env_vars,
                all_destinations=True,
            )
