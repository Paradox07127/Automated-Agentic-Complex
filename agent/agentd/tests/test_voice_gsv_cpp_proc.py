import json
import os
from pathlib import Path
import random
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from voice.providers.gsv_cpp_proc import GsvCppProcesses, GsvCppStatus  # noqa: E402
from voice.providers.local_proc import FAILED, READY, STOPPED, Supervisor, _Ended  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / "fixtures"
FAKE_SERVER = FIXTURES / "fake_gsv_server.py"
FAKE_SIDECAR = FIXTURES / "fake_text_sidecar.py"

DGPU_AND_IGPU = """ggml devices (3):
  #0  iGPU  Vulkan0     AMD Radeon(TM) Graphics  (7.6/7.8 GiB free)
  #1  GPU   Vulkan1     NVIDIA GeForce RTX 3070  (7.2/8.0 GiB free)
  --   CPU   CPU         AMD Ryzen 9 5900HX with Radeon Graphics
use --device vulkan:N (or --device N) for GPU #N, --device cpu for CPU
"""


class FakeProcesses(GsvCppProcesses):
    POLL_S = 0.05
    HEALTH_S = 0.5
    BACKOFF_S = 0.05
    SIDECAR_READY_S = 20.0
    SERVER_READY_S = 20.0

    def __init__(self, *args, idle_s=lambda: None, **kwargs):
        super().__init__(*args, idle_s=idle_s, **kwargs)

    def _server_argv(self, *args):
        return [sys.executable, "-I", str(FAKE_SERVER), "server", *args]


def alive(pid):
    if os.name == "nt":
        import ctypes
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        code = ctypes.c_ulong()
        kernel32.GetExitCodeProcess(handle, ctypes.byref(code))
        kernel32.CloseHandle(handle)
        return code.value == 259  # STILL_ACTIVE
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def gone_within(pids, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not any(alive(pid) for pid in pids):
            return True
        time.sleep(0.05)
    return False


class GsvCppProcessesTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.record = self.dir / "record.jsonl"
        self.models = self.dir / "voice-base"
        self.library = self.dir / "library"
        self.state = self.dir / "state"
        for directory in (self.models, self.library, self.state):
            directory.mkdir()

    def make(self, **env):
        procs = FakeProcesses(FAKE_SERVER, sys.executable, FAKE_SIDECAR, models_dir=self.models,
                              library_dir=self.library, state_dir=self.state,
                              env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": DGPU_AND_IGPU, **env})
        self.addCleanup(procs.close)
        return procs

    def starts(self):
        if not self.record.exists():
            return []
        return [json.loads(line) for line in self.record.read_text(encoding="utf-8").splitlines()]

    def wait_state(self, procs, state, timeout=30):
        status = procs.wait_for(lambda status: status.state == state, timeout)
        self.assertIsNotNone(status, procs.status())
        return status

    def test_starts_sidecar_and_server_and_close_ends_both(self):
        procs = self.make()
        procs.start()
        status = self.wait_state(procs, READY)
        self.assertEqual(status.device, "gpu:1")
        procs.close()
        self.assertEqual(procs.status().state, STOPPED)
        self.assertFalse(alive(status.server_pid))
        self.assertFalse(alive(status.sidecar_pid))

    def test_server_crash_restarts_both(self):
        procs = self.make()
        procs.start()
        first = self.wait_state(procs, READY)
        os.kill(first.server_pid, signal.SIGKILL if hasattr(signal, "SIGKILL") else signal.SIGTERM)
        second = procs.wait_for(lambda status: status.state == READY and status.server_pid not in
                                (None, first.server_pid), 30)
        self.assertIsNotNone(second, procs.status())
        self.assertNotEqual(second.sidecar_pid, first.sidecar_pid)
        self.assertNotEqual(second.token, first.token)
        self.assertTrue(gone_within([first.server_pid, first.sidecar_pid], 5))

    def test_crash_loop_fails_with_the_last_reason(self):
        procs = self.make(FAKE_GSV_SERVER_EXIT="1")
        procs.MAX_CRASHES = 3
        procs.start()
        status = self.wait_state(procs, FAILED)
        self.assertEqual(status.reason, "crash_loop: server_exited: 1: [gsv_server] voice load failed")
        starts = self.starts()
        self.assertEqual([start["who"] for start in starts].count("server"), 3)
        self.assertTrue(gone_within([start["pid"] for start in starts], 5))

    def test_a_sidecar_that_never_gets_ready_is_recorded_with_what_it_ended_by(self):
        script = self.dir / "sidecar.py"
        for name, warm_up, cause, errors in (
                ("its warm-up died", "raise RuntimeError('x')", "crashed",
                 [{"type": "RuntimeError", "at": ["services/gsv.cpp/sidecar.py:3:0"]}]),
                ("its warm-up hangs", "pass", "timed_out", None)):
            with self.subTest(name):
                script.write_text(f"import threading, time\ndef warm_up():\n    {warm_up}\n"
                                  "threading.Thread(target=warm_up).start()\ntime.sleep(60)\n", encoding="utf-8")
                procs = FakeProcesses(FAKE_SERVER, sys.executable, script, models_dir=self.models,
                                      library_dir=self.library, state_dir=self.state, env={})
                self.addCleanup(procs.close)
                procs.SIDECAR_READY_S = 20.0 if errors else 0.2
                with self.assertLogs("voice.providers.local_proc", "WARNING") as logs:
                    procs.start()
                    self.wait_state(procs, FAILED)
                fault = logs.records[-1].fault
                self.assertEqual((fault["stage"], fault["cause"], fault["errors"]), ("startup", cause, errors))

    def test_a_line_that_comes_while_the_processes_are_paused_is_served_afterwards_and_nothing_else_starts(self):
        procs = self.make()
        procs.start()
        first = self.wait_state(procs, READY)
        with procs.pause():
            self.assertFalse(alive(first.server_pid))
        self.assertEqual(procs.status().state, STOPPED, "no line waits")
        with procs.pause():
            procs.stream(1)
            self.assertIsNone(procs.wait_for(lambda status: status.state != STOPPED, 0.3))
        self.wait_state(procs, READY)
        procs.stream(-1)

    def test_a_line_that_begins_while_the_idle_stop_is_told_is_served(self):
        class Engine(Supervisor):
            POLL_S = 0.01

            def _run(self, procs, ready_at):
                self._watch(procs, ready_at, "http://engine")
        engine = Engine(self.dir / "engine", GsvCppStatus(STOPPED, None, None, None, None, None, None), lambda: 0.05)
        self.addCleanup(engine.close)
        telling = threading.Event()
        engine.on_idle = lambda: (telling.set(), time.sleep(0.03))
        engine.start()
        self.assertTrue(telling.wait(5))
        engine.stream(1)
        self.wait_state(engine, READY, 5)
        engine.stream(-1)

    def test_lines_pauses_and_idle_times_in_any_order_leave_the_engine_as_the_rule_says(self):
        running, most, wrong = [], [], []

        class Engine(Supervisor):
            POLL_S = BACKOFF_S = 0.001

            def _run(self, procs, ready_at):
                running.append(self)
                most.append(len(running))
                try:
                    self._wait(random.random() * 0.004)
                    if random.random() < 0.1:
                        raise _Ended("crashed")
                    self._watch(procs, ready_at, "http://engine")
                finally:
                    time.sleep(random.random() * 0.002)  # an exit takes time
                    running.remove(self)
        idle = [0.005]
        engine = Engine(self.dir / "engine", GsvCppStatus(STOPPED, None, None, None, None, None, None), lambda: idle[0])
        self.addCleanup(engine.close)

        def act(seed):
            rng = random.Random(seed)
            for _ in range(60):
                act = rng.choice(("line", "line", "start", "pause"))
                if act == "start":
                    engine.start()
                elif act == "pause":
                    with engine.pause():
                        if running:
                            wrong.append("ran in a pause")
                        time.sleep(rng.random() * 0.002)
                else:
                    engine.stream(1)
                    if engine.wait_for(lambda status: status.state in (READY, FAILED), 20) is None:
                        wrong.append("a line waited for ever")
                    engine.stream(-1)
                time.sleep(rng.random() * 0.004)
        threads = [threading.Thread(target=act, args=(seed,)) for seed in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(60)
        self.assertEqual((wrong, max(most)), ([], 1))
        self.wait_state(engine, STOPPED, 5)
        idle[0] = None
        engine.stream(1)
        self.wait_state(engine, READY, 5)

    def test_a_server_that_hangs_on_every_run_reaches_failed_even_past_stable_uptime(self):
        class Hanging(Supervisor):
            NAME = "hanging"
            POLL_S = BACKOFF_S = 0.01
            STABLE_S = 0.05
            MAX_CRASHES = 3

            def __init__(self, root):
                super().__init__(root, GsvCppStatus(STOPPED, None, None, None, None, None, None), lambda: None)
                self.runs = 0

            def engine(self):
                return {}

            def _run(self, procs, ready_at):
                self.runs += 1
                self._proc = SimpleNamespace(pid=self.runs, out_path=self.root / "missing.out", out_start=0,
                                             began=time.monotonic())
                self._watch(procs, ready_at, f"http://run-{self.runs}")

        engine = Hanging(self.dir / "hanging")
        self.addCleanup(engine.close)
        engine.start()
        for run in range(engine.MAX_CRASHES + 1):
            status = self.wait_state(engine, READY, 5)
            engine.heard = run == 1  # the run that gave audio starts the count again
            time.sleep(engine.STABLE_S + 0.05)
            engine.restart(status.url)
            self.assertIsNotNone(engine.wait_for(lambda s, url=status.url: s.url != url, 5))
        status = engine.wait_for(lambda s: s.state == FAILED or engine.runs > engine.MAX_CRASHES + 1, 5)
        self.assertIsNotNone(status)
        self.assertEqual((status.state, status.reason, engine.runs),
                         (FAILED, "crash_loop: server_unresponsive", engine.MAX_CRASHES + 1))

    def test_failure_reporting_and_thread_cleanup_survive_unreadable_engine_metadata(self):
        class BrokenMeta(Supervisor):
            NAME = "broken"
            POLL_S = BACKOFF_S = 0.01

            def __init__(self, root):
                super().__init__(root, GsvCppStatus(STOPPED, None, None, None, None, None, None), lambda: None)

            def engine(self):
                raise PermissionError("installed.json")

            def _run(self, procs, ready_at):
                raise _Ended("server_exited: 1", final=True, stage="running", cause="crashed")

        engine = BrokenMeta(self.dir / "broken")
        self.addCleanup(lambda: engine.close() if engine._thread is None or engine._thread.is_alive() else None)
        engine._proc = SimpleNamespace(pid=1, out_path=self.dir / "missing.out", out_start=0, began=time.monotonic())
        with self.assertLogs("voice.providers.local_proc", "WARNING") as logs:
            engine.failed()
        self.assertEqual(logs.records[-1].fault["engine"], {})
        with engine._cond:
            engine.start()
            thread = engine._thread
        self.assertIsNotNone(thread)
        thread.join(5)
        self.assertFalse(thread.is_alive())
        self.assertEqual((engine.status().state, engine.status().reason, engine._thread),
                         (FAILED, "server_exited: 1", None))
        engine.close()

        # Even if an unexpected error escapes _supervise outside _run, _thread clears so close() never hangs.
        class Escaping(BrokenMeta):
            def __init__(self, root):
                super().__init__(root)
                self._fail_held = False

            def held(self):
                if self._fail_held:
                    raise RuntimeError("boom")
                return False

            def _run(self, procs, ready_at):
                self._fail_held = True
                raise _Ended("server_exited: 1", final=True)

        escaping = Escaping(self.dir / "escaping")
        self.addCleanup(lambda: escaping.close() if escaping._thread is None or escaping._thread.is_alive() else None)
        caught = []
        with mock.patch.object(threading, "excepthook", caught.append), \
                self.assertLogs("voice.providers.local_proc", "ERROR"):
            with escaping._cond:
                escaping.start()
                thread = escaping._thread
            self.assertIsNotNone(thread)
            thread.join(5)
        self.assertEqual(len(caught), 1)
        self.assertFalse(thread.is_alive())
        self.assertIsNone(escaping._thread)
        self.assertEqual(escaping.status().state, FAILED)
        escaping.close()

    def test_both_exit_when_agentd_dies(self):
        # A stand-in agentd starts both, reports their pids and dies without stopping them.
        code = (
            "import json, os, sys\n"
            f"sys.path.insert(0, {str(AGENTD)!r}); sys.path.insert(0, {str(Path(__file__).resolve().parent)!r})\n"
            "from test_voice_gsv_cpp_proc import FakeProcesses, READY\n"
            "procs = FakeProcesses(*sys.argv[1:4], models_dir=sys.argv[4], library_dir=sys.argv[5],\n"
            "                      state_dir=sys.argv[6], env={})\n"
            "procs.start()\n"
            "status = procs.wait_for(lambda status: status.state in (READY, 'failed'), 30)\n"
            "print(json.dumps([status.state, status.server_pid, status.sidecar_pid]), flush=True)\n"
            "os._exit(0)\n")
        done = subprocess.run([sys.executable, "-I", "-c", code, str(FAKE_SERVER), sys.executable, str(FAKE_SIDECAR),
                               str(self.models), str(self.library), str(self.state)],
                              capture_output=True, encoding="utf-8", timeout=60)
        state, server_pid, sidecar_pid = json.loads(done.stdout.strip().splitlines()[-1])
        self.assertEqual(state, READY, done.stderr)
        self.assertTrue(gone_within([server_pid, sidecar_pid], 10))
