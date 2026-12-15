import http.client
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from voice.providers import gsv_cpp_proc  # noqa: E402
from voice.providers.gsv_cpp_proc import (FAILED, READY, STOPPED, GsvCppProcesses, VoiceSpeed, choose_device,  # noqa: E402
                                          slow_device)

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


class ChooseDeviceTest(unittest.TestCase):
    def test_table(self):
        cases = [
            # The benchmark host: a plain --device vulkan takes the iGPU at #0.
            (DGPU_AND_IGPU, "gpu:1"),
            ("ggml devices (2):\n"
             "  #0  iGPU  Vulkan0     Intel(R) UHD Graphics 770  (3.9/3.9 GiB free)\n"
             "  --   CPU   CPU         Intel(R) Core(TM) i7\n", "gpu:0"),
            ("ggml devices (1):\n  --   CPU   CPU         Intel(R) Core(TM) i7\n", "cpu"),
            # Two discrete GPUs: the one with more memory.
            ("  #0  GPU   Vulkan0     NVIDIA GeForce GTX 1650  (3.5/4.0 GiB free)\n"
             "  #1  GPU   Vulkan1     NVIDIA GeForce RTX 4090  (22.0/24.0 GiB free)\n", "gpu:1"),
            # Apple silicon's Metal device, whichever type ggml reports for it.
            ("  #0  GPU   MTL0        Apple M2 Max  (21.3/21.3 GiB free)\n  --   CPU   BLAS        Accelerate\n",
             "gpu:0"),
            ("  #0  iGPU  MTL0        Apple M2  (10.7/10.7 GiB free)\n", "gpu:0"),
            ("", "cpu"),
            ("gsv_server: error while loading shared libraries\n", "cpu"),
        ]
        for listing, device in cases:
            with self.subTest(listing=listing):
                self.assertEqual(choose_device(listing), device)


AMD_IGPU = "  #0  iGPU  Vulkan0     AMD Radeon(TM) Graphics  (7.6/7.8 GiB free)\n  --   CPU   CPU         AMD Ryzen 7\n"


class SlowDeviceTest(unittest.TestCase):
    def test_table(self):
        cases = [
            (DGPU_AND_IGPU, False),
            ("  #0  GPU   MTL0        Apple M5 Max  (28.1/28.1 GiB free)\n  --   CPU   BLAS        Accelerate\n", False),
            ("  #0  iGPU  MTL0        Apple M2  (10.7/10.7 GiB free)\n", False),
            (AMD_IGPU, True),
            ("  #0  iGPU  Vulkan0     Intel(R) UHD Graphics 770  (3.9/3.9 GiB free)\n", True),
            ("  #0  GPU   Vulkan0     AMD Radeon RX 7900 XTX  (23.5/24.0 GiB free)\n", True),
            ("  #0  GPU   Vulkan0     Intel(R) Arc(TM) A770 Graphics  (15.5/16.0 GiB free)\n", True),
            # The NVIDIA card is the smaller one: the larger AMD card is the one gsv_server runs on.
            ("  #0  GPU   Vulkan0     NVIDIA GeForce GTX 1650  (3.5/4.0 GiB free)\n"
             "  #1  GPU   Vulkan1     AMD Radeon RX 6800  (15.5/16.0 GiB free)\n", True),
            ("ggml devices (1):\n  --   CPU   CPU         Intel(R) Core(TM) i7\n", True),
            ("", True),
        ]
        for listing, slow in cases:
            with self.subTest(listing=listing):
                self.assertEqual(slow_device(listing), slow)


class FakeSpeed(VoiceSpeed):
    def __init__(self, *args, env, **kwargs):
        super().__init__(*args, **kwargs)
        self.env = env

    def _argv(self, *args):
        return [sys.executable, "-I", str(FAKE_SERVER), "server", *args]

    def _environment(self):
        return {**super()._environment(), **self.env}


class FakeRecordTest(unittest.TestCase):
    def test_records_appended_by_processes_at_once_each_stay_one_whole_line(self):
        """The sidecar, the device listing and gsv_server record into one file at the same time."""
        with tempfile.TemporaryDirectory() as tmp:
            record = Path(tmp) / "record.jsonl"
            script = ("import sys; sys.path.insert(0, sys.argv[1]); import fake_gsv_server as f; "
                      "[f.record('who', n=n, pad='x' * 200) for n in range(300)]")
            procs = [subprocess.Popen([sys.executable, "-I", "-c", script, str(FIXTURES)],
                                      env={**os.environ, "FAKE_GSV_RECORD": str(record)}) for _ in range(6)]
            for proc in procs:
                self.assertEqual(proc.wait(timeout=60), 0)
            lines = record.read_text(encoding="utf-8").splitlines()
            self.assertEqual(len([json.loads(line) for line in lines]), 1800)


class VoiceSpeedTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.record = self.dir / "record.jsonl"

    def listings(self):
        if not self.record.exists():
            return 0
        return [json.loads(line)["who"] for line in self.record.read_text(encoding="utf-8").splitlines()].count(
            "list-devices")

    def make(self, devices):
        return FakeSpeed(FAKE_SERVER, self.dir / "state",
                         env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": devices})

    def test_lists_once_at_the_first_ask_that_may_list(self):
        speed = self.make(AMD_IGPU)
        self.assertIsNone(speed.slow())
        self.assertEqual(self.listings(), 0)
        self.assertIs(speed.slow(list_now=True), True)
        self.assertIs(speed.slow(list_now=True), True)
        self.assertIs(speed.slow(), True)
        self.assertEqual(self.listings(), 1)

    def test_a_discrete_nvidia_gpu_is_not_slow(self):
        self.assertIs(self.make(DGPU_AND_IGPU).slow(list_now=True), False)

    def test_an_unstartable_server_leaves_it_unknown(self):
        speed = self.make(AMD_IGPU)
        speed._argv = lambda *args: [str(self.dir / "missing-gsv_server"), *args]
        self.assertIsNone(speed.slow(list_now=True))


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
        self.addCleanup(procs.stop)
        return procs

    def starts(self):
        if not self.record.exists():
            return []
        return [json.loads(line) for line in self.record.read_text(encoding="utf-8").splitlines()]

    def started(self, who):
        """The record of the one start of who."""
        [start] = [start for start in self.starts() if start["who"] == who]
        return start

    def whos(self):
        """Who started, sorted: the sidecar, the device listing and gsv_server start side by side."""
        return sorted(start["who"] for start in self.starts())

    def wait_state(self, procs, state, timeout=30):
        status = procs.wait_for(lambda status: status.state == state, timeout)
        self.assertIsNotNone(status, procs.status())
        return status

    def test_starts_sidecar_and_server_and_stop_ends_both(self):
        procs = self.make()
        procs.start()
        status = self.wait_state(procs, READY)
        self.assertEqual(status.device, "gpu:1")
        self.assertEqual(self.whos(), ["list-devices", "server", "sidecar"])
        sidecar, server = self.started("sidecar"), self.started("server")
        self.assertEqual((sidecar["pid"], server["pid"]), (status.sidecar_pid, status.server_pid))
        flags = server["argv"]

        def values(flag):
            return [flags[i + 1] for i, value in enumerate(flags) if value == flag]
        sidecar_port = sidecar["argv"][sidecar["argv"].index("--port") + 1]
        self.assertEqual(values("--sidecar"), [f"127.0.0.1:{sidecar_port}"])
        self.assertEqual(values("--token"), [status.token])
        self.assertEqual(values("--device"), ["gpu:1"])
        self.assertEqual(values("--models"), [str(self.models)])
        self.assertEqual(values("--allow-path"), [str(self.models), str(self.library)])
        self.assertEqual(values("--log-dir"), [str(self.state / "gsv_cpp" / "logs")])
        self.assertEqual(values("--parent-pid"), [str(os.getpid())])
        self.assertEqual(sidecar["argv"][sidecar["argv"].index("--parent-pid") + 1], str(os.getpid()))
        self.assertEqual(status.url, f"http://127.0.0.1:{values('--port')[0]}")
        conn = http.client.HTTPConnection("127.0.0.1", int(values("--port")[0]), timeout=5)
        conn.request("GET", "/health")
        self.assertEqual(json.loads(conn.getresponse().read())["engine"], "ready")
        conn.close()

        procs.stop()
        self.assertEqual(procs.status().state, STOPPED)
        self.assertFalse(alive(status.server_pid))
        self.assertFalse(alive(status.sidecar_pid))

    def test_the_sidecar_starts_while_the_devices_are_listed(self):
        procs = self.make(FAKE_GSV_LIST_S="1")
        procs.start()
        self.wait_state(procs, READY)
        self.assertLess(self.started("sidecar")["at"], self.started("list-devices")["at"],
                        "started before the listing ended")

    def test_processes_made_again_for_the_same_state_dir_do_not_list_the_devices_again(self):
        first = self.make()
        first.start()
        self.wait_state(first, READY)
        first.stop()
        second = self.make()
        second.start()
        self.assertEqual(self.wait_state(second, READY).device, "gpu:1")
        self.assertEqual(self.whos(), ["list-devices", "server", "server", "sidecar", "sidecar"])

    def test_sidecar_never_ready_fails_and_ends_the_server_started_beside_it(self):
        procs = self.make(FAKE_GSV_SIDECAR_NEVER_READY="1")
        procs.SIDECAR_READY_S = 1.0
        procs.start()
        status = self.wait_state(procs, FAILED)
        self.assertTrue(status.reason.startswith("sidecar_not_ready"), status.reason)
        self.assertEqual(self.whos(), ["list-devices", "server", "sidecar"], "gsv_server does not wait for the sidecar")
        self.assertTrue(gone_within([self.started("sidecar")["pid"], self.started("server")["pid"]], 5))

    def test_a_dead_sidecar_warm_up_fails_at_once_with_its_exception(self):
        procs = self.make(FAKE_GSV_SIDECAR_WARM_FAIL="1")
        started = time.monotonic()
        procs.start()
        status = self.wait_state(procs, FAILED)
        self.assertLess(time.monotonic() - started, 5, "not after SIDECAR_READY_S")
        self.assertEqual(status.reason, "sidecar_not_ready: ModuleNotFoundError: No module named 'cn2an'")
        # gsv_server may be ended before it records its start.
        self.assertTrue(gone_within([start["pid"] for start in self.starts()], 5))

        # The next line's start() runs both again and fails as fast.
        started = time.monotonic()
        procs.start()
        status = self.wait_state(procs, FAILED)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(status.reason, "sidecar_not_ready: ModuleNotFoundError: No module named 'cn2an'")

    def test_a_traceback_an_earlier_run_logged_does_not_fail_the_next(self):
        failing = self.make(FAKE_GSV_SIDECAR_WARM_FAIL="1")
        failing.start()
        self.wait_state(failing, FAILED)
        mended = self.make()
        mended.start()
        self.wait_state(mended, READY)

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
        self.assertEqual(self.whos(), ["list-devices", "server", "server", "sidecar", "sidecar"])

    def test_no_status_is_ready_without_a_url_through_a_crash_and_a_stop(self):
        procs = self.make()
        published, publish = [], procs._set

        def recording(**fields):
            with procs._cond:
                publish(**fields)
                published.append(procs.status())
        procs._set = recording
        procs.start()
        first = self.wait_state(procs, READY)
        os.kill(first.server_pid, signal.SIGKILL if hasattr(signal, "SIGKILL") else signal.SIGTERM)
        self.assertIsNotNone(procs.wait_for(lambda status: status.state == READY and status.server_pid not in
                                            (None, first.server_pid), 30), procs.status())
        procs.stop()
        self.assertEqual([status for status in published if status.state == READY and status.url is None], [])

    def test_crash_loop_fails_with_the_last_reason(self):
        procs = self.make(FAKE_GSV_SERVER_EXIT="1")
        procs.MAX_CRASHES = 3
        procs.start()
        status = self.wait_state(procs, FAILED)
        self.assertEqual(status.reason, "crash_loop: server_exited: 1: [gsv_server] voice load failed")
        starts = self.starts()
        self.assertEqual([start["who"] for start in starts].count("server"), 3)
        self.assertEqual([start["who"] for start in starts].count("list-devices"), 1)
        self.assertTrue(gone_within([start["pid"] for start in starts], 5))

    def test_unstartable_server_fails(self):
        procs = self.make()
        procs._server_argv = lambda *args: [str(self.dir / "missing-gsv_server"), *args]
        procs.start()
        status = self.wait_state(procs, FAILED)
        self.assertEqual(status.reason, "server_unavailable: FileNotFoundError")

    def test_relative_paths_name_the_same_files_from_the_work_directory(self):
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.dir)
        # Copied under the work directory: on Windows the fixtures may be on another drive, with no relative path to them.
        (self.dir / "fixtures").mkdir()
        for fixture in (FAKE_SIDECAR, FAKE_SERVER):
            shutil.copy(fixture, self.dir / "fixtures")
        sidecar = os.path.join("fixtures", FAKE_SIDECAR.name)
        procs = FakeProcesses(FAKE_SERVER, sys.executable, sidecar, models_dir="voice-base",
                              library_dir="library", state_dir="state",
                              env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": DGPU_AND_IGPU})
        self.addCleanup(procs.stop)
        procs.start()
        self.wait_state(procs, READY)
        flags = self.started("server")["argv"]
        self.assertEqual([flags[i + 1] for i, value in enumerate(flags) if value == "--allow-path"],
                         [str(Path.cwd() / "voice-base"), str(Path.cwd() / "library")])

    def test_a_start_during_a_stop_leaves_no_child_running(self):
        procs = self.make()
        procs.start()
        self.wait_state(procs, READY)
        stopping, go = threading.Event(), threading.Event()
        terminate = gsv_cpp_proc._terminate

        def slow_terminate(proc, wait_s):
            stopping.set()
            go.wait(10)
            terminate(proc, wait_s)
        with mock.patch.object(gsv_cpp_proc, "_terminate", slow_terminate):
            stopper = threading.Thread(target=procs.stop)
            stopper.start()
            self.assertTrue(stopping.wait(10))
            procs.start()
            go.set()
            stopper.join(30)
        self.assertEqual(procs.status().state, STOPPED)
        self.assertIsNone(procs.wait_for(lambda status: status.sidecar_pid is not None, 2), procs.status())
        self.assertEqual(self.whos(), ["list-devices", "server", "sidecar"])
        self.assertTrue(gone_within([start["pid"] for start in self.starts()], 5))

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

    def test_environment_caps_blas_omp_and_ort_threads(self):
        procs = self.make()
        env = procs._environment()
        self.assertEqual(env["OPENBLAS_NUM_THREADS"], "1")
        self.assertEqual(env["OMP_NUM_THREADS"], "2")
        self.assertEqual(env["ORT_NUM_THREADS"], "2")
        custom = self.make(OPENBLAS_NUM_THREADS="4")
        self.assertEqual(custom._environment()["OPENBLAS_NUM_THREADS"], "4")


if __name__ == "__main__":
    unittest.main()
