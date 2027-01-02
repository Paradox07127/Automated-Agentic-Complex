"""agentd on a library without characters, or whose start character does not load: it starts without --character, /health is ok, and every route that needs a
character answers 409 no_character."""
from datetime import date, timedelta
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

import support

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))
import character_tool
from character_library import Library
from test_character_library import fixture
from test_startup_health import MAIN


class NoCharacterTest(unittest.TestCase):
    broken = None  # the character to start with, whose package does not load

    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="efnc-"); self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        character_tool.compose([], None, root / "library") if self.broken is None else self.library(root)
        state = root / "state"
        self.log = open(root / "agentd.log", "wb")
        self.proc = subprocess.Popen([sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(state),
                                      *(() if self.broken is None else ("--character", self.broken)), "--character-catalog", str(root / "library/current.json"),
                                      *support.saved_config(root, proactive_speech=False, voice_provider="gsv_cpp"), "--plugin-on", "screen_reading", "--plugin-on", "motion_generation",
                                      "--gsv-server", str(root / "gsv_server"), "--gsv-sidecar-python", sys.executable,
                                      "--gsv-sidecar-script", str(root / "text_sidecar.py")],
                                     # Windows agentd stops at its stdin's EOF: the shell gives it a pipe.
                                     stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT, cwd=str(AGENTD),
                                     env=support.home_env(root, TEST_AGENTD=str(AGENTD)))
        self.addCleanup(self.stop)
        runtime = state / "ui-runtime.json"
        deadline = time.monotonic() + 30
        while not runtime.exists() and time.monotonic() < deadline and self.proc.poll() is None:
            time.sleep(0.05)
        if not runtime.exists():
            self.fail(f"agentd did not start: {(root / 'agentd.log').read_text(encoding='utf-8', errors='replace')}")
        value = json.loads(runtime.read_text(encoding="utf-8"))
        self.base, self.token = value["base_url"], value["ui_token"]
        deadline = time.monotonic() + 30
        while self.request("GET", "/health")[1].get("status") != "ok" and time.monotonic() < deadline:
            time.sleep(0.05)

    def stop(self):
        self.proc.terminate()
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        self.proc.stdin.close(); self.log.close()

    def request(self, method, path, body=None):
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.base + path, data=data, method=method,
                                         headers={"Authorization": "Bearer " + self.token,
                                                  **({"Content-Type": "application/json"} if data else {})})
        try:
            with urllib.request.urlopen(request, timeout=10) as reply:
                return reply.status, json.loads(reply.read() or b"{}")
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b"{}")

    def test_starts_without_a_character(self):
        self.assertEqual(self.request("GET", "/health"), (200, {"status": "ok", "degraded": [], "c6_contract": "v1"}))
        status, state = self.request("GET", "/state")
        self.assertEqual(status, 200)
        self.assertIsNone(state["character"])
        # The brief can open before the first import or after the last package stopped loading.
        today = date.today()
        status, day = self.request("GET", f"/brief/day?date={today}")
        self.assertEqual(status, 200)
        self.assertEqual(day["her"]["clips"], [])
        self.assertEqual(self.request("GET", f"/brief/range?from={today - timedelta(days=6)}&to={today}")[0], 200)
        self.assertEqual(self.request("POST", "/conversations", {}), (409, {"error": "no_character"}))


class BrokenCharacterTest(NoCharacterTest):
    broken = "fixture"

    def library(self, root):
        library = Library(root / "library")
        fixture(root / "source")
        library.install(support.pack(root / "source"))
        library.package("fixture").path.write_bytes(b"not a package")

    def test_starts_without_a_character(self):
        super().test_starts_without_a_character()
        lost = self.request("GET", "/state")[1]["not_loaded"]
        self.assertEqual((lost["id"], lost["code"]), ("fixture", "invalid_package"))
        self.assertEqual(self.request("GET", "/state")[1]["damaged"], [lost])
