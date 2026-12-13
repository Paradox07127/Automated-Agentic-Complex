from pathlib import Path
import subprocess
import sys
import threading
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from infra.service_ensure import ServiceEnsurer  # noqa: E402

SCRIPT = "/srv/tts/ondemand/tts_ondemand.sh"


class FakeRun:
    """Stands in for subprocess.run: answers `stdout` with `code`, after `gate` opens when one is given."""
    def __init__(self, stdout="ready 3\n", code=0, gate=None, error=None):
        self.stdout, self.code, self.gate, self.error = stdout, code, gate, error
        self.calls = []

    def __call__(self, command, **kwargs):
        self.calls.append((command, kwargs))
        if self.gate is not None:
            self.gate.wait(5)
        if self.error is not None:
            raise self.error
        return subprocess.CompletedProcess(command, self.code, self.stdout, "")


class GatedEnsure(FakeRun):
    """FakeRun whose ensure waits for `gate` and answers `fail stopped` once a stop ran; stop answers at once."""
    def __call__(self, command, **kwargs):
        self.calls.append((command, kwargs))
        if command[-1] == "stop":
            return subprocess.CompletedProcess(command, 0, "stopped\n", "")
        self.gate.wait(5)
        stopped = any(c[-1] == "stop" for c, _ in self.calls)
        return subprocess.CompletedProcess(command, 1 if stopped else 0, "fail stopped\n" if stopped else "ready 3\n", "")


class ServiceEnsurerTest(unittest.TestCase):
    def test_ready_runs_the_ws_script_over_ssh(self):
        run = FakeRun()
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run)
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        command, kwargs = run.calls[0]
        self.assertEqual(command, ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "--", "ws", SCRIPT, "ensure"])
        self.assertEqual(kwargs["timeout"], 200)

    def test_a_host_that_looks_like_an_option_stays_the_host(self):
        run = FakeRun()
        ensurer = ServiceEnsurer("tts", "-oProxyCommand=touch x", SCRIPT, run=run)
        ensurer.request()
        ensurer.wait_ready(5)
        command, _ = run.calls[0]
        self.assertEqual(command[command.index("--") + 1], "-oProxyCommand=touch x")

    def test_a_start_its_only_caller_withdraws_is_stopped_and_leaves_no_failure_behind(self):
        run = GatedEnsure(gate=threading.Event())
        ensurer = ServiceEnsurer("motion", "ws", SCRIPT, run=run)
        ensurer.request(owner="ambient")
        ensurer.cancel("ambient")
        run.gate.set()
        self.assertFalse(ensurer.wait_ready(5))
        self.assertEqual([c[-1] for c, _ in run.calls], ["ensure", "stop"])
        ensurer.request()
        self.assertEqual([c[-1] for c, _ in run.calls], ["ensure", "stop", "ensure"])

    def test_a_withdrawn_start_that_still_answers_ready_is_not_taken_as_running(self):
        gate = threading.Event()

        def run(command, **kwargs):  # the ensure was past its last check when the stop ran
            calls.append(command[-1])
            if command[-1] == "ensure":
                gate.wait(5)
            return subprocess.CompletedProcess(command, 0, "stopped\n" if command[-1] == "stop" else "ready 3\n", "")
        calls = []
        ensurer = ServiceEnsurer("motion", "ws", SCRIPT, run=run)
        ensurer.request(owner="ambient")
        ensurer.cancel("ambient")
        gate.set()
        self.assertFalse(ensurer.wait_ready(5))
        ensurer.request()
        self.assertEqual(calls.count("ensure"), 2)

    def test_a_start_another_caller_joined_is_not_withdrawn(self):
        run = GatedEnsure(gate=threading.Event())
        ensurer = ServiceEnsurer("motion", "ws", SCRIPT, run=run)
        ensurer.request(owner="ambient")
        ensurer.request()
        ensurer.cancel("ambient")
        run.gate.set()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual([c[-1] for c, _ in run.calls], ["ensure"])

    def test_concurrent_requests_run_once(self):
        gate = threading.Event()
        run = FakeRun(gate=gate)
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run)
        ensurer.request()
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(0.1))  # still running
        gate.set()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual(len(run.calls), 1)

    def test_fail_is_not_ready(self):
        for run in (FakeRun("fail gpu busy\n", code=1), FakeRun("", code=255),
                    FakeRun(error=subprocess.TimeoutExpired("ssh", 200))):
            with self.subTest(stdout=run.stdout, error=run.error):
                ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run)
                ensurer.request()
                self.assertFalse(ensurer.wait_ready(5))

    def test_a_fresh_success_skips_the_next_run(self):
        now = [100.0]
        run = FakeRun()
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run, clock=lambda: now[0])
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        now[0] += 29
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual(len(run.calls), 1)
        now[0] += 2
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual(len(run.calls), 2)

    def test_a_failure_skips_requests_for_90_seconds(self):
        now = [100.0]
        run = FakeRun("fail down\n", code=1)
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run, clock=lambda: now[0])
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(5))
        now[0] += 89
        ensurer.request()
        started = time.monotonic()
        self.assertFalse(ensurer.wait_ready(5))
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertEqual(len(run.calls), 1)

    def test_a_failure_is_retried_once_90_seconds_have_passed(self):
        now = [100.0]
        run = FakeRun("fail down\n", code=1)
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run, clock=lambda: now[0])
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(5))
        now[0] += 91
        ensurer.request()
        ensurer.wait_ready(5)
        self.assertEqual(len(run.calls), 2)

    def test_on_change_reports_start_and_ready(self):
        ensurer, events = ServiceEnsurer("tts", "ws", SCRIPT, run=FakeRun()), []
        ensurer.on_change = lambda *event: events.append(event)
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual(events, [("ensure_started", None, None), ("ensure_ready", "ready 3", None)])

    def test_on_change_reports_failure_with_the_negative_cache_end(self):
        now = [100.0]
        ensurer, events = ServiceEnsurer("tts", "ws", SCRIPT, run=FakeRun("fail down\n", code=1), clock=lambda: now[0]), []
        ensurer.on_change = lambda *event: events.append(event)
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(5))
        self.assertEqual(events[-1], ("ensure_failed", "fail down", 190.0))

    def test_skipped_requests_report_nothing(self):
        now = [100.0]
        ensurer, events = ServiceEnsurer("tts", "ws", SCRIPT, run=FakeRun("fail down\n", code=1), clock=lambda: now[0]), []
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(5))
        ensurer.on_change = lambda *event: events.append(event)
        ensurer.request()
        self.assertEqual(events, [])

    def test_clear_negative_lets_the_next_request_run(self):
        now = [100.0]
        run = FakeRun("fail down\n", code=1)
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run, clock=lambda: now[0])
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(5))
        ensurer.clear_negative()
        ensurer.request()
        ensurer.wait_ready(5)
        self.assertEqual(len(run.calls), 2)


    def test_an_unexpected_error_ends_the_ensure_and_the_next_request_runs_again(self):
        run = FakeRun(error=UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte"))
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run)
        with unittest.mock.patch("threading.excepthook"):
            ensurer.request()
            self.assertFalse(ensurer.wait_ready(5))
            self.assertTrue(ensurer._done.is_set())
            ensurer.request()
            ensurer.wait_ready(5)
        self.assertEqual(len(run.calls), 2)

    def test_remote_output_is_read_with_replacement(self):
        run = FakeRun()
        ensurer = ServiceEnsurer("tts", "ws", SCRIPT, run=run)
        ensurer.request()
        ensurer.wait_ready(5)
        self.assertEqual(run.calls[0][1]["errors"], "replace")

if __name__ == "__main__":
    unittest.main()
