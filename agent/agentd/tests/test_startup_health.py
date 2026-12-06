"""agentd answers /health while it starts, runs without an optional subsystem that fails, and answers 500 on a failure."""
import http.client
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from observation.blacklist import Blacklist  # noqa: E402
from support import deny_blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
import test_character_agent_semantic as fixture  # noqa: E402
from character_agent.services.observation import ObservationService  # noqa: E402
from support import serve_in_thread  # noqa: E402

TOKENS = {"hook_token": "hook-token", "ui_token": "ui-token", "events_token": "events-token",
          "integration_token": "integration-token"}

# Runs main() with a task recovery that waits for a file and an observation service that fails to start, as asked by env.
MAIN = """
import os, sys, time
sys.path.insert(0, os.environ["TEST_AGENTD"])
import server
from character_agent.services.observation import ObservationService
release = os.environ.get("TEST_RELEASE")
if release:
    recover = server.AgentdServer.recover_tasks
    def slow(self):
        while not os.path.exists(release):
            time.sleep(.02)
        return recover(self)
    server.AgentdServer.recover_tasks = slow
if os.environ.get("TEST_BREAK_OBSERVATIONS"):
    def broken(self):
        raise RuntimeError("observation start fixture")
    ObservationService.start = broken
server.main()
"""


def request(port, method, path, token=None, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    if body is not None:
        headers["Content-Type"] = "application/json"
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


class MainStartupTest(unittest.TestCase):
    def start(self, stale=(), **env):
        """stale: runtime file names a previous run left in the state directory."""
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        home = Path(self.tmp.name)
        (home / ".claude").mkdir()
        self.state = home / "state"
        for name in stale:
            self.state.mkdir(mode=0o700, exist_ok=True)
            (self.state / name).write_text(json.dumps({"schema": 1, "base_url": "http://127.0.0.1:1", "ui_token": "old"}),
                                           encoding="utf-8")
        # /health answers during recovery, before ui-runtime.json names the port, so the port is picked first.
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-c", MAIN, "--port", str(self.port), "--state-dir", str(self.state), "--no-proactive",
             "--mute", "--plugin-on", "screen_awareness", "--plugin-on", "personal_agent", "--plugin-on", "coding_sessions", "--ledger-root", str(home / "no-ledger")],
            env={**os.environ, "HOME": str(home), "TEST_AGENTD": str(AGENTD), **env},
            # Windows agentd stops at its stdin's EOF: the shell gives it a pipe it closes to stop it.
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop)
        deadline = time.monotonic() + 10
        while self.process.poll() is None and time.monotonic() < deadline:
            try:
                request(self.port, "GET", "/health")
                return
            except OSError:
                time.sleep(.02)
        self.process.kill()
        self.fail("agentd never answered /health:\n" + self.process.communicate()[0].decode(errors="replace"))

    def stop(self):
        if self.process.poll() is None:
            if sys.platform == "win32": self.process.stdin.close()
            else: self.process.terminate()
        try:
            self.output = self.process.communicate(timeout=10)[0].decode(errors="replace")
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.output = self.process.communicate()[0].decode(errors="replace")

    def ready(self):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            status, body = request(self.port, "GET", "/health")
            if body["status"] == "ok":
                # ui-runtime.json is written only once agentd is ready
                self.ui = json.loads((self.state / "ui-runtime.json").read_text(encoding="utf-8"))["ui_token"]
                return status, body
            time.sleep(.02)
        self.fail(f"agentd did not become ready: {body}")

    def test_health_answers_starting_until_recovery_finishes_and_other_routes_wait(self):
        release = Path(tempfile.mkdtemp()) / "release"
        self.addCleanup(lambda: (release.unlink(missing_ok=True), release.parent.rmdir()))
        runtime = ("ui-runtime.json", "events-runtime.json", "integration-runtime.json")
        self.start(runtime, TEST_RELEASE=str(release))
        deadline = time.monotonic() + 10
        while request(self.port, "GET", "/health")[1].get("stage") != "recovery" and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertEqual(request(self.port, "GET", "/health"),
                         (200, {"status": "starting", "stage": "recovery", "degraded": [], "c6_contract": "v1"}))
        # A previous run's runtime files are gone before serving: no client starts with their stale tokens.
        self.assertEqual([name for name in runtime if (self.state / name).exists()], [])
        # Any token, stale or none, waits: the ui token is not published until ready.
        self.assertEqual(request(self.port, "GET", "/state"), (503, {"error": "starting"}))
        self.assertEqual(request(self.port, "GET", "/state", "previous-run-token"), (503, {"error": "starting"}))
        hook = (self.state / "hook.token").read_text(encoding="utf-8").strip()
        self.assertEqual(request(self.port, "POST", "/hook/claude", hook, b"{}"), (503, {"error": "starting"}))
        release.touch()
        self.assertEqual(self.ready(), (200, {"status": "ok", "degraded": [], "c6_contract": "v1"}))
        self.assertEqual(request(self.port, "GET", "/state", self.ui)[0], 200)
        self.assertTrue((self.state / "events-runtime.json").exists())
        self.stop()
        self.assertEqual(self.process.returncode, 0, self.output)
        self.assertEqual([name for name in runtime if (self.state / name).exists()], [])

    def test_observation_start_failure_leaves_agentd_running_and_named_in_health(self):
        self.start(TEST_BREAK_OBSERVATIONS="1")
        status, body = self.ready()
        self.assertEqual(status, 200)
        self.assertEqual(body["degraded"], ["observations"])
        self.assertEqual(request(self.port, "GET", "/state", self.ui)[0], 200)
        self.stop()
        self.assertIn("observation start fixture", self.output)


class HandlerStartupTest(unittest.TestCase):
    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.server.handle_error = lambda *_: None
        self.addCleanup(self.server.server_close)
        thread = serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port

    def test_every_method_waits_while_starting(self):
        self.server.startup_stage, self.server.degraded = "sessions", ["speech"]
        self.assertEqual(request(self.port, "GET", "/health"),
                         (200, {"status": "starting", "stage": "sessions", "degraded": ["speech"], "c6_contract": "v1"}))
        for method, path, token, body in (("GET", "/state", TOKENS["ui_token"], None),
                                          ("POST", "/hook/claude", TOKENS["hook_token"], b"{}"),
                                          ("PUT", "/memory/paused", TOKENS["ui_token"], b"{}"),
                                          ("PATCH", "/memory/facts/a", TOKENS["ui_token"], b"{}"),
                                          ("DELETE", "/attention", TOKENS["ui_token"], None)):
            with self.subTest(method=method, path=path):
                self.assertEqual(request(self.port, method, path, token, body), (503, {"error": "starting"}))

    def test_a_stale_token_while_starting_waits_and_records_no_error(self):
        recorded = []
        self.server.errors = ErrorLog(recorded.append)
        self.server.startup_stage = "recovery"
        for token in ("previous-run-token", None):
            with self.subTest(token=token):
                self.assertEqual(request(self.port, "GET", "/state", token), (503, {"error": "starting"}))
        self.assertEqual(recorded, [])
        self.server.startup_stage = "publishing"
        self.assertEqual(request(self.port, "GET", "/state", "previous-run-token"), (401, {"error": "unauthorized"}))

    def test_ready_health_names_degraded_subsystems(self):
        self.assertEqual(request(self.port, "GET", "/health"), (200, {"status": "ok", "degraded": [], "c6_contract": "v1"}))
        self.server.degraded = ["observations"]
        self.assertEqual(request(self.port, "GET", "/health"),
                         (200, {"status": "ok", "degraded": ["observations"], "c6_contract": "v1"}))


class ObservationRestartTest(unittest.TestCase):
    setUp = fixture.SemanticTests.setUp
    tearDown = fixture.SemanticTests.tearDown
    factory = fixture.SemanticTests.factory

    def test_restart_skips_hook_preview_metadata_python_cannot_parse(self):
        self.server.capture = CaptureManager(self.server.feed, Blacklist(deny_blacklist(self.root / 'blacklist.json')), lambda: None, None,
                                             share_text=True, vision=object())
        self.server.share_typed_text = True
        self.server.sync_privacy()
        ident = self.c.observations.ingest('native_ax', 'Compile failed', source_key='editor',
                                           metadata={'app': 'Xcode', 'coverage': {'status': 'complete', 'scope': 'window'}})
        # SQLite's json_extract reads JSON5 that json.loads refuses.
        self.db.execute("UPDATE observation_frames SET metadata=? WHERE id=?", ("{kind:'agent',role:'tool',}", ident))
        self.db.commit()
        restarted = ObservationService(self.c)
        self.assertEqual(restarted.evidence_unit(ident), ident)


if __name__ == "__main__":
    unittest.main()
