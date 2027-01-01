import contextlib
import copy
import http.server
import io
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD / "tools"))

import install_hooks  # noqa: E402
from support import access, link_file, serve_in_thread  # noqa: E402

URL = "http://127.0.0.1:48810"
SECRET = "sk-test-not-a-real-secret"
# The user's own hooks on the events this tool also uses; none of them is ours.
USER_COMMANDS = {
    "guard": "/Users/me/bin/guard.sh --strict",
    "example": "python3 /opt/agentd/codex_hook_forward.py --endpoint /hook/claude --url " + URL
               + " --token-file /opt/state/hook.token --timeout 3",
    "other_agentd": "python3 /opt/agentd/codex_hook_forward.py --endpoint /hook/claude --timeout 0.8"
                    " --url http://127.0.0.1:48899 --token-file /opt/state/hook.token",
    "pair": "python3 /opt/agentd/codex_hook_forward.py --url " + URL + " --token-file /opt/t",
    "say": "say done",
}
USER_SETTINGS = {
    "model": "opus",
    "env": {"MY_KEY": SECRET},
    "hooks": {
        "PreToolUse": [
            {"matcher": "Bash", "hooks": [{"type": "command", "command": USER_COMMANDS["guard"], "timeout": 10}]},
            {"hooks": [{"type": "http", "url": "http://127.0.0.1:9999/mine", "timeout": 3,
                        "headers": {"Authorization": "Bearer " + SECRET}}]}],
        "SessionStart": [{"hooks": [{"type": "command", "command": USER_COMMANDS["example"], "timeout": 5}]}],
        "Notification": [{"matcher": "", "hooks": [{"type": "command", "command": USER_COMMANDS["other_agentd"]}]}],
        "Stop": [{"hooks": [{"type": "command", "command": USER_COMMANDS["say"]},
                            {"type": "command", "command": USER_COMMANDS["pair"]}]}],
        "MyOwnEvent": [],
    },
    "permissions": {"allow": ["Bash(ls)"], "deny": []},
    "statusLine": {"type": "command", "command": "~/bin/status.sh"},
}


class InstallerCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(os.path.realpath(self.tmp.name))  # the tool names files by their real path
        (self.root / "claude").mkdir()
        self.settings = self.root / "claude" / "settings.json"
        self.token = self.root / "App Support" / "hook.token"
        self.forwarder = self.root / "agent bridge" / "codex_hook_forward.py"
        self.python = "/usr/bin/python3"

    def run_tool(self, *extra, url=URL):
        """(exit code, stdout, stderr); every path points into the temp dir."""
        argv = ["--claude-settings", str(self.settings), "--url", url,
                "--token-file", str(self.token), "--python", self.python,
                "--forwarder", str(self.forwarder), *extra]
        for path in (self.settings, self.token):
            self.assertTrue(str(path).startswith(str(self.root)))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = install_hooks.main(argv)
            except SystemExit as e:
                code = e.code
        return code, out.getvalue(), err.getvalue()

    def agentd(self, reply):
        """(url, requests seen) of an agentd that answers each hook with reply."""
        seen = []

        class Recorder(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, self.headers["Authorization"], body["session_id"],
                             type(body["agentd_started_at"])))
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}", seen

    def write_json(self, path, data):
        path.write_text(json.dumps(data, indent=4) + "\n", encoding="utf-8")
        path.chmod(0o644)
        return path.read_bytes()

    def read_json(self, path):
        return json.loads(path.read_text(encoding="utf-8"))

    def copies(self, path):
        """Files beside path other than path itself; the tool leaves none."""
        return sorted(p for p in path.parent.iterdir() if p.name != path.name)

    def installed(self, data):
        """data with the one group the tool installs: Claude waits for the card, and goes on to its own dialog when it fails."""
        windows = sys.platform == "win32"
        quote = (lambda s: f"'{s}'") if windows else shlex.quote
        command = " ".join([*map(quote, (self.python, str(self.forwarder))), "--endpoint", "/hook/claude", "--timeout", "62",
                            "--url", quote(URL), "--token-file", quote(str(self.token))])
        group = {"hooks": [{"type": "command", "command": "& " + command if windows else command,
                            **({"shell": "powershell"} if windows else {}), "onFailure": "continue", "timeout": 65}]}
        return {**data, "hooks": {**data["hooks"], "PermissionRequest": [group]}}


class DisconnectTest(InstallerCase):
    def test_uninstall_preview_writes_nothing_and_uninstall_removes_ours(self):
        self.run_tool()
        installed = self.settings.read_bytes()
        self.assertEqual(self.run_tool("--uninstall", "--dry-run")[0], 0)
        self.assertEqual(self.settings.read_bytes(), installed)
        self.assertEqual(self.run_tool("--uninstall")[0], 0)
        self.assertEqual(install_hooks.owned(self.read_json(self.settings), URL), {})

    def test_disconnect_preserves_symlink_and_is_idempotent(self):
        real = self.root / "dotfiles-settings.json"
        self.write_json(real, USER_SETTINGS)
        link_file(self, self.settings, real)
        self.run_tool()
        self.assertTrue(install_hooks.owned(self.read_json(real), URL))
        install_hooks.disconnect(self.settings, URL)
        self.assertTrue(self.settings.is_symlink())
        self.assertEqual(self.read_json(real), USER_SETTINGS)
        self.assertEqual(sorted(self.root.iterdir()), sorted([real, self.settings.parent]))
        unchanged = real.read_bytes()
        install_hooks.disconnect(self.settings, URL)
        self.assertEqual(real.read_bytes(), unchanged)


    def test_a_setting_saved_while_the_hook_is_put_in_or_taken_out_is_kept(self):
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool()
        installed = self.read_json(self.settings)
        for start, change in ((USER_SETTINGS, lambda: self.run_tool()[0]), (installed, lambda: self.run_tool("--uninstall")[0]),
                              (installed, lambda: install_hooks.disconnect(self.settings, URL))):
            self.write_json(self.settings, start)
            saved = {**start, "model": "sonnet"}

            def copied(value):  # both ways copy the settings they read before they change them
                self.write_json(self.settings, saved)
                return copy.deepcopy(value)

            with patch.object(install_hooks, "copy", SimpleNamespace(deepcopy=copied)):
                try:
                    self.assertEqual(change(), 2)
                except install_hooks.Refused:
                    pass
            self.assertEqual(self.read_json(self.settings), saved)


class ClaudeInstallTest(InstallerCase):
    def test_a_second_copy_of_the_hook_that_goes_is_counted(self):
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool()
        twice = self.read_json(self.settings)
        twice["hooks"]["PermissionRequest"] *= 2
        self.write_json(self.settings, twice)
        self.assertIn("0 added, 1 removed", self.run_tool()[1])

    def test_install_appends_the_one_approval_group_and_keeps_everything_else(self):
        original = self.write_json(self.settings, USER_SETTINGS)
        before = access(self.settings)
        self.assertEqual(self.run_tool()[0], 0)
        after = self.read_json(self.settings)
        self.assertEqual(after, self.installed(USER_SETTINGS))
        self.assertEqual(list(after), list(USER_SETTINGS))
        self.assertEqual(list(after["hooks"]), [*USER_SETTINGS["hooks"], "PermissionRequest"])
        self.assertTrue(self.settings.read_text(encoding="utf-8").endswith("}\n"))
        self.assertEqual(access(self.settings), before)
        self.assertNotEqual(self.settings.read_bytes(), original)
        self.assertEqual(self.copies(self.settings), [])

    def test_unparsable_file_stops_everything(self):
        self.settings.write_text('{"hooks": {,}\n', encoding="utf-8")
        mtime = self.settings.stat().st_mtime_ns
        code, out, err = self.run_tool()
        self.assertEqual(code, 2)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), '{"hooks": {,}\n')
        self.assertEqual(self.settings.stat().st_mtime_ns, mtime)
        self.assertIn(str(self.settings), err)

    @unittest.skipIf(sys.platform == "win32", "the sh form of the command; windows-shell.test.ts runs the PowerShell form")
    def test_hook_command_runs_with_spaces_and_non_ascii_in_its_path_and_prints_the_decision(self):
        """The command line, run by sh, posts to agentd with the token and the start time and prints its reply."""
        decision = json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                                      "decision": {"behavior": "allow"}}}).encode()
        url, seen = self.agentd(decision)
        self.forwarder = self.root / "Agentic Complex 角色" / "codex_hook_forward.py"
        self.forwarder.parent.mkdir()
        shutil.copy(AGENTD / "codex_hook_forward.py", self.forwarder)
        self.token.parent.mkdir()
        self.token.write_text("tok-123\n", encoding="utf-8")
        self.python = sys.executable
        self.assertEqual(self.run_tool(url=url)[0], 0)
        [hook] = self.read_json(self.settings)["hooks"]["PermissionRequest"][0]["hooks"]
        words = shlex.split(hook["command"])
        self.assertEqual(words[:2], [sys.executable, str(self.forwarder)])
        self.assertEqual(words[words.index("--token-file") + 1], str(self.token))
        done = subprocess.run(["/bin/sh", "-c", hook["command"]], input=b'{"session_id": "S"}', capture_output=True,
                              timeout=10)
        self.assertEqual((done.returncode, done.stdout, done.stderr), (0, decision, b""))
        self.assertEqual(seen, [("/hook/claude", "Bearer tok-123", "S", float)])
