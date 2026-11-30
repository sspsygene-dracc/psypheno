import io
import os
import stat
import subprocess
import threading
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Callable, ClassVar, cast
from unittest.mock import patch

from processing import run_llm_search


class FakePopen:
    handler: ClassVar[Callable[[int, Any], None] | None] = None
    handler_lock: ClassVar[threading.Lock] = threading.Lock()
    sigints_sent: ClassVar[bool] = False
    sigints_sent_lock: ClassVar[threading.Lock] = threading.Lock()
    kill_count: ClassVar[int] = 0
    kill_count_lock: ClassVar[threading.Lock] = threading.Lock()

    def __init__(self, *args: Any, **kwargs: Any):
        self.returncode: int | None = None
        self.killed = False
        self.stdout = kwargs.get("stdout")
        self.stderr = kwargs.get("stderr")

    @classmethod
    def reset(cls):
        with cls.handler_lock:
            cls.handler = None
        with cls.sigints_sent_lock:
            cls.sigints_sent = False
        with cls.kill_count_lock:
            cls.kill_count = 0

    @classmethod
    def set_handler(cls, handler: Callable[[int, Any], None] | None) -> None:
        with cls.handler_lock:
            cls.handler = handler

    def communicate(self, timeout: float | None = None) -> tuple[str, str]:
        self._emit_double_sigint_once()
        start = time.time()
        while not self.killed:
            if timeout is not None and (time.time() - start) > timeout:
                raise TimeoutError("fake process timed out")
            time.sleep(0.01)
        return ("", "killed by test")

    def _emit_double_sigint_once(self):
        with FakePopen.sigints_sent_lock:
            if FakePopen.sigints_sent:
                return
            FakePopen.sigints_sent = True
        with FakePopen.handler_lock:
            handler = FakePopen.handler
        if handler is None or not callable(handler):
            return
        # pylint: disable=not-callable
        handler(2, None)
        # pylint: disable=not-callable
        handler(2, None)

    def poll(self):
        return self.returncode

    def kill(self):
        with FakePopen.kill_count_lock:
            FakePopen.kill_count += 1
        self.killed = True
        self.returncode = -9


class ImmediateSuccessPopen:
    spawn_count: ClassVar[int] = 0
    spawn_count_lock: ClassVar[threading.Lock] = threading.Lock()

    def __init__(self, *args: Any, **kwargs: Any):
        with self.spawn_count_lock:
            type(self).spawn_count += 1
        self.returncode: int | None = 0
        self.pid = 99999

    @classmethod
    def reset(cls) -> None:
        with cls.spawn_count_lock:
            cls.spawn_count = 0

    def communicate(self, timeout: float | None = None) -> tuple[str, str]:
        _ = timeout
        return ("ok", "")

    def poll(self) -> int | None:
        return self.returncode

    def kill(self) -> None:
        self.returncode = -9


class CtrlCPipelineIntegrationTest(unittest.TestCase):
    def test_second_ctrl_c_aborts_and_kills_running_agents(self):
        FakePopen.reset()
        jobs = [
            {"symbol": "GENE1", "mode": "new"},
            {"symbol": "GENE2", "mode": "new"},
        ]

        with TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            fake_settings = tmp / "settings.json"
            fake_settings.write_text("{}")
            fake_db = tmp / "sspsygene.db"
            fake_db.write_text("")
            logs_dir = tmp / "logs"
            results_dir = tmp / "results"

            old_signal = object()

            def fake_signal(_sig: int, handler: Any):
                if callable(handler):
                    FakePopen.set_handler(cast(Callable[[int, Any], None], handler))
                else:
                    FakePopen.set_handler(None)
                return old_signal

            def fake_build_prompt_for_job(
                _job: dict[str, Any], _symbol_to_id: dict[str, int] | None = None
            ) -> tuple[str, None]:
                return ("fake prompt", None)

            stdout_buffer = io.StringIO()
            with (
                patch.object(run_llm_search, "SETTINGS_FILE", fake_settings),
                patch.object(run_llm_search, "LOGS_DIR", logs_dir),
                patch.object(run_llm_search, "GENE_RESULTS_DIR", results_dir),
                patch.object(run_llm_search, "load_jobs", return_value=jobs),
                patch.object(
                    run_llm_search,
                    "get_sspsygene_config",
                    return_value=type("Cfg", (), {"out_db": fake_db})(),
                ),
                patch.object(
                    run_llm_search,
                    "_load_symbol_to_central_gene_id",
                    return_value={"GENE1": 1, "GENE2": 2},
                ),
                patch.object(
                    run_llm_search,
                    "build_prompt_for_job",
                    side_effect=fake_build_prompt_for_job,
                ),
                patch.object(run_llm_search.subprocess, "Popen", FakePopen),
                patch.object(
                    run_llm_search.signal, "getsignal", return_value=old_signal
                ),
                patch.object(run_llm_search.signal, "signal", side_effect=fake_signal),
                redirect_stdout(stdout_buffer),
            ):
                rc = run_llm_search.run_pipeline(
                    yaml_file="unused.yaml",
                    max_workers=2,
                    timeout=5,
                )

            output = stdout_buffer.getvalue()
            self.assertEqual(rc, 130)
            self.assertIn("Ctrl-C received. Press Ctrl-C again", output)
            self.assertIn("Second Ctrl-C received. Aborting run", output)
            self.assertGreaterEqual(FakePopen.kill_count, 1)

    def test_run_pipeline_resolves_ids_from_symbol_and_skips_unknown(self):
        ImmediateSuccessPopen.reset()
        jobs = [
            {"symbol": "GENE1", "mode": "new"},
            {"symbol": "MISSING", "mode": "new"},
        ]

        with TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            fake_settings = tmp / "settings.json"
            fake_settings.write_text("{}")
            fake_db = tmp / "sspsygene.db"
            fake_db.write_text("")
            logs_dir = tmp / "logs"
            results_dir = tmp / "results"
            fake_config = type("Cfg", (), {"out_db": fake_db})()

            stdout_buffer = io.StringIO()
            with (
                patch.object(run_llm_search, "SETTINGS_FILE", fake_settings),
                patch.object(run_llm_search, "LOGS_DIR", logs_dir),
                patch.object(run_llm_search, "GENE_RESULTS_DIR", results_dir),
                patch.object(run_llm_search, "load_jobs", return_value=jobs),
                patch.object(
                    run_llm_search,
                    "get_sspsygene_config",
                    return_value=fake_config,
                ),
                patch.object(
                    run_llm_search,
                    "_load_symbol_to_central_gene_id",
                    return_value={"GENE1": 42},
                ),
                patch.object(run_llm_search.signal, "getsignal", return_value=object()),
                patch.object(run_llm_search.signal, "signal", return_value=object()),
                patch.object(run_llm_search.subprocess, "Popen", ImmediateSuccessPopen),
                redirect_stdout(stdout_buffer),
            ):
                rc = run_llm_search.run_pipeline(
                    yaml_file="unused.yaml",
                    max_workers=1,
                    timeout=5,
                )

            output = stdout_buffer.getvalue()
            self.assertEqual(rc, 0)
            self.assertIn("[QUEUE] GENE1", output)
            self.assertIn("[SKIP] MISSING", output)
            self.assertIn("symbol not found in central_gene table", output)
            self.assertEqual(ImmediateSuccessPopen.spawn_count, 1)

    def test_builtins_print_is_not_monkey_patched(self) -> None:
        self.assertFalse(hasattr(run_llm_search, "print"))

    def test_resolve_gene_results_dir_honors_env_var_dynamically(self) -> None:
        with TemporaryDirectory() as tmpdir:
            custom = Path(tmpdir) / "custom_sspsygene_data"
            with patch.dict("os.environ", {"SSPSYGENE_DATA_DIR": str(custom)}):
                self.assertEqual(
                    run_llm_search._resolve_gene_results_dir(),
                    custom / "llm_gene_results",
                )

    def test_rejects_path_traversal_and_unsafe_symbols(self) -> None:
        with TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            for bad_symbol in ("../evil", "a/b", "", ".hidden", 123):
                yaml_path = tmp / "jobs.yaml"
                yaml_path.write_text(
                    f"jobs:\n  - symbol: {bad_symbol!r}\n    mode: new\n"
                )
                with self.assertRaises(ValueError):
                    run_llm_search.load_jobs(str(yaml_path))
                with self.assertRaises(ValueError):
                    run_llm_search.build_prompt_for_job(
                        {"symbol": bad_symbol, "mode": "new"},
                        {},
                    )
                with self.assertRaises(ValueError):
                    run_llm_search.run_agent(
                        bad_symbol,  # type: ignore[arg-type]
                        "prompt",
                        "sonnet",
                        "1.00",
                        5,
                        threading.Semaphore(1),
                        threading.Event(),
                        {},
                        threading.Lock(),
                    )

    def test_logs_and_summary_are_group_writable_under_restrictive_umask(self) -> None:
        ImmediateSuccessPopen.reset()
        jobs = [{"symbol": "GENE1", "mode": "new"}]

        with TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            fake_settings = tmp / "settings.json"
            fake_settings.write_text("{}")
            fake_db = tmp / "sspsygene.db"
            fake_db.write_text("")
            logs_dir = tmp / "logs"
            results_dir = tmp / "results"
            fake_config = type("Cfg", (), {"out_db": fake_db})()

            old_umask = os.umask(0o022)
            try:
                with (
                    patch.object(run_llm_search, "SETTINGS_FILE", fake_settings),
                    patch.object(run_llm_search, "LOGS_DIR", logs_dir),
                    patch.object(run_llm_search, "GENE_RESULTS_DIR", results_dir),
                    patch.object(run_llm_search, "load_jobs", return_value=jobs),
                    patch.object(
                        run_llm_search,
                        "get_sspsygene_config",
                        return_value=fake_config,
                    ),
                    patch.object(
                        run_llm_search,
                        "_load_symbol_to_central_gene_id",
                        return_value={"GENE1": 42},
                    ),
                    patch.object(run_llm_search.signal, "getsignal", return_value=object()),
                    patch.object(run_llm_search.signal, "signal", return_value=object()),
                    patch.object(run_llm_search.subprocess, "Popen", ImmediateSuccessPopen),
                    redirect_stdout(io.StringIO()),
                ):
                    rc = run_llm_search.run_pipeline(
                        yaml_file="unused.yaml",
                        max_workers=1,
                        timeout=5,
                    )

                self.assertEqual(rc, 0)
                self.assertEqual(stat.S_IMODE(logs_dir.stat().st_mode), 0o2775)
                self.assertEqual(stat.S_IMODE(results_dir.stat().st_mode), 0o2775)
                self.assertEqual(
                    stat.S_IMODE((logs_dir / "GENE1.log").stat().st_mode), 0o664
                )
                self.assertEqual(
                    stat.S_IMODE((logs_dir / "llm_search_summary.json").stat().st_mode),
                    0o664,
                )

                # Timeout and error branches also chmod their log file to 0o664.
                class _TimeoutPopen:
                    def __init__(self, *args: Any, **kwargs: Any) -> None:
                        self.pid = 99998
                        self._killed = False

                    def communicate(self, timeout: float | None = None) -> tuple[str, str]:
                        if not self._killed:
                            raise subprocess.TimeoutExpired(cmd="claude", timeout=timeout or 1)
                        return ("", "")

                    def kill(self) -> None:
                        self._killed = True

                with (
                    patch.object(run_llm_search, "LOGS_DIR", logs_dir),
                    patch.object(run_llm_search.subprocess, "Popen", _TimeoutPopen),
                    redirect_stdout(io.StringIO()),
                ):
                    res_to = run_llm_search.run_agent(
                        "GENETO",
                        "prompt",
                        "sonnet",
                        "1.00",
                        1,
                        threading.Semaphore(1),
                        threading.Event(),
                        {},
                        threading.Lock(),
                    )
                self.assertEqual(res_to["status"], "TIMEOUT")
                self.assertEqual(
                    stat.S_IMODE((logs_dir / "GENETO.log").stat().st_mode), 0o664
                )

                with (
                    patch.object(run_llm_search, "LOGS_DIR", logs_dir),
                    patch.object(
                        run_llm_search.subprocess,
                        "Popen",
                        side_effect=RuntimeError("boom"),
                    ),
                    redirect_stdout(io.StringIO()),
                ):
                    res_err = run_llm_search.run_agent(
                        "GENEERR",
                        "prompt",
                        "sonnet",
                        "1.00",
                        1,
                        threading.Semaphore(1),
                        threading.Event(),
                        {},
                        threading.Lock(),
                    )
                self.assertEqual(res_err["status"], "ERROR")
                self.assertEqual(
                    stat.S_IMODE((logs_dir / "GENEERR.log").stat().st_mode), 0o664
                )
            finally:
                os.umask(old_umask)


if __name__ == "__main__":
    unittest.main()
