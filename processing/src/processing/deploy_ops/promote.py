"""Promote dev -> int / prod (subset + copy built DB files, no rebuild)."""

from __future__ import annotations

import json
import shlex
import subprocess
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
) -> str:
    """Undo step 4's swap from the `.prev` backups; return what happened."""
    deploy = _facade()
    click.secho(f"  !! {reason} — rolling {destination} back", fg="red")
    restore_parts = [
        f"if [ -e {shlex.quote(dst + '.prev')} ]; then "
        f"mv -f {shlex.quote(dst + '.prev')} {shlex.quote(dst)}; "
        f"else rm -f {shlex.quote(dst)}; fi"
        for _, dst, _ in pairs
    ]
    if exports_dir is not None:
        q_exp = shlex.quote(exports_dir)
        q_prev = shlex.quote(exports_dir + ".prev")
        if exports_swapped:
            restore_parts.append(
                f"if [ -e {q_prev} ]; then "
                f"rm -rf {q_exp} && mv -f {q_prev} {q_exp}; "
                f"else rm -rf {q_exp}; fi"
            )
        else:
            restore_parts.append(
                f"if [ -e {q_prev} ]; then "
                f"rm -rf {q_exp} && mv -f {q_prev} {q_exp}; "
                f"fi"
            )
    restore_lines = "\n".join(restore_parts)
    try:
        deploy._run_promote(
            local,
            "set -e\n" + restore_lines,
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
    click.secho(
        f"Promote dev → {destination} (subset + copy built DB files, "
        f"running {where})",
        bold=True,
    )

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
    if copy_meta:
        pairs.append((src_meta, dst_meta, "meta DB"))
    if copy_overview:
        pairs.append((src_overview, dst_overview, "overview DB"))

    copy_lines = "\n".join(
        f"cp -f {shlex.quote(src)} {shlex.quote(dst + '.new')}\n"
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
        f"{shlex.quote(subset_exports)} {shlex.quote(dst_exports + '.new')}"
    )
    deploy._run_promote(
        is_local,
        stage_exports_cmd,
        desc=f"stage exports → {destination} exports.new",
        timeout=LOAD_DB_TIMEOUT,
    )
    click.echo(f"  -> staged exports at {dst_exports}.new")

    # ── 4. Verify the staged files, then swap DBs and exports back-to-back ───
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
        exports_dir=dst_exports + ".new",
    )
    backup_lines = "\n".join(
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
        f"if [ -L {q_exp} ]; then "
        f"echo {shlex.quote(f'Refusing to swap over symlinked exports dir: {dst_exports}')} >&2; "
        f"exit 1; fi\n"
        f"rm -rf {q_exp_prev}\n"
        f"if [ -e {q_exp} ]; then mv -f {q_exp} {q_exp_prev}; fi\n"
        f"if ! mv -f {q_exp_new} {q_exp}; then\n"
        f"  if [ -e {q_exp_prev} ] && [ ! -e {q_exp} ]; then mv -f {q_exp_prev} {q_exp}; fi\n"
        f"  exit 1\n"
        f"fi"
    )
    try:
        deploy._run_promote(
            is_local,
            "set -e\n" + backup_lines,
            desc=f"back up existing {destination} DB(s)",
            timeout=LOAD_DB_TIMEOUT,
        )
    except DeployError:
        cleanup_prev_lines = "\n".join(
            f"rm -f {shlex.quote(dst + '.prev')}" for _, dst, _ in pairs
        )
        deploy._run_promote(
            is_local,
            cleanup_prev_lines,
            desc=f"clean up partial .prev backups in {destination}",
            timeout=LOAD_DB_TIMEOUT,
            check=False,
        )
        raise

    try:
        deploy._run_promote(
            is_local,
            "set -e\n" + swap_lines + "\n" + exports_swap_lines,
            desc=f"atomic mv swap into {destination}",
            timeout=LOAD_DB_TIMEOUT,
        )
    except DeployError as e:
        rolled_back = _rollback_swap(
            is_local,
            pairs,
            destination,
            exports_dir=dst_exports,
            exports_swapped=False,
            reason="swap failed",
        )
        raise DeployError(
            f"{e.message}\n\n{rolled_back}", detail=e.detail
        ) from e
    for _, _, lbl in pairs:
        click.echo(f"  -> swapped {lbl} into {destination}")
    click.echo(f"  -> swapped exports into {destination}")

    # ── 5. Verify the target after the swap ──────────────────────────────────
    click.secho(f"\n[5/5] Verifying {destination}", bold=True)
    try:
        deploy._verify_promoted(
            is_local,
            dst_main,
            destination,
            expected,
            exports_dir=dst_exports,
        )
    except DeployError as e:
        rolled_back = _rollback_swap(
            is_local, pairs, destination, exports_dir=dst_exports
        )
        raise DeployError(
            f"{e.message}\n\n{rolled_back}", detail=e.detail
        ) from e
    deploy._run_promote(
        is_local,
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


def run_promote_dev_to_prod(
    *,
    include_meta_analysis: bool = True,
    local: bool | None = None,
    dry_run: bool = False,
) -> None:
    """Promote dev's build to int, then prod. See `run_promote_dev_to`."""
    deploy = _facade()
    click.secho("Promoting int first, then prod.\n", bold=True)
    try:
        deploy.run_promote_dev_to(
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
    deploy.run_promote_dev_to(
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
    deploy = _facade()
    deploy.run_promote_dev_to(
        "int",
        include_meta_analysis=include_meta_analysis,
        local=local,
        dry_run=dry_run,
    )
