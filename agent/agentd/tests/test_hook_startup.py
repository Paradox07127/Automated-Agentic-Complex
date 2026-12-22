"""Exercise real main startup: the installed approval hook before the first session event."""
import contextlib
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD / "tools"))
import support  # noqa: E402,F401  (builds the dev library's package files)
import install_hooks  # noqa: E402


class HookStartupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(os.path.realpath(tmp.name))
        self.claude = self.home / ".claude/settings.json"
        self.claude.parent.mkdir()
        self.state = self.home / "state"

    def start(self):
        """agentd's main in a home of its own; (ui-runtime info, process) once it serves."""
        process = subprocess.Popen(
            [sys.executable, str(AGENTD / "server.py"), "--port", "0", "--state-dir", str(self.state),
             *support.saved_config(self.home, proactive_speech=False, mute=True), "--plugin-on", "coding_sessions", "--ledger-root", str(self.home / "no-ledger")],
            env={**os.environ, "HOME": str(self.home), "CLAUDE_CONFIG_DIR": str(self.claude.parent)},
            # Windows agentd stops at its stdin's EOF: the shell gives it a pipe it closes to stop it.
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop, process)
        runtime = self.state / "ui-runtime.json"
        deadline = time.monotonic() + 10
        while not runtime.exists() and process.poll() is None and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(runtime.exists(), "agentd main did not start")
        return json.loads(runtime.read_text(encoding="utf-8")), process

    def stop(self, process):
        """Its output; empty once a test stopped it already."""
        if process.stdout.closed:
            return ""
        if process.poll() is None:
            process.terminate()
        try:
            return process.communicate(timeout=10)[0].decode("utf-8", "replace")
        except subprocess.TimeoutExpired:
            process.kill()
            return process.communicate()[0].decode("utf-8", "replace")

    def get(self, info, path):
        request = urllib.request.Request(info["base_url"] + path, headers={"Authorization": "Bearer " + info["ui_token"]})
        with urllib.request.urlopen(request, timeout=3) as reply:
            return json.load(reply)

    def test_main_detects_the_installed_approval_hook_without_any_hook_event(self):
        info, _ = self.start()
        self.assertTrue(self.get(info, "/model/settings")["mouth_ready"], "fresh state must have a Mouth")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(install_hooks.main([
                "--claude-settings", str(self.claude),
                "--url", info["base_url"], "--token-file", str(self.state / "hook.token")]), 0)
        status = self.get(info, "/diag/state")["hooks"]
        self.assertEqual(set(status) - {"updated_at"}, {"claude"})
        self.assertTrue(status["claude"]["installed"])
        self.assertIsNone(status["claude"]["last_at"], "no synthetic hook event may mask installation")
        self.claude.unlink()
        self.assertFalse(self.get(info, "/diag/state")["hooks"]["claude"]["installed"])


if __name__ == "__main__":
    unittest.main()
