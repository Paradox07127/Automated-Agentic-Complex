"""Exercise real main startup: the installed approval hook before the first session event, and --remove-old-hooks."""
import contextlib
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD / "tools"))
import install_hooks  # noqa: E402

FORWARDER = "/opt/Agentic Complex/agentd/codex_hook_forward.py"


@unittest.skipIf(sys.platform == "win32", "harness discovery and install look only in POSIX locations")
class HookStartupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(os.path.realpath(tmp.name))
        self.claude, self.codex = self.home / ".claude/settings.json", self.home / ".codex/hooks.json"
        self.claude.parent.mkdir()
        self.codex.parent.mkdir()
        self.state = self.home / "state"

    def start(self, *extra, port=0):
        """agentd's main in a home of its own; (ui-runtime info, process) once it serves."""
        process = subprocess.Popen(
            [sys.executable, str(AGENTD / "server.py"), "--port", str(port), "--state-dir", str(self.state),
             "--no-proactive", "--mute", "--plugin-on", "coding_sessions", "--ledger-root", str(self.home / "no-ledger"),
             *extra],
            env={**os.environ, "HOME": str(self.home), "CLAUDE_CONFIG_DIR": str(self.claude.parent)},
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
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

    def group(self, port, *args):
        command = shlex.join(["/usr/bin/python3", FORWARDER, *args, "--url", f"http://127.0.0.1:{port}",
                              "--token-file", "/t/hook.token"])
        return {"hooks": [{"type": "command", "command": command, "timeout": 2}]}

    def test_main_detects_the_installed_approval_hook_without_any_hook_event(self):
        info, _ = self.start()
        self.assertTrue(self.get(info, "/model/settings")["mouth_ready"], "fresh state must have a Mouth")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(install_hooks.main([
                "--claude-settings", str(self.claude), "--codex-home", str(self.codex.parent),
                "--url", info["base_url"], "--token-file", str(self.state / "hook.token")]), 0)
        status = self.get(info, "/diag/state")["hooks"]
        self.assertEqual((status["claude"]["installed"], status["codex"]["installed"]), (True, False))
        self.assertIsNone(status["claude"]["last_at"], "no synthetic hook event may mask installation")
        self.claude.unlink()
        self.assertFalse(self.get(info, "/diag/state")["hooks"]["claude"]["installed"])

    def files(self, port):
        """The two hook files with old observe-only groups, our approval group and a foreign hook; what should stay."""
        approval = self.group(port, "--endpoint", "/hook/claude", "--timeout", "62")
        foreign = {"hooks": [{"type": "command", "command": "/Users/me/bin/guard.sh"}]}
        old = lambda endpoint: self.group(port, "--endpoint", endpoint, "--observe", "--timeout", "0.8")  # noqa: E731
        claude = {"model": "opus", "hooks": {"PermissionRequest": [old("/hook/claude"), approval],
                                             "Stop": [foreign, old("/hook/claude")], "SessionEnd": [old("/hook/claude")]}}
        codex = {"hooks": {"Stop": [old("/hook/codex")], "PreToolUse": [old("/hook/codex"), foreign]}}
        self.claude.write_text(json.dumps(claude), encoding="utf-8")
        self.claude.chmod(0o644)
        self.codex.write_text(json.dumps(codex), encoding="utf-8")
        return ({"model": "opus", "hooks": {"PermissionRequest": [approval], "Stop": [foreign]}},
                {"hooks": {"PreToolUse": [foreign]}})

    def free_port(self):
        import socket
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            return sock.getsockname()[1]

    def test_remove_old_hooks_keeps_the_approval_hook_and_foreign_hooks(self):
        port = self.free_port()
        claude, codex = self.files(port)
        info, process = self.start("--remove-old-hooks", port=port)
        self.assertEqual(json.loads(self.claude.read_text(encoding="utf-8")), claude)
        self.assertEqual(json.loads(self.codex.read_text(encoding="utf-8")), codex)
        self.assertEqual(self.claude.stat().st_mode & 0o777, 0o644)
        self.assertEqual(sorted(p.name for p in self.claude.parent.iterdir()), ["settings.json"])
        self.assertEqual(sorted(p.name for p in self.codex.parent.iterdir()), ["hooks.json"])
        self.assertTrue(self.get(info, "/diag/state")["hooks"]["claude"]["installed"])
        log = self.stop(process)
        self.assertIn(f"{self.claude}: removed 3 old observe-only hook groups", log)
        self.assertIn(f"{self.codex}: removed 2 old observe-only hook groups", log)

    def test_without_the_flag_nothing_is_touched(self):
        port = self.free_port()
        self.files(port)
        before = [(p.read_bytes(), p.stat().st_mtime_ns) for p in (self.claude, self.codex)]
        self.start(port=port)
        self.assertEqual([(p.read_bytes(), p.stat().st_mtime_ns) for p in (self.claude, self.codex)], before)

    def test_missing_or_broken_files_stay_as_they_are(self):
        self.codex.write_text("{not json", encoding="utf-8")
        info, process = self.start("--remove-old-hooks")
        self.assertFalse(self.claude.exists())
        self.assertEqual(self.codex.read_text(encoding="utf-8"), "{not json")
        self.assertTrue(self.get(info, "/health"))
        log = self.stop(process)
        self.assertIn(f"{self.claude}: missing, unchanged", log)
        self.assertIn(f"{self.codex}: not valid JSON, unchanged", log)


if __name__ == "__main__":
    unittest.main()
