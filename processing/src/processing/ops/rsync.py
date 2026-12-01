"""Shared rsync transport, progress-bar, and streaming helpers.

Used by ``pull_data`` and ``push_data`` so both directions share the same
SSH transport flags, excludes, group-writable permissions, and tqdm progress
aggregation without cross-importing private helpers.
"""

from __future__ import annotations

import logging
import re
import subprocess
from collections import deque
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from functools import lru_cache

import click
from tqdm import tqdm

from processing.ops.ssh import PSYGENE, PSYGENE_PROXY_JUMP, PSYGENE_SSH_HOST

logger = logging.getLogger(__name__)

# rsync filters: editor/OS cruft that occasionally litters the server tree but
# is never real dataset data. Keeps a fresh local checkout clean.
EXCLUDES = ("*~", "*.swp", "*.orig", ".DS_Store", "expected_drops.yaml*")

# A transfer carrying at least one file this big gets a tqdm progress bar with
# an ETA. Below it, rsync finishes before a bar would have told you anything,
# and the per-file names it already streams are the more useful output.
PROGRESS_MIN_FILE_BYTES = 50 * 1024 * 1024

# rsync's classic `--progress` emits, per file, a run of
# "<bytes> <pct>% <rate> <eta>" updates separated by \r rather than \n.
PROGRESS_RE = re.compile(r"^\s*([\d,]+)\s+\d+%\s+\S+\s+\d+:\d\d:\d\d")
_PROGRESS_RE = PROGRESS_RE


@lru_cache(maxsize=1)
def rsync_supports_progress() -> bool:
    """Whether the local rsync understands the classic ``--progress`` flag."""
    try:
        result = subprocess.run(
            ["rsync", "--help"], capture_output=True, text=True, timeout=10
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0 and "--progress" in result.stdout


_rsync_supports_progress = rsync_supports_progress


class TransferBar:
    """One tqdm bar for a whole operation, fed by rsync's own byte counter."""

    def __init__(self, total: int, desc: str) -> None:
        self._bar = tqdm(
            total=total,
            desc=desc,
            unit="B",
            unit_scale=True,
            unit_divisor=1024,
            dynamic_ncols=True,
            leave=False,
            # disable=None auto-disables when stderr isn't a TTY, so deploy
            # logs and CI capture don't fill up with redrawn bars.
            disable=None,
        )
        self._banked = 0
        self._current = 0

    def start_file(self) -> None:
        """A new file's transfer began; bank the one that just finished."""
        self._banked += self._current
        self._current = 0

    def note_bytes(self, transferred: int) -> None:
        """rsync reported *transferred* bytes so far for the in-flight file."""
        self._current = transferred
        self._bar.n = min(self._banked + self._current, self._bar.total)
        self._bar.refresh()

    def write(self, line: str) -> None:
        """Print *line* without the bar shredding it."""
        tqdm.write(line)

    def close(self) -> None:
        # The total is an upper bound — rsync skips files already up to date —
        # so a finished run should read as done rather than stalled short.
        self._bar.n = self._bar.total
        self._bar.refresh()
        self._bar.close()


_TransferBar = TransferBar


def progress_total(
    sizes: dict[str, int],
    wanted: list[str],
) -> int | None:
    """Bytes to size a progress bar against, or None if no bar is warranted."""
    present = [sizes[rel] for rel in wanted if rel in sizes]
    if not present or max(present) < PROGRESS_MIN_FILE_BYTES:
        return None
    return sum(present)


_progress_total = progress_total


@contextmanager
def transfer_bar(
    sizes: dict[str, int],
    wanted: list[str],
    desc: str,
    *,
    supports_progress: Callable[[], bool] | None = None,
) -> Iterator[TransferBar | None]:
    """One bar for the whole operation, or None when one isn't warranted."""
    probe = rsync_supports_progress if supports_progress is None else supports_progress
    total = progress_total(sizes, wanted)
    if total is None or not probe():
        yield None
        return
    bar = TransferBar(total, desc)
    try:
        yield bar
    finally:
        bar.close()


_transfer_bar = transfer_bar


def rsync_transport(host: str) -> tuple[str, str]:
    """Return (``-e`` transport string, rsync hostname) for *host*."""
    transport = "ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20"
    if host == PSYGENE:
        return f"{transport} -J {PSYGENE_PROXY_JUMP}", PSYGENE_SSH_HOST
    return transport, host


_rsync_transport = rsync_transport


def build_rsync_cmd(
    transport: str,
    src: str,
    dst: str,
    *,
    chmod: str = "Dg+rws,Fg+rw",
    excludes: Iterable[str] = EXCLUDES,
    ignore_existing: bool = False,
    dry_run: bool = False,
    files_from: str | None = None,
) -> list[str]:
    """Build an rsync command preserving group-writable ``02775`` / ``0664`` perms."""
    cmd = [
        "rsync",
        "-a",
        "--out-format=%n",
        "--perms",
        f"--chmod={chmod}",
    ]
    if files_from is not None:
        cmd.append(f"--files-from={files_from}")
    cmd.extend(["-e", transport])
    for pat in excludes:
        cmd.extend(["--exclude", pat])
    if ignore_existing:
        cmd.append("--ignore-existing")
    if dry_run:
        cmd.append("-n")
    cmd.extend([src, dst])
    return cmd


def rsync_one(
    cmd: list[str],
    name: str,
    *,
    bar: TransferBar | None = None,
) -> int:
    """Run an rsync, streaming each transferred filename live; return the count."""
    if bar is not None:
        cmd = [*cmd, "--progress"]
    emit = bar.write if bar is not None else click.echo

    logger.debug("Running rsync for %s: %s", name, cmd)
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        bufsize=1,
        text=True,
        errors="replace",
    )
    count = 0
    tail: deque[str] = deque(maxlen=30)
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = raw.rstrip()
        if not line:
            continue
        if bar is not None:
            match = PROGRESS_RE.match(line)
            if match:
                bar.note_bytes(int(match.group(1).replace(",", "")))
                continue
        tail.append(line)
        # --out-format=%n emits one line per item; skip dirs + rsync's own
        # status lines so we count (and echo) only real files.
        if line.endswith("/") or line.startswith("rsync"):
            continue
        count += 1
        # The filename lands before that file's progress updates, so this is
        # where the previous file's bytes get banked.
        if bar is not None:
            bar.start_file()
        emit(f"        {line}")
    retcode = proc.wait()
    if retcode != 0:
        raise click.ClickException(
            f"rsync failed for '{name}':\n" + "\n".join(tail)
        )
    return count


_rsync_one = rsync_one
