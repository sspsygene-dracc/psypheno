"""Promote dev -> int / prod (subset + copy built DB files, no rebuild).

Crash-safety guarantees:
- Target DB build locks (``<db>.lock``, shared with :mod:`processing.atomic_publish`)
  are acquired during backup, swap, and rollback so a promotion cannot
  interleave with a local ``load-db`` / ``meta-analysis`` / ``overview-matrix``.
- A group-writable promotion journal (``<db_dir>/.promote-state.json``, ``0664``)
  tracks each run's phase and staged/backup/live paths. If a previous promotion
  was interrupted mid-swap, a new promotion refuses to start and directs the
  operator to pass ``--resume-rollback``.
- Backup, swap, and post-swap verification run inside ``try ... except BaseException``
  so any error — including ``DeployError``, ``subprocess.TimeoutExpired``,
  partial ``mv`` failure, SSH loss, or ``KeyboardInterrupt`` — triggers an
  automatic rollback leaving the target with either all-old or all-new files.
- ``.prev`` backups and ``.promote-state.json`` are removed after verified
  success, so their presence unambiguously marks an in-progress or interrupted
  promotion.
"""

from __future__ import annotations

import datetime
import getpass
import json
import shlex
import subprocess
import uuid
from collections.abc import Collection, Mapping
from pathlib import Path
from typing import Any

import click

from processing.ops.ssh import (
    CONDA_ENV,
    CONDA_INIT,
    LOAD_DB_TIMEOUT,
    PSYGENE,
    SSH_TIMEOUT,
    DeployError,
)
from processing.sql_utils import sanitize_identifier

DB_FILENAME = "sspsygene.db"
META_DB_FILENAME = "sspsygene-meta.db"
OVERVIEW_DB_FILENAME = "sspsygene-overview.db"
PROMOTE_JOURNAL_FILENAME = ".promote-state.json"

# Standard-library Python helper preamble shared by remote promote commands
# (lock pre-check, backup, swap, and rollback). Mirrors processing.atomic_publish
# lock file format, group-writable 0o664 permissions, and multi-user safety.
_REMOTE_HELPERS_CODE = r"""
import datetime, fcntl, getpass, json, os, shutil, socket, stat, subprocess, sys, time
from pathlib import Path

def chmod_owned(p: Path, mode: int) -> None:
    try:
        st = os.lstat(p)
    except FileNotFoundError:
        return
    if not stat.S_ISLNK(st.st_mode) and st.st_uid == os.geteuid():
        try:
            os.chmod(p, mode)
        except PermissionError:
            pass

def write_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    chmod_owned(path.parent, 0o2775)
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o664)
    os.replace(tmp, path)

def _read_lock_owner(lock_path: Path):
    for attempt in range(5):
        try:
            raw = lock_path.read_text(encoding="utf-8").strip()
        except OSError:
            return None
        if raw:
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                return parsed
        if attempt < 4:
            time.sleep(0.01)
    return None

def acquire_locks(db_paths: list[str], *, operation: str, wait_seconds: float = 0.0) -> list[int]:
    fds: list[int] = []
    deadline = time.monotonic() + wait_seconds
    try:
        for db_str in sorted(set(db_paths)):
            db_path = Path(db_str)
            db_path.parent.mkdir(parents=True, exist_ok=True)
            chmod_owned(db_path.parent, 0o2775)
            lock_path = db_path.with_name(db_path.name + ".lock")
            try:
                fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o664)
                writable = True
            except PermissionError:
                fd = os.open(lock_path, os.O_RDONLY)
                writable = False
            if writable:
                try:
                    st = os.fstat(fd)
                    if st.st_uid == os.geteuid():
                        os.fchmod(fd, 0o664)
                except PermissionError:
                    pass
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() < deadline:
                        time.sleep(0.05)
                        continue
                    os.close(fd)
                    owner = _read_lock_owner(lock_path)
                    if owner:
                        user = owner.get("user", "unknown")
                        pid = owner.get("pid", "?")
                        started = owner.get("started", "unknown time")
                        raise SystemExit(
                            f"Another build of {db_path} is already running "
                            f"(started by {user} pid={pid} at {started})"
                        )
                    raise SystemExit(
                        f"Another build of {db_path} is already running "
                        f"(lock held on {lock_path})"
                    )
            if writable:
                payload = (json.dumps({
                    "user": getpass.getuser(),
                    "pid": os.getpid(),
                    "hostname": socket.gethostname(),
                    "started": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "operation": operation,
                    "target": str(db_path),
                }) + "\n").encode("utf-8")
                try:
                    os.ftruncate(fd, 0)
                    os.lseek(fd, 0, os.SEEK_SET)
                    os.write(fd, payload)
                except OSError:
                    pass
            fds.append(fd)
    except BaseException:
        for fd in reversed(fds):
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            os.close(fd)
        raise
    return fds

def release_locks(fds: list[int]) -> None:
    for fd in reversed(fds):
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)
"""


def _facade() -> Any:
    import processing.deploy as deploy

    return deploy


def _subset_db_filename(destination: str) -> str:
    """Where `subset-db` stages a destination's DB, inside *dev's* db dir."""
    return f"sspsygene-{destination}.db"


def _subset_exports_dirname(destination: str) -> str:
    """Where `subset-db` stages a destination's exports dir, inside *dev's* db dir."""
    return f"sspsygene-{destination}-exports"


def _db_file(site_path: str, filename: str) -> str:
    return f"{site_path}/data/db/{filename}"


def _promote_journal_path(site_path: str) -> str:
    return _db_file(site_path, PROMOTE_JOURNAL_FILENAME)


def _on_hive_host() -> bool:
    """True when dev and prod's /hive trees are visible as local directories."""
    deploy = _facade()
    return Path(deploy.DEV_PATH).is_dir() and Path(deploy.PROD_PATH).is_dir()


def _resolve_promote_local(local: bool | None) -> bool:
    """Decide whether to run the promote copy locally or over SSH."""
    deploy = _facade()
    if local is None:
        local = _on_hive_host()
    if local and not _on_hive_host():
        raise DeployError(
            "--local was requested but this host can't see the /hive trees "
            f"({deploy.DEV_PATH} is not a local directory). Run promote-dev-to-prod "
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
    """Run a promote shell command on psygene/hgwdev — locally or over SSH."""
    deploy = _facade()
    if not local:
        return deploy._run_ssh(
            PSYGENE, shell_cmd, desc=desc, timeout=timeout, check=check
        )
    click.echo(f"  -> [psygene-local] {desc}")
    try:
        result = deploy.subprocess.run(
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


def _python_cmd(code: str, *args: str) -> str:
    quoted_args = " ".join(shlex.quote(a) for a in args)
    return f"python3 -c {shlex.quote(code)} {quoted_args}".rstrip()


def _read_promote_journal(
    local: bool, journal_path: str, destination: str
) -> dict[str, Any] | None:
    """Read `<db_dir>/.promote-state.json` on the target, or None if absent."""
    deploy = _facade()
    code = (
        "import sys\n"
        "from pathlib import Path\n"
        "p = Path(sys.argv[1])\n"
        "if p.exists():\n"
        "    sys.stdout.write(p.read_text(encoding='utf-8'))\n"
    )
    res = deploy._run_promote(
        local,
        _python_cmd(code, journal_path),
        desc=f"Checking promotion journal for {destination}",
        timeout=SSH_TIMEOUT,
    )
    raw = (res.stdout or "").strip()
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except ValueError as exc:
        raise DeployError(
            f"Corrupt promotion journal at {journal_path} on {destination}: {exc}. "
            f"Inspect {journal_path} and restore any .prev backups before retrying."
        ) from exc
    if not isinstance(parsed, dict):
        raise DeployError(
            f"Malformed promotion journal at {journal_path} on {destination}: "
            f"expected JSON object."
        )
    return parsed


def _write_promote_journal(
    local: bool,
    journal_path: str,
    state: dict[str, Any],
    *,
    desc: str,
) -> None:
    """Atomically write `<db_dir>/.promote-state.json` with mode `0664`."""
    deploy = _facade()
    code = (
        _REMOTE_HELPERS_CODE
        + "\nwrite_json_atomic(Path(sys.argv[1]), json.loads(sys.argv[2]))\n"
    )
    deploy._run_promote(
        local,
        _python_cmd(code, journal_path, json.dumps(state)),
        desc=desc,
        timeout=SSH_TIMEOUT,
    )


def _check_target_locks_free(
    local: bool, live_files: list[str], destination: str
) -> None:
    """Fail fast if another DB build or promotion already holds a target lock."""
    deploy = _facade()
    code = (
        _REMOTE_HELPERS_CODE
        + "\nfds = acquire_locks(json.loads(sys.argv[1]), operation='promote-check')\n"
        + "release_locks(fds)\n"
    )
    result = deploy._run_promote(
        local,
        _python_cmd(code, json.dumps(live_files)),
        desc=f"Checking target DB locks on {destination}",
        timeout=SSH_TIMEOUT,
        check=False,
    )
    if result.returncode != 0:
        output = (result.stderr or result.stdout or "").strip()
        raise DeployError(
            output or f"Target DB lock is held on {destination}; refusing to promote."
        )


def _cleanup_staged_files(
    local: bool,
    staged_files: list[str],
    *,
    exports_staged: str | None = None,
    journal_path: str | None = None,
    desc: str,
) -> None:
    """Remove strictly this run's staged `.new` files (and optional journal)."""
    deploy = _facade()
    code = (
        "import json, shutil, sys\n"
        "from pathlib import Path\n"
        "payload = json.loads(sys.argv[1])\n"
        "for p_str in payload.get('staged_files', []):\n"
        "    for suffix in ('', '-wal', '-shm'):\n"
        "        Path(p_str + suffix).unlink(missing_ok=True)\n"
        "exp = payload.get('exports_staged')\n"
        "if exp:\n"
        "    ep = Path(exp)\n"
        "    if ep.is_symlink() or ep.is_file():\n"
        "        ep.unlink(missing_ok=True)\n"
        "    elif ep.exists():\n"
        "        shutil.rmtree(ep, ignore_errors=True)\n"
        "jp = payload.get('journal_path')\n"
        "if jp:\n"
        "    Path(jp).unlink(missing_ok=True)\n"
    )
    payload = {
        "staged_files": staged_files,
        "exports_staged": exports_staged,
        "journal_path": journal_path,
    }
    deploy._run_promote(
        local,
        _python_cmd(code, json.dumps(payload)),
        desc=desc,
        timeout=SSH_TIMEOUT,
        check=False,
    )


def _cleanup_after_verified_success(
    local: bool,
    backup_files: list[str],
    *,
    exports_backup: str | None = None,
    journal_path: str,
    destination: str,
) -> None:
    """Remove `.prev` backups and `.promote-state.json` after verified success."""
    deploy = _facade()
    code = (
        "import json, shutil, sys\n"
        "from pathlib import Path\n"
        "payload = json.loads(sys.argv[1])\n"
        "for p_str in payload.get('backup_files', []):\n"
        "    Path(p_str).unlink(missing_ok=True)\n"
        "exp_prev = payload.get('exports_backup')\n"
        "if exp_prev:\n"
        "    ep = Path(exp_prev)\n"
        "    if ep.is_symlink() or ep.is_file():\n"
        "        ep.unlink(missing_ok=True)\n"
        "    elif ep.exists():\n"
        "        shutil.rmtree(ep, ignore_errors=True)\n"
        "jp = payload.get('journal_path')\n"
        "if jp:\n"
        "    Path(jp).unlink(missing_ok=True)\n"
    )
    payload = {
        "backup_files": backup_files,
        "exports_backup": exports_backup,
        "journal_path": journal_path,
    }
    deploy._run_promote(
        local,
        _python_cmd(code, json.dumps(payload)),
        desc=f"remove {destination} .prev backups and promotion journal",
        timeout=LOAD_DB_TIMEOUT,
        check=False,
    )


def _sqlite_scalar(
    local: bool,
    db_path: str,
    query: str,
    *,
    params: tuple[object, ...] | list[object] = (),
    desc: str,
    check: bool = True,
) -> int | None:
    """Run a scalar SELECT against *db_path* read-only and return the int."""
    deploy = _facade()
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
    result = deploy._run_promote(local, cmd, desc=desc, check=check)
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
    """Like `_sqlite_scalar`, but for a single-column SELECT of strings."""
    deploy = _facade()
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
    result = deploy._run_promote(local, cmd, desc=desc, check=check)
    if result.returncode != 0:
        return None
    return [line for line in (result.stdout or "").splitlines() if line.strip()]


def _assert_source_db(
    local: bool, db_path: str, *, label: str, destination: str
) -> set[str]:
    """Refuse to promote unless dev's *db_path* exists and is complete."""
    deploy = _facade()
    exists = deploy._run_promote(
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
    """Shell command running `sspsygene <argv>` inside *site_path*'s checkout."""
    deploy = _facade()
    env_prefix = deploy._format_env_prefix(
        dict(sorted(deploy._site_env(site_path).items()))
    )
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
        "overview DB",
        OVERVIEW_DB_FILENAME,
        "overview_matrix_info",
        "overview-matrix",
    ),
}


def _stale_derived_dbs(
    local: bool, src_main: str, kinds: list[str]
) -> list[str]:
    """Which of dev's derived DBs (`kinds`) don't match dev's main-DB build."""
    deploy = _facade()
    main_uuid = _read_build_uuid(
        local,
        src_main,
        "build_info",
        "build_uuid",
        desc="Reading main DB build UUID",
    )
    if main_uuid is None:
        return []  # pre-#225 main DB: nothing to compare against
    stale = []
    for kind in kinds:
        label, filename, info_table, _ = _DERIVED_DBS[kind]
        source_uuid = _read_build_uuid(
            local,
            _db_file(deploy.DEV_PATH, filename),
            info_table,
            "source_build_uuid",
            desc=f"Reading {label} source build UUID",
        )
        if source_uuid is None or source_uuid != main_uuid:
            stale.append(kind)
    return stale


def _refresh_derived_dbs(local: bool, src_main: str, stale: list[str]) -> None:
    """Rebuild dev's stale derived DBs in place, then confirm they now match."""
    deploy = _facade()
    for kind in stale:
        label, _, _, subcommand = _DERIVED_DBS[kind]
        result = deploy._run_promote(
            local,
            deploy._site_sspsygene_cmd(deploy.DEV_PATH, [subcommand]),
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
    staged_derived: Mapping[str, str] | Collection[str] | None = None,
) -> None:
    """Run `sspsygene verify-destination` against *db_path*, from *site_path*."""
    deploy = _facade()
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
    if staged_derived is not None:
        if isinstance(staged_derived, Mapping):
            for kind, path in sorted(staged_derived.items()):
                argv.extend(["--staged-derived", f"{kind}={path}"])
        else:
            for kind in sorted(staged_derived):
                argv.extend(["--staged-derived", kind])
    cmd = deploy._site_sspsygene_cmd(site_path, argv)
    result = deploy._run_promote(
        local,
        cmd,
        desc=f"Verifying {destination} DB ({when})",
        timeout=LOAD_DB_TIMEOUT,
        check=False,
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
    *,
    exports_dir: str | None = None,
) -> None:
    """Step 5 of a promotion: the live target DB, re-checked after the swap."""
    deploy = _facade()
    promoted = _sqlite_rows(
        local,
        dst_main,
        "SELECT table_name FROM data_tables",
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
        local,
        deploy.DEV_PATH,
        dst_main,
        destination,
        when="after the swap",
        aftermath="",
        exports_dir=exports_dir,
    )


def _rollback_swap(
    local: bool,
    pairs: list[tuple[str, str, str]],
    destination: str,
    *,
    exports_dir: str | None = None,
    exports_swapped: bool = True,
    reason: str = "post-swap check failed",
    journal_path: str | None = None,
    journal_state: dict[str, Any] | None = None,
) -> str:
    """Undo step 4's swap from `.prev` backups and clean up staged/journal files.

    Handles partial swaps where some files were moved and others remain
    hardlinked to their `.prev` backup (`os.path.samefile`), restores exports
    atomically, acquires target DB locks before mutating, and removes
    `.promote-state.json` once recovery succeeds.
    """
    deploy = _facade()
    click.secho(f"  !! {reason} — rolling {destination} back", fg="red")

    live_files: list[str]
    backup_files: list[str]
    staged_files: list[str]
    if journal_state is not None:
        live_files = list(journal_state.get("live_files") or [])
        backup_files = list(
            journal_state.get("backup_files") or [p + ".prev" for p in live_files]
        )
        staged_files = list(
            journal_state.get("staged_files") or [p + ".new" for p in live_files]
        )
        exports_dir = exports_dir or journal_state.get("exports_dir")
    else:
        live_files = [dst for _, dst, _ in pairs]
        backup_files = [dst + ".prev" for _, dst, _ in pairs]
        staged_files = [dst + ".new" for _, dst, _ in pairs]

    payload = {
        "live_files": live_files,
        "backup_files": backup_files,
        "staged_files": staged_files,
        "exports_dir": exports_dir,
        "exports_swapped": exports_swapped,
        "journal_path": journal_path,
        "journal_state": journal_state,
    }

    rollback_body = r"""
payload = json.loads(sys.argv[1])
journal_path = Path(payload["journal_path"]) if payload.get("journal_path") else None
state = payload.get("journal_state")
if state is None and journal_path is not None and journal_path.exists():
    try:
        loaded = json.loads(journal_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            state = loaded
    except (OSError, ValueError):
        state = None

live_files = list((state or {}).get("live_files") or payload["live_files"])
backup_files = list(
    (state or {}).get("backup_files")
    or payload["backup_files"]
    or [p + ".prev" for p in live_files]
)
staged_files = list(
    (state or {}).get("staged_files")
    or payload["staged_files"]
    or [p + ".new" for p in live_files]
)
phase = (state or {}).get("phase", "mid-swap")
had_live = (state or {}).get("had_live") or {}
exports_dir = (state or {}).get("exports_dir") or payload.get("exports_dir")
exports_staged = (state or {}).get("exports_staged") or (
    f"{exports_dir}.new" if exports_dir else None
)
exports_backup = (state or {}).get("exports_backup") or (
    f"{exports_dir}.prev" if exports_dir else None
)
had_exports = (state or {}).get("had_exports")
exports_swapped = bool(payload.get("exports_swapped", True))

fds = acquire_locks(live_files, operation="promote-rollback", wait_seconds=5.0)
try:
    if journal_path is not None and state is not None:
        state_copy = dict(state)
        state_copy["phase"] = "rolling_back"
        write_json_atomic(journal_path, state_copy)

    if phase != "staging":
        for idx, live_str in enumerate(live_files):
            live = Path(live_str)
            backup = Path(backup_files[idx]) if idx < len(backup_files) else Path(live_str + ".prev")
            staged = Path(staged_files[idx]) if idx < len(staged_files) else Path(live_str + ".new")
            had = had_live.get(live_str)
            if backup.exists():
                if live.exists() and os.path.samefile(backup, live):
                    # File was never swapped; live already points at the original inode.
                    backup.unlink()
                else:
                    subprocess.run(["mv", "-f", str(backup), str(live)], check=True)
                    chmod_owned(live, 0o664)
            else:
                if had is False:
                    live.unlink(missing_ok=True)
                elif had is None and phase in ("mid-swap", "verifying", "rolling_back"):
                    # Minimal journal without had_live: only remove live if staged
                    # was already consumed by the swap.
                    if not staged.exists():
                        live.unlink(missing_ok=True)

        if exports_dir:
            exp = Path(exports_dir)
            exp_prev = Path(exports_backup) if exports_backup else Path(exports_dir + ".prev")
            exp_new = Path(exports_staged) if exports_staged else Path(exports_dir + ".new")
            if exp_prev.exists():
                if exp.is_symlink() or exp.is_file():
                    exp.unlink()
                elif exp.exists():
                    shutil.rmtree(exp)
                subprocess.run(["mv", "-f", str(exp_prev), str(exp)], check=True)
            elif had_exports is False:
                if exp.exists() and not exp_new.exists():
                    shutil.rmtree(exp)
            elif state is None and exports_swapped and not exp_new.exists():
                if exp.exists():
                    shutil.rmtree(exp)

    # Clean up strictly this promotion's staged .new files and exports.new.
    for staged_str in staged_files:
        for suffix in ("", "-wal", "-shm"):
            Path(staged_str + suffix).unlink(missing_ok=True)
    if exports_staged:
        ep = Path(exports_staged)
        if ep.is_symlink() or ep.is_file():
            ep.unlink(missing_ok=True)
        elif ep.exists():
            shutil.rmtree(ep, ignore_errors=True)

    if journal_path is not None:
        journal_path.unlink(missing_ok=True)
finally:
    release_locks(fds)
"""
    cmd = _python_cmd(_REMOTE_HELPERS_CODE + "\n" + rollback_body, json.dumps(payload))
    try:
        deploy._run_promote(
            local,
            cmd,
            desc=f"roll back {destination} to its previous DB(s)",
            timeout=LOAD_DB_TIMEOUT,
        )
    except BaseException as rollback_error:
        dir_ = live_files[0].rsplit("/", 1)[0] if live_files else destination
        err_msg = (
            rollback_error.message
            if isinstance(rollback_error, DeployError)
            else str(rollback_error)
        )
        return (
            f"ROLLBACK FAILED ({err_msg}). {destination} may be in an "
            f"inconsistent state. Re-run `sspsygene promote-dev-to-{destination} "
            f"--resume-rollback` or restore by hand in {dir_}: "
            f"`mv -f X.prev X` for each of "
            f"{', '.join(dst.rsplit('/', 1)[1] for dst in live_files)}."
        )
    return (
        f"{destination} was rolled back to the DB(s) it served before this "
        f"promotion."
    )


def _resume_rollback_target(
    local: bool,
    destination: str,
    target_path: str,
) -> bool:
    """Roll back an interrupted promotion recorded in `<target>/.promote-state.json`.

    Returns True if an interrupted journal was found and rolled back, False if
    no journal was present.
    """
    journal_path = _promote_journal_path(target_path)
    state = _read_promote_journal(local, journal_path, destination)
    if state is None:
        click.echo(
            f"  -> No interrupted promotion journal found on {destination} "
            f"({journal_path}); nothing to roll back."
        )
        return False

    click.secho(
        f"Found interrupted promotion on {destination}: "
        f"id={state.get('id', '?')} user={state.get('user', '?')} "
        f"started={state.get('started', '?')} phase={state.get('phase', '?')}",
        fg="yellow",
        bold=True,
    )
    msg = _rollback_swap(
        local,
        [],
        destination,
        exports_dir=state.get("exports_dir"),
        reason=f"resuming rollback of interrupted promotion ({state.get('phase', '?')})",
        journal_path=journal_path,
        journal_state=state,
    )
    if msg.startswith("ROLLBACK FAILED"):
        raise DeployError(msg)
    click.secho(f"  -> {msg}", fg="green", bold=True)
    return True


def _assert_no_incomplete_journal(
    local: bool, journal_path: str, destination: str
) -> None:
    """Refuse to start a promotion if a prior promotion left an incomplete journal."""
    state = _read_promote_journal(local, journal_path, destination)
    if state is None:
        return
    phase = state.get("phase", "unknown")
    if phase == "complete":
        return
    raise DeployError(
        f"Refusing to start promotion to {destination}: an incomplete prior "
        f"promotion is recorded in {journal_path} "
        f"(id={state.get('id', '?')}, user={state.get('user', '?')}, "
        f"started={state.get('started', '?')}, phase={phase!r}).\n\n"
        f"Run `sspsygene promote-dev-to-{destination} --resume-rollback` first "
        f"to cleanly roll back the interrupted promotion before retrying."
    )


def run_promote_dev_to(
    destination: str,
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
    resume_rollback: bool = False,
) -> None:
    """Derive `destination`'s DB from dev's superset build and swap it in."""
    deploy = _facade()
    if destination not in ("int", "prod"):
        raise DeployError(
            f"promote target must be 'int' or 'prod', got {destination!r}. "
            f"dev is the source, never a target."
        )
    target_path = deploy.INSTANCE_PATHS[destination]
    dev_path = deploy.DEV_PATH
    is_local: bool = bool(deploy._resolve_promote_local(local))
    where = "locally" if is_local else "over SSH (proxy-jump hgwdev)"

    if resume_rollback:
        click.secho(
            f"Resuming rollback on {destination} (running {where})",
            bold=True,
        )
        _resume_rollback_target(is_local, destination, target_path)
        return

    click.secho(
        f"Promote dev → {destination} (subset + copy built DB files, "
        f"running {where})",
        bold=True,
    )

    journal_path = _promote_journal_path(target_path)
    _assert_no_incomplete_journal(is_local, journal_path, destination)

    src_main = _db_file(dev_path, DB_FILENAME)
    subset_main = _db_file(dev_path, _subset_db_filename(destination))
    dst_main = _db_file(target_path, DB_FILENAME)
    src_exports = _db_file(dev_path, "exports")
    subset_exports = _db_file(dev_path, _subset_exports_dirname(destination))
    dst_exports = _db_file(target_path, "exports")
    src_meta = _db_file(dev_path, META_DB_FILENAME)
    dst_meta = _db_file(target_path, META_DB_FILENAME)
    src_overview = _db_file(dev_path, OVERVIEW_DB_FILENAME)
    dst_overview = _db_file(target_path, OVERVIEW_DB_FILENAME)

    # ── 1. Sanity-check the source build on dev ──────────────────────────────
    click.secho("\n[1/5] Checking dev source build", bold=True)
    expected = _assert_source_db(
        is_local, src_main, label="main DB", destination=destination
    )

    copy_meta = include_meta_analysis
    copy_overview = True
    kinds = (["meta"] if copy_meta else []) + ["overview"]
    stale = _stale_derived_dbs(is_local, src_main, kinds)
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
        _refresh_derived_dbs(is_local, src_main, stale)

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
    subset_cmd = deploy._site_sspsygene_cmd(
        dev_path,
        [
            "subset-db",
            "--destination",
            destination,
            "--from",
            src_main,
            "--to",
            subset_main,
            "--source-exports-dir",
            src_exports,
            "--exports-dir",
            subset_exports,
            "--config-root",
            f"{dev_path}/data/datasets",
        ],
    )
    result = deploy._run_promote(
        is_local,
        subset_cmd,
        desc=f"sspsygene subset-db --destination {destination}",
        timeout=LOAD_DB_TIMEOUT,
        check=False,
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
    staged_derived_map: dict[str, str] = {}
    if copy_meta:
        pairs.append((src_meta, dst_meta, "meta DB"))
        staged_derived_map["meta"] = dst_meta + ".new"
    if copy_overview:
        pairs.append((src_overview, dst_overview, "overview DB"))
        staged_derived_map["overview"] = dst_overview + ".new"

    live_files = [dst for _, dst, _ in pairs]
    staged_files = [dst + ".new" for dst in live_files]
    backup_files = [dst + ".prev" for dst in live_files]
    exports_staged = dst_exports + ".new"
    exports_backup = dst_exports + ".prev"

    # Fail fast if another build/promote holds any target DB lock.
    _check_target_locks_free(is_local, live_files, destination)

    journal_state: dict[str, Any] = {
        "id": str(uuid.uuid4()),
        "user": getpass.getuser(),
        "started": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "target_instance": destination,
        "phase": "staging",
        "staged_files": staged_files,
        "backup_files": backup_files,
        "live_files": live_files,
        "exports_dir": dst_exports,
        "exports_staged": exports_staged,
        "exports_backup": exports_backup,
    }

    # Clear strictly this run's stale `.new` files before staging so we own
    # fresh inodes with mode 0664, never touching unrelated `.new` siblings.
    _cleanup_staged_files(
        is_local,
        staged_files,
        exports_staged=exports_staged,
        desc=f"clear stale .new staging files in {destination}",
    )
    _write_promote_journal(
        is_local,
        journal_path,
        journal_state,
        desc=f"write promotion journal (staging) for {destination}",
    )

    try:
        copy_lines = "\n".join(
            f"rm -f {shlex.quote(dst + '.new')}\n"
            f"cp -f {shlex.quote(src)} {shlex.quote(dst + '.new')}\n"
            f"chmod 0664 {shlex.quote(dst + '.new')} 2>/dev/null || "
            f"chmod g+w {shlex.quote(dst + '.new')} 2>/dev/null || true"
            for src, dst, _ in pairs
        )
        deploy._run_promote(
            is_local,
            "set -e\n" + copy_lines,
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
            f"{shlex.quote(subset_exports)} {shlex.quote(exports_staged)}"
        )
        deploy._run_promote(
            is_local,
            stage_exports_cmd,
            desc=f"stage exports → {destination} exports.new",
            timeout=LOAD_DB_TIMEOUT,
        )
        click.echo(f"  -> staged exports at {exports_staged}")

        # ── 4a. Verify staged DBs & exports BEFORE touching live files ───────
        click.secho("\n[4/5] Verifying staged DB & exports, then swapping", bold=True)
        _remote_verify_destination(
            is_local,
            dev_path,
            dst_main + ".new",
            destination,
            when="before the swap",
            aftermath=(
                f"The promotion has been aborted before the swap; {destination} "
                f"was left untouched (the staged .new files are not served)."
            ),
            exports_dir=exports_staged,
            staged_derived=staged_derived_map,
        )
    except BaseException:
        _cleanup_staged_files(
            is_local,
            staged_files,
            exports_staged=exports_staged,
            journal_path=journal_path,
            desc=f"clean up staged .new files after pre-swap abort in {destination}",
        )
        raise

    # ── 4b/4c/5. Backup + Swap + Post-swap verify under BaseException rollback ─
    backup_body = r"""
payload = json.loads(sys.argv[1])
live_files = payload["live_files"]
exports_dir = payload["exports_dir"]
journal_path = Path(payload["journal_path"])
state = dict(payload["state"])

fds = acquire_locks(live_files, operation="promote-backup")
try:
    state["phase"] = "backing_up"
    state["had_live"] = {p: os.path.exists(p) for p in live_files}
    state["had_exports"] = os.path.exists(exports_dir)
    write_json_atomic(journal_path, state)

    for dst_str in live_files:
        dst = Path(dst_str)
        prev = Path(dst_str + ".prev")
        prev.unlink(missing_ok=True)
        if dst.exists():
            try:
                os.link(dst, prev)
            except OSError:
                shutil.copy2(dst, prev)
                chmod_owned(prev, 0o664)
finally:
    release_locks(fds)
"""
    swap_body = r"""
payload = json.loads(sys.argv[1])
live_files = payload["live_files"]
exports_dir = payload["exports_dir"]
journal_path = Path(payload["journal_path"])
fallback_state = dict(payload["state"])

fds = acquire_locks(live_files, operation="promote-swap")
try:
    state = fallback_state
    if journal_path.exists():
        try:
            loaded = json.loads(journal_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                state = loaded
        except (OSError, ValueError):
            pass
    state["phase"] = "mid-swap"
    write_json_atomic(journal_path, state)

    for dst_str in live_files:
        staged = Path(dst_str + ".new")
        chmod_owned(staged, 0o664)
        subprocess.run(["mv", "-f", str(staged), dst_str], check=True)

    exp = Path(exports_dir)
    exp_new = Path(exports_dir + ".new")
    exp_prev = Path(exports_dir + ".prev")
    if exp.is_symlink():
        raise SystemExit(f"Refusing to swap over symlinked exports dir: {exp}")
    if exp_prev.is_symlink() or exp_prev.is_file():
        exp_prev.unlink()
    elif exp_prev.exists():
        shutil.rmtree(exp_prev)
    if exp.exists():
        subprocess.run(["mv", "-f", str(exp), str(exp_prev)], check=True)
    res = subprocess.run(["mv", "-f", str(exp_new), str(exp)], check=False)
    if res.returncode != 0:
        if exp_prev.exists() and not exp.exists():
            subprocess.run(["mv", "-f", str(exp_prev), str(exp)], check=False)
        raise SystemExit(res.returncode)

    state["phase"] = "verifying"
    write_json_atomic(journal_path, state)
finally:
    release_locks(fds)
"""

    swap_payload = {
        "live_files": live_files,
        "exports_dir": dst_exports,
        "journal_path": journal_path,
        "state": journal_state,
    }
    backup_cmd = _python_cmd(
        _REMOTE_HELPERS_CODE + "\n" + backup_body, json.dumps(swap_payload)
    )
    swap_cmd = _python_cmd(
        _REMOTE_HELPERS_CODE + "\n" + swap_body, json.dumps(swap_payload)
    )

    try:
        deploy._run_promote(
            is_local,
            backup_cmd,
            desc=f"back up existing {destination} DB(s)",
            timeout=LOAD_DB_TIMEOUT,
        )
        deploy._run_promote(
            is_local,
            swap_cmd,
            desc=f"atomic mv swap into {destination}",
            timeout=LOAD_DB_TIMEOUT,
        )
        for _, _, lbl in pairs:
            click.echo(f"  -> swapped {lbl} into {destination}")
        click.echo(f"  -> swapped exports into {destination}")

        # ── 5. Verify the target after the swap ──────────────────────────────
        click.secho(f"\n[5/5] Verifying {destination}", bold=True)
        deploy._verify_promoted(
            is_local,
            dst_main,
            destination,
            expected,
            exports_dir=dst_exports,
        )
    except BaseException as exc:
        if isinstance(exc, KeyboardInterrupt):
            reason = "interrupted (KeyboardInterrupt)"
        elif isinstance(exc, subprocess.TimeoutExpired):
            reason = "timed out during swap/verification"
        elif isinstance(exc, DeployError):
            reason = exc.message or "swap/verification failed"
        else:
            reason = f"{type(exc).__name__}: {exc}"
        rolled_back = _rollback_swap(
            is_local,
            pairs,
            destination,
            exports_dir=dst_exports,
            reason=reason,
            journal_path=journal_path,
        )
        if isinstance(exc, DeployError):
            raise DeployError(
                f"{exc.message}\n\n{rolled_back}", detail=exc.detail
            ) from exc
        click.secho(f"  -> {rolled_back}", fg="yellow")
        raise

    # Remove `.prev` backups and promotion journal only after verified success
    # so `.prev` unambiguously indicates an in-progress or interrupted swap.
    _cleanup_after_verified_success(
        is_local,
        backup_files,
        exports_backup=exports_backup,
        journal_path=journal_path,
        destination=destination,
    )

    click.echo(
        f"  -> {destination} main DB matches its labels "
        f"({len(expected)} data tables)."
    )
    if copy_meta:
        groups = _sqlite_scalar(
            is_local,
            dst_meta,
            "SELECT count(*) FROM combined_pvalue_groups",
            desc=f"Re-reading {destination} meta DB (combined_pvalue_groups)",
            check=False,
        )
        click.echo(
            f"  -> {destination} meta DB present "
            f"({groups if groups is not None else '?'} combined_pvalue_groups)."
        )
    if copy_overview:
        cols = _sqlite_scalar(
            is_local,
            dst_overview,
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


def _promote_sequence(
    destinations: list[str],
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
    resume_rollback: bool = False,
) -> None:
    """Promote a sequence of destinations, reporting site divergence in either direction."""
    deploy = _facade()
    if resume_rollback:
        for idx, dest in enumerate(destinations):
            if idx > 0:
                click.echo("")
            deploy.run_promote_dev_to(
                dest,
                include_meta_analysis=include_meta_analysis,
                local=local,
                dry_run=dry_run,
                resume_rollback=True,
            )
        return

    succeeded: list[str] = []
    for idx, dest in enumerate(destinations):
        if idx > 0:
            click.echo("")
        remaining = destinations[idx + 1 :]
        try:
            deploy.run_promote_dev_to(
                dest,
                include_meta_analysis=include_meta_analysis,
                local=local,
                dry_run=dry_run,
            )
        except BaseException as exc:
            status_parts: list[str] = []
            if succeeded and not dry_run:
                done_str = ", ".join(succeeded)
                status_parts.append(
                    f"SITE DIVERGENCE WARNING: {done_str} was ALREADY promoted "
                    f"to dev's build, but {dest} FAILED. {done_str} and {dest} "
                    f"are now serving different builds."
                )
            if remaining:
                rem_str = ", ".join(remaining)
                status_parts.append(f"{rem_str} was not touched.")
                if succeeded and not dry_run:
                    status_parts.append(
                        f"SITE DIVERGENCE WARNING: {', '.join(succeeded)} was "
                        f"already promoted while {rem_str} was not touched."
                    )
            if not status_parts:
                status_parts.append(f"{dest} promotion failed.")
            divergence_note = "\n".join(status_parts)
            if isinstance(exc, DeployError):
                raise DeployError(
                    f"{exc.message}\n\n{divergence_note}", detail=exc.detail
                ) from exc
            if succeeded and not dry_run:
                click.secho(f"\n{divergence_note}", fg="red", bold=True, err=True)
            raise
        succeeded.append(dest)


def run_promote_dev_to_prod(
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
    resume_rollback: bool = False,
) -> None:
    """Promote dev's build to int, then prod. See `run_promote_dev_to`."""
    if not resume_rollback:
        click.secho("Promoting int first, then prod.\n", bold=True)
    _promote_sequence(
        ["int", "prod"],
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
        resume_rollback=resume_rollback,
    )


def run_promote_dev_to_int(
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
    resume_rollback: bool = False,
) -> None:
    """Promote dev's build to int. See `run_promote_dev_to`."""
    deploy = _facade()
    deploy.run_promote_dev_to(
        "int",
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
        resume_rollback=resume_rollback,
    )
