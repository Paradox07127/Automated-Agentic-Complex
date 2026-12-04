import base64
import contextlib
import http.server
import io
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest import mock

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD / "tools"))

import install_hooks  # noqa: E402
from sessions import old_hooks  # noqa: E402
from support import serve_in_thread  # noqa: E402

URL = "http://127.0.0.1:48810"
# The events earlier versions of the installer hooked, observe only.
OLD_CLAUDE_EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest",
                     "Notification", "SubagentStop", "Stop", "StopFailure", "PreCompact", "PostCompact", "SessionEnd"]
OLD_CODEX_EVENTS = ["UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "SubagentStop", "Stop",
                    "Interrupt", "SessionEnd", "PreCompact", "PostCompact"]
NOTIFICATION_MATCHER = "permission_prompt|idle_prompt|elicitation_dialog|elicitation_url_dialog|agent_needs_input"
SECRET = "sk-test-not-a-real-secret"
# The user's own hooks on the events this tool also uses; none of them is ours.
USER_COMMANDS = {
    "guard": "/Users/me/bin/guard.sh --strict",
    "example": "python3 /opt/agentd/codex_hook_forward.py --endpoint /hook/claude --url " + URL
               + " --token-file /opt/state/hook.token --timeout 3",
    "other_agentd": "python3 /opt/agentd/codex_hook_forward.py --endpoint /hook/claude --observe --timeout 0.8"
                    " --url http://127.0.0.1:48899 --token-file /opt/state/hook.token",
    "pair": "python3 /opt/agentd/codex_hook_forward.py --observe --url " + URL + " --token-file /opt/t",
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
USER_CODEX_HOOKS = {
    "hooks": {
        "PreToolUse": [{"matcher": "shell", "hooks": [{"type": "command", "command": USER_COMMANDS["guard"],
                                                       "timeout": 30}]}],
        "Stop": [{"hooks": [{"type": "command", "command": USER_COMMANDS["say"]}]}],
    },
}


def windows_quote(s, powershell):
    """Claude Code runs our hook in PowerShell (single quotes, a quote doubled), Codex ran it in cmd (double quotes)."""
    return "'" + re.sub("(['‘’‚‛])", r"\1\1", s) + "'" if powershell else f'"{s}"'


def group_lines(out):
    """The `+ <event>` / `- <event>` lines of the installer's output, one per group of ours added or removed."""
    return [line for line in out.splitlines() if re.fullmatch(r"[+-] [A-Za-z]+", line)]


def with_groups(data, groups):
    """data with each {event: group} of groups appended to that event's list."""
    hooks = {event: list(mine) for event, mine in data.get("hooks", {}).items()}
    for event, group in groups.items():
        hooks.setdefault(event, []).append(group)
    return {**data, "hooks": hooks}


class InstallerCase(unittest.TestCase):
    windows = sys.platform == "win32"  # the platform install_hooks writes for

    def setUp(self):
        patch = mock.patch.object(old_hooks, "WINDOWS", self.windows)
        patch.start()
        self.addCleanup(patch.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(os.path.realpath(self.tmp.name))  # the tool names files by their real path
        (self.root / "claude").mkdir()
        self.settings = self.root / "claude" / "settings.json"
        self.codex = self.root / "codex"
        self.codex.mkdir()
        self.hooks_json = self.codex / "hooks.json"
        self.token = self.root / "App Support" / "hook.token"
        self.forwarder = self.root / "agent bridge" / "codex_hook_forward.py"
        self.python = "/usr/bin/python3"

    def run_tool(self, *extra, url=URL, forwarder=None):
        """(exit code, stdout, stderr); every path points into the temp dir."""
        argv = ["--claude-settings", str(self.settings), "--codex-home", str(self.codex), "--url", url,
                "--token-file", str(self.token), "--python", self.python,
                "--forwarder", str(forwarder or self.forwarder), *extra]
        for path in (self.settings, self.codex, self.token):
            self.assertTrue(str(path).startswith(str(self.root)))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                code = install_hooks.main(argv)
            except SystemExit as e:
                code = e.code
        return code, out.getvalue(), err.getvalue()

    def write_json(self, path, data, mode=0o644):
        path.write_text(json.dumps(data, indent=4) + "\n", encoding="utf-8")
        path.chmod(mode)
        return path.read_bytes()

    def read_json(self, path):
        return json.loads(path.read_text(encoding="utf-8"))

    def copies(self, path):
        """Files beside path other than path itself and Codex's config.toml; the tool leaves none."""
        return sorted(p for p in path.parent.iterdir() if p.name not in (path.name, "config.toml"))

    def words(self, program, args, url, powershell):
        quote = (lambda s: windows_quote(s, powershell)) if self.windows else shlex.quote
        words = [*map(quote, program), *args, "--url", quote(url), "--token-file", quote(str(self.token))]
        return " ".join(["&", *words] if self.windows and powershell else words)

    def program(self, forwarder=None, program=None):
        return program or [self.python, str(forwarder or self.forwarder)]

    def approval_command(self, url=URL, **kw):
        return self.words(self.program(**kw), ["--endpoint", "/hook/claude", "--timeout", "62"], url, True)

    def approval_group(self, **kw):
        """The one group the tool installs: Claude waits for the card, and goes on to its own dialog when it fails."""
        shell = {"shell": "powershell"} if self.windows else {}
        return {"hooks": [{"type": "command", "command": self.approval_command(**kw), **shell,
                           "onFailure": "continue", "timeout": 65}]}

    def old_group(self, endpoint, event="Stop", url=URL, **kw):
        """An observe-only group an earlier version of the tool wrote."""
        claude = endpoint == "/hook/claude"
        command = self.words(self.program(**kw), ["--endpoint", endpoint, "--observe", "--timeout", "0.8"], url,
                             claude)
        shell = {"shell": "powershell"} if self.windows and claude else {}
        extra = {"onFailure": "continue"} if claude else {}
        group = {"hooks": [{"type": "command", "command": command, **shell, "async": True, **extra, "timeout": 2}]}
        return {"matcher": NOTIFICATION_MATCHER, **group} if event == "Notification" else group

    def old_claude(self, data=None, **kw):
        return with_groups(data or {}, {e: self.old_group("/hook/claude", e, **kw) for e in OLD_CLAUDE_EVENTS})

    def old_codex(self, data=None, **kw):
        return with_groups(data or {}, {e: self.old_group("/hook/codex", e, **kw) for e in OLD_CODEX_EVENTS})

    def installed(self, data, **kw):
        return with_groups(data, {"PermissionRequest": self.approval_group(**kw)})


class TargetedDisconnectTest(InstallerCase):
    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_selected_uninstall_and_preview_leave_other_tool_untouched(self):
        self.write_json(self.hooks_json, self.old_codex())
        self.run_tool("--target", "claude")
        original, old = self.settings.read_bytes(), self.hooks_json.read_bytes()
        self.assertEqual(self.run_tool("--uninstall", "--target", "codex", "--dry-run")[0], 0)
        self.assertEqual(self.hooks_json.read_bytes(), old)
        self.assertEqual(self.run_tool("--uninstall", "--target", "codex")[0], 0)
        self.assertFalse(self.hooks_json.exists())
        self.assertEqual(self.settings.read_bytes(), original)

    def test_selected_install_does_not_create_other_tool_config(self):
        self.assertEqual(self.run_tool("--target", "claude")[0], 0)
        self.assertTrue(self.settings.exists())
        self.assertFalse(self.hooks_json.exists())

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_disconnect_preserves_symlink_and_is_idempotent(self):
        real = self.root / "dotfiles-settings.json"
        self.write_json(real, self.old_claude(USER_SETTINGS))
        self.settings.symlink_to(real)
        self.run_tool()
        self.assertTrue(install_hooks.owned(self.read_json(real), URL))
        self.assertEqual(install_hooks.disconnect(self.settings, URL), {"installed": False})
        self.assertTrue(self.settings.is_symlink())
        self.assertEqual(self.read_json(real), USER_SETTINGS)
        self.assertEqual(sorted(self.root.iterdir()), sorted([real, self.settings.parent, self.codex]))
        unchanged = real.read_bytes()
        self.assertEqual(install_hooks.disconnect(self.settings, URL), {"installed": False})
        self.assertEqual(real.read_bytes(), unchanged)


class ClaudeInstallTest(InstallerCase):
    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_install_appends_the_one_approval_group_and_keeps_everything_else(self):
        original = self.write_json(self.settings, USER_SETTINGS)
        self.assertEqual(self.run_tool()[0], 0)
        after = self.read_json(self.settings)
        self.assertEqual(after, self.installed(USER_SETTINGS))
        self.assertEqual(list(after), list(USER_SETTINGS))
        self.assertEqual(list(after["hooks"]), [*USER_SETTINGS["hooks"], "PermissionRequest"])
        self.assertTrue(self.settings.read_text(encoding="utf-8").endswith("}\n"))
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o644)
        self.assertNotEqual(self.settings.read_bytes(), original)
        self.assertEqual(self.copies(self.settings), [])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_install_replaces_the_twelve_old_groups_with_one(self):
        self.write_json(self.settings, self.old_claude(USER_SETTINGS))
        self.write_json(self.hooks_json, self.old_codex(USER_CODEX_HOOKS))
        code, out, _ = self.run_tool("--dry-run")
        self.assertEqual(code, 0)
        lines = out.splitlines()
        self.assertIn(f"{self.settings}: 1 added, 12 removed", lines)
        self.assertIn(f"{self.hooks_json}: 0 added, 10 removed", lines)
        self.assertEqual(sorted(line for line in group_lines(out) if line.startswith("- ")),
                         sorted(f"- {e}" for e in OLD_CLAUDE_EVENTS + OLD_CODEX_EVENTS))
        self.assertEqual([line for line in group_lines(out) if line.startswith("+ ")], ["+ PermissionRequest"])
        self.assertEqual(self.run_tool()[0], 0)
        self.assertEqual(install_hooks.owned(self.read_json(self.settings), URL),
                         {"PermissionRequest": [self.approval_group()]})
        self.assertEqual(self.read_json(self.settings), self.installed(USER_SETTINGS))
        self.assertEqual(self.read_json(self.hooks_json), USER_CODEX_HOOKS)

    def test_the_approval_hook_waits_longer_than_agentd(self):
        self.assertEqual(self.run_tool()[0], 0)
        [hook] = self.read_json(self.settings)["hooks"]["PermissionRequest"][0]["hooks"]
        self.assertNotIn("async", hook)
        self.assertNotIn("--observe", hook["command"])
        http_wait = float(install_hooks.HTTP_TIMEOUT)
        self.assertGreater(http_wait, 60)  # agentd answers a card within its 60 s hook timeout
        self.assertGreaterEqual(hook["timeout"], 65)
        self.assertGreater(hook["timeout"], http_wait)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_second_install_changes_nothing(self):
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool()
        installed, mtime = self.settings.read_bytes(), self.settings.stat().st_mtime_ns
        time.sleep(0.01)
        self.assertEqual(self.run_tool()[0], 0)
        self.assertEqual(self.settings.read_bytes(), installed)
        self.assertEqual(self.settings.stat().st_mtime_ns, mtime)

    def test_an_older_approval_group_of_ours_is_replaced_in_place(self):
        user = {"hooks": [{"type": "command", "command": USER_COMMANDS["guard"]}]}
        older = self.approval_group(forwarder="/old/checkout/codex_hook_forward.py")
        self.write_json(self.settings, {"hooks": {"PermissionRequest": [user, older, user, older]}})
        self.run_tool()
        self.assertEqual(self.read_json(self.settings)["hooks"]["PermissionRequest"],
                         [user, self.approval_group(), user])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_uninstall_restores_the_original(self):
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool()
        self.assertEqual(self.run_tool("--uninstall")[0], 0)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), json.dumps(USER_SETTINGS, indent=2) + "\n")
        restored, mtime = self.settings.read_bytes(), self.settings.stat().st_mtime_ns
        self.assertEqual(self.run_tool("--uninstall")[0], 0)
        self.assertEqual((self.settings.read_bytes(), self.settings.stat().st_mtime_ns), (restored, mtime))
        self.assertEqual(self.copies(self.settings), [])

    def test_uninstall_removes_both_forms(self):
        self.write_json(self.settings, self.installed(self.old_claude(USER_SETTINGS)))
        self.write_json(self.hooks_json, self.old_codex(USER_CODEX_HOOKS))
        self.assertEqual(self.run_tool("--uninstall")[0], 0)
        self.assertEqual(self.read_json(self.settings), USER_SETTINGS)
        self.assertEqual(self.read_json(self.hooks_json), USER_CODEX_HOOKS)

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_uninstall_drops_lists_and_hooks_that_become_empty(self):
        self.write_json(self.settings, {"model": "opus"})
        self.run_tool()
        self.run_tool("--uninstall")
        self.assertEqual(self.settings.read_text(encoding="utf-8"), json.dumps({"model": "opus"}, indent=2) + "\n")

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_missing_settings_file_is_created_private_with_only_the_approval_hook(self):
        self.assertEqual(self.run_tool()[0], 0)
        self.assertEqual(self.read_json(self.settings), {"hooks": {"PermissionRequest": [self.approval_group()]}})
        self.assertEqual(self.settings.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.copies(self.settings), [])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_dry_run_writes_nothing_and_shows_only_ours(self):
        original = self.write_json(self.settings, USER_SETTINGS)
        mtime = self.settings.stat().st_mtime_ns
        code, out, _ = self.run_tool("--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual((self.settings.read_bytes(), self.settings.stat().st_mtime_ns), (original, mtime))
        self.assertEqual(self.copies(self.settings), [])
        self.assertFalse(self.hooks_json.exists())
        for text in (*USER_COMMANDS.values(), SECRET, "127.0.0.1:9999", "status.sh", "opus", "Bash(ls)"):
            self.assertNotIn(text, out)
        lines = out.splitlines()
        self.assertEqual(group_lines(out), ["+ PermissionRequest"])
        self.assertIn(json.dumps(self.approval_command()), out)
        self.assertTrue(any(line.startswith("+++ ") and line.endswith(str(self.settings)) for line in lines))
        self.assertIn(f"{self.hooks_json}: no change", lines)
        self.assertEqual(lines[-1], "dry run: nothing written")

    def test_dry_run_of_an_installed_file_lists_no_group(self):
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool()
        out = self.run_tool("--dry-run")[1]
        self.assertEqual(group_lines(out), [])

    def test_unparsable_file_stops_everything(self):
        self.settings.write_text('{"hooks": {,}\n', encoding="utf-8")
        self.write_json(self.hooks_json, self.old_codex())
        old = self.hooks_json.read_bytes()
        mtime = self.settings.stat().st_mtime_ns
        code, out, err = self.run_tool()
        self.assertEqual(code, 2)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), '{"hooks": {,}\n')
        self.assertEqual(self.settings.stat().st_mtime_ns, mtime)
        self.assertEqual(self.hooks_json.read_bytes(), old)
        self.assertIn(str(self.settings), err)

    def test_unusable_shapes_stop_everything(self):
        for data in ([], {"hooks": []}, {"hooks": {"PermissionRequest": {"hooks": []}}}):
            with self.subTest(data=data):
                original = self.write_json(self.settings, data)
                self.assertEqual(self.run_tool()[0], 2)
                self.assertEqual(self.settings.read_bytes(), original)

    def test_a_symlinked_settings_file_stays_a_link(self):
        real = self.root / "dotfiles" / "claude-settings.json"
        real.parent.mkdir()
        self.write_json(real, USER_SETTINGS)
        self.settings.symlink_to(real)
        self.run_tool()
        self.assertTrue(self.settings.is_symlink())
        self.assertIn("PermissionRequest", self.read_json(real)["hooks"])

    def test_forwarder_must_be_the_forwarder(self):
        self.assertEqual(self.run_tool(forwarder=self.root / "other.py")[0], 2)
        self.assertFalse(self.settings.exists())

    @unittest.skipIf(sys.platform == "win32", "runs the command with /bin/sh")
    def test_hook_command_runs_with_spaces_and_non_ascii_in_its_path_and_prints_the_decision(self):
        """The command line, run by sh, posts to agentd with the token and the start time and prints its reply."""
        seen = []
        decision = json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest",
                                                      "decision": {"behavior": "allow"}}}).encode()

        class Recorder(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, self.headers["Authorization"], self.headers.get("X-Agentd-Observe"),
                             body["session_id"], type(body["agentd_started_at"])))
                self.send_response(200)
                self.send_header("Content-Length", str(len(decision)))
                self.end_headers()
                self.wfile.write(decision)

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}"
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
        self.assertEqual(seen, [("/hook/claude", "Bearer tok-123", None, "S", float)])


class ClaudeConfigDirTest(unittest.TestCase):
    def test_default_claude_settings_follow_claude_config_dir(self):
        with tempfile.TemporaryDirectory() as directory:
            run = subprocess.run([sys.executable, "-I", str(AGENTD / "tools/install_hooks.py"), "--target", "claude",
                                  "--dry-run"], env={**os.environ, "CLAUDE_CONFIG_DIR": directory},
                                 capture_output=True, text=True, encoding="utf-8", timeout=30)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertIn(str(Path(os.path.realpath(directory)) / "settings.json"), run.stdout)


class HookScriptTest(InstallerCase):
    def setUp(self):
        super().setUp()
        self.script = self.root / "App Support" / "bin" / ("agentic-complex-hook.cmd" if self.windows
                                                            else "agentic-complex-hook")

    def test_hook_script_replaces_python_and_forwarder(self):
        self.assertEqual(self.run_tool("--hook-script", str(self.script))[0], 0)
        self.assertEqual(self.read_json(self.settings),
                         {"hooks": {"PermissionRequest": [self.approval_group(program=[str(self.script)])]}})
        self.assertFalse(self.hooks_json.exists())

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_both_forms_with_either_program_are_ours(self):
        script = [str(self.script)]
        for program in (None, script):
            with self.subTest(program=program):
                self.assertTrue(install_hooks.is_ours("Stop", self.old_group("/hook/claude", program=program), URL))
                self.assertTrue(install_hooks.is_ours("Stop", self.old_group("/hook/codex", program=program), URL))
                self.assertTrue(install_hooks.is_ours("PermissionRequest", self.approval_group(program=program), URL))
        # the approval form is ours only on PermissionRequest; elsewhere it is some user's own hook
        self.assertFalse(install_hooks.is_ours("SessionStart", self.approval_group(), URL))
        for program in ([str(self.script).replace("agentic-complex-hook", "my-hook")], ["/usr/bin/python3", "x.py"]):
            self.assertFalse(install_hooks.is_ours("Stop", self.old_group("/hook/claude", program=program), URL))
            self.assertFalse(install_hooks.is_ours("PermissionRequest", self.approval_group(program=program), URL))
        self.assertFalse(install_hooks.is_ours("Stop", self.old_group("/hook/claude", url="http://127.0.0.1:1"), URL))
        self.assertFalse(install_hooks.is_ours("PermissionRequest", self.approval_group(url="http://127.0.0.1:1"), URL))
        outside_bin = str(self.root / "custom" / Path(self.script).name)
        self.assertTrue(install_hooks.is_ours("Stop", self.old_group("/hook/claude", program=[outside_bin]), URL))

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_install_with_hook_script_replaces_the_forwarder_command(self):
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool()
        self.run_tool("--hook-script", str(self.script))
        self.assertEqual(self.read_json(self.settings), self.installed(USER_SETTINGS, program=[str(self.script)]))

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_uninstall_removes_both_commands(self):
        script = [str(self.script)]
        self.write_json(self.settings, self.installed(self.old_claude(USER_SETTINGS, program=script)))
        self.write_json(self.hooks_json, self.old_codex(program=script))
        self.assertEqual(self.run_tool("--uninstall")[0], 0)
        self.assertEqual(self.read_json(self.settings), USER_SETTINGS)
        self.assertFalse(self.hooks_json.exists())

    def test_hook_script_must_be_named_endfield_hook(self):
        code, _, err = self.run_tool("--hook-script", str(self.root / "bin" / "hook"))
        self.assertEqual(code, 2)
        self.assertIn("--hook-script must be", err)
        self.assertFalse(self.settings.exists())
        self.assertFalse(self.hooks_json.exists())


class CodexTest(InstallerCase):
    def setUp(self):
        super().setUp()
        self.config = self.codex / "config.toml"
        self.config.write_text('model = "gpt-5"\n[hooks]\n', encoding="utf-8")
        self.config_state = (self.config.read_bytes(), self.config.stat().st_mtime_ns)

    def tearDown(self):
        self.assertEqual((self.config.read_bytes(), self.config.stat().st_mtime_ns), self.config_state)

    def test_codex_gets_no_hook(self):
        code, out, _ = self.run_tool()
        self.assertEqual(code, 0)
        self.assertFalse(self.hooks_json.exists())
        self.assertIn(f"{self.hooks_json}: no change", out.splitlines())
        self.assertEqual(self.copies(self.hooks_json), [])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_old_groups_go_and_the_users_stay(self):
        self.write_json(self.hooks_json, self.old_codex(USER_CODEX_HOOKS), mode=0o600)
        self.assertEqual(self.run_tool("--target", "codex")[0], 0)
        self.assertEqual(self.hooks_json.read_text(encoding="utf-8"), json.dumps(USER_CODEX_HOOKS, indent=2) + "\n")
        self.assertEqual(self.hooks_json.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.copies(self.hooks_json), [])
        self.assertFalse(self.settings.exists())

    def test_a_hooks_json_of_only_old_groups_is_removed(self):
        self.write_json(self.hooks_json, self.old_codex())
        code, out, _ = self.run_tool()
        self.assertEqual(code, 0)
        self.assertFalse(self.hooks_json.exists())
        self.assertIn(f"removed {self.hooks_json}", out.splitlines())

    def test_unparsable_hooks_json_leaves_claude_alone(self):
        self.hooks_json.write_text("{", encoding="utf-8")
        self.assertEqual(self.run_tool()[0], 2)
        self.assertFalse(self.settings.exists())
        self.assertEqual(self.hooks_json.read_text(encoding="utf-8"), "{")

    def test_missing_codex_home_is_skipped(self):
        self.codex = self.root / "no-codex"
        code, out, _ = self.run_tool()
        self.assertEqual(code, 0)
        self.assertFalse(self.codex.exists())
        self.assertIn("PermissionRequest", self.read_json(self.settings)["hooks"])

    @unittest.skipIf(sys.platform == "win32", "POSIX path check")
    def test_default_python_is_sys_executable(self):
        with contextlib.redirect_stdout(io.StringIO()):
            code = install_hooks.main([
                "--claude-settings", str(self.settings), "--codex-home", str(self.codex),
                "--url", URL, "--token-file", str(self.token), "--forwarder", str(self.forwarder),
            ])
        self.assertEqual(code, 0)
        cmd = self.read_json(self.settings)["hooks"]["PermissionRequest"][0]["hooks"][0]["command"]
        self.assertTrue(cmd.startswith(f"{shlex.quote(sys.executable)} {shlex.quote(str(self.forwarder))} "))


class WindowsFormTest(InstallerCase):
    """What install_hooks writes and recognises on Windows, on any platform."""
    windows = True

    def setUp(self):
        super().setUp()
        self.script = self.root / "Agentic Complex" / "bin" / "agentic-complex-hook.cmd"

    def test_claude_runs_the_cmd_in_powershell_and_codex_gets_nothing(self):
        self.assertEqual(self.run_tool("--hook-script", str(self.script))[0], 0)
        s, t = str(self.script), str(self.token)
        self.assertEqual(self.read_json(self.settings), {"hooks": {"PermissionRequest": [{"hooks": [{
            "type": "command", "command": f"& '{s}' --endpoint /hook/claude --timeout 62 --url '{URL}' --token-file '{t}'",
            "shell": "powershell", "onFailure": "continue", "timeout": 65}]}]}})
        self.assertFalse(self.hooks_json.exists())

    def test_old_groups_in_cmd_and_powershell_form_go(self):
        script = [str(self.script)]
        self.write_json(self.settings, self.old_claude(USER_SETTINGS, program=script))
        self.write_json(self.hooks_json, self.old_codex(USER_CODEX_HOOKS, program=script))
        self.assertEqual(self.run_tool("--hook-script", str(self.script))[0], 0)
        self.assertEqual(self.read_json(self.settings), self.installed(USER_SETTINGS, program=script))
        self.assertEqual(self.read_json(self.hooks_json), USER_CODEX_HOOKS)

    def test_the_hook_script_is_the_cmd_in_any_case(self):
        code, _, err = self.run_tool("--hook-script", str(self.root / "bin" / "agentic-complex-hook"))
        self.assertEqual(code, 2)
        self.assertIn("--hook-script must be an agentic-complex-hook.cmd", err)
        self.assertFalse(self.settings.exists())
        self.assertEqual(self.run_tool("--hook-script", str(self.root / "BIN" / "Agentic-Complex-Hook.CMD"))[0], 0)

    def test_ours_is_recognised_with_either_separator_and_in_any_case(self):
        ours = [r'"C:\Users\X\AppData\Roaming\Agentic Complex\bin\agentic-complex-hook.cmd" --endpoint /hook/codex'
                rf' --observe --timeout 0.8 --url "{URL}" --token-file "C:\L\Agentic Complex\agentd\hook.token"',
                "& 'C:/Users/X/AppData/Roaming/Agentic Complex/BIN/Agentic-Complex-Hook.CMD' --endpoint /hook/claude"
                rf" --observe --timeout 0.8 --url '{URL}' --token-file 'C:\t\hook.token'",
                rf'"C:\Python 3\python.exe" "D:\Agent D\Codex_Hook_Forward.py" --endpoint /hook/codex --observe --url {URL}',
                "& 'C:/Users/X/AppData/Roaming/Agentic Complex/BIN/Agentic-Complex-Hook.CMD' --endpoint /hook/claude"
                rf" --timeout 62 --url '{URL}' --token-file 'C:\t\hook.token'"]
        others = [ours[0].replace("agentic-complex-hook.cmd", "my-hook.cmd"), ours[3].replace(" /hook/claude", ""),
                  ours[2].replace(URL, "http://127.0.0.1:48899"), r'cmd /c "C:\bin\agentic-complex-hook.cmd" --observe --url ' + URL,
                  f"custom-logger codex_hook_forward.py --observe --url {URL}"]
        for command, expected in [*((c, True) for c in ours), *((c, False) for c in others)]:
            with self.subTest(command=command):
                group = {"hooks": [{"type": "command", "command": command}]}
                self.assertEqual(install_hooks.is_ours("PermissionRequest", group, URL), expected)
        old_hooks.WINDOWS = False
        for command in ours[:2] + ours[3:]:
            group = {"hooks": [{"type": "command", "command": command}]}
            self.assertFalse(install_hooks.is_ours("PermissionRequest", group, URL), command)

    def test_a_quote_in_the_path_is_doubled_for_powershell_and_the_entry_stays_ours(self):
        self.script = self.root / "O'Brien\u2019s Agentic Complex" / "bin" / "agentic-complex-hook.cmd"
        self.write_json(self.settings, USER_SETTINGS)
        self.run_tool("--hook-script", str(self.script))
        command = self.read_json(self.settings)["hooks"]["PermissionRequest"][-1]["hooks"][0]["command"]
        self.assertIn("O''Brien\u2019\u2019s Agentic Complex", command)
        installed = self.settings.read_bytes()
        self.assertEqual(self.run_tool("--hook-script", str(self.script))[0], 0)
        self.assertEqual(self.settings.read_bytes(), installed)
        self.assertEqual(self.run_tool("--uninstall")[0], 0)
        self.assertEqual(self.read_json(self.settings), USER_SETTINGS)

    def test_the_token_file_defaults_to_the_shells_agentd_state_dir(self):
        local = self.root / "Local"
        argv = ["--claude-settings", str(self.settings), "--codex-home", str(self.codex), "--url", URL,
                "--hook-script", str(self.script), "--target", "claude"]
        with mock.patch.dict(os.environ, {"LOCALAPPDATA": str(local)}), contextlib.redirect_stdout(io.StringIO()), \
                mock.patch("infra.paths.os", SimpleNamespace(name="nt", environ=os.environ)):  # app_state_dir reads os.name
            self.assertEqual(install_hooks.main(argv), 0)
        token = os.path.join(str(local), "Agentic Complex", "agentd", "hook.token")
        command = self.read_json(self.settings)["hooks"]["PermissionRequest"][0]["hooks"][0]["command"]
        self.assertTrue(command.endswith(f" --token-file '{token}'"), command)


class MacFormTest(InstallerCase):
    """The macOS forms, on any platform."""
    windows = False

    def test_the_cmd_is_not_the_mac_hook_script(self):
        code, _, err = self.run_tool("--hook-script", str(self.root / "bin" / "agentic-complex-hook.cmd"))
        self.assertEqual(code, 2)
        self.assertIn("--hook-script must be an agentic-complex-hook;", err)

    def test_a_user_hook_naming_the_forwarder_without_a_path_stays(self):
        user = {"hooks": [{"type": "command", "command": "custom-logger codex_hook_forward.py --endpoint /hook/claude"
                                                         f" --observe --url {URL}"}]}
        self.write_json(self.settings, {"hooks": {"Stop": [user]}})
        self.assertEqual(self.run_tool("--uninstall", "--target", "claude")[0], 0)
        self.assertEqual(self.read_json(self.settings), {"hooks": {"Stop": [user]}})


class DefaultLocationTest(unittest.TestCase):
    def test_settings_default_to_the_user_files_each_cli_reads(self):
        """~/.claude/settings.json and ~/.codex/hooks.json, where ~ is %USERPROFILE% on Windows."""
        with tempfile.TemporaryDirectory() as home, \
                mock.patch.dict(os.environ, {"HOME": home, "USERPROFILE": home}):
            self.assertEqual(os.path.expanduser("~"), home)
            for name in (".claude", ".codex"):
                os.mkdir(os.path.join(home, name))
            codex = Path(home, ".codex", "hooks.json")
            codex.write_text(json.dumps({"hooks": {"Stop": [{"hooks": [{"type": "command", "command": (
                f"/x/codex_hook_forward.py --endpoint /hook/codex --observe --url {URL}")}]}]}}), encoding="utf-8")
            script = os.path.join(home, "bin", "agentic-complex-hook.cmd" if sys.platform == "win32" else "agentic-complex-hook")
            with contextlib.redirect_stdout(io.StringIO()), \
                    mock.patch.object(install_hooks, "CLAUDE_SETTINGS", os.path.join("~", ".claude", "settings.json")):
                code = install_hooks.main(["--url", URL, "--token-file", os.path.join(home, "hook.token"),
                                           "--hook-script", script])
            self.assertEqual(code, 0)
            settings = json.loads(Path(home, ".claude", "settings.json").read_text(encoding="utf-8"))
            self.assertIn("PermissionRequest", settings["hooks"])
            self.assertFalse(codex.exists())


def windows_hook_cmd(python, flags, script):
    """The .cmd app/electron/src/common/onboarding.ts binScript writes for a path that is not ASCII, without arguments."""
    def literal(s):
        return "'" + s.replace("'", "''") + "'"
    target = " ".join([*flags, f'"{script}"'])
    command = (f"$ProgressPreference='SilentlyContinue';$p=[System.Diagnostics.Process]::new();$p.StartInfo.FileName={literal(python)};"
               f"$p.StartInfo.Arguments={literal(target + ' ')}+$env:AGENTIC_COMPLEX_ARGS;$p.StartInfo.UseShellExecute=$false;"
               "[void]$p.Start();$p.WaitForExit();exit $p.ExitCode")
    powershell = '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive'
    encoded = base64.b64encode(command.encode("utf-16-le")).decode("ascii")
    return f'@echo off\r\nset "AGENTIC_COMPLEX_ARGS=%*"\r\n{powershell} -EncodedCommand {encoded}\r\n'


@unittest.skipUnless(sys.platform == "win32", "runs PowerShell the way Claude Code runs a hook")
class WindowsHookRunTest(InstallerCase):
    def test_the_command_posts_to_agentd_from_a_support_dir_with_a_space_and_non_ascii(self):
        seen = []

        class Recorder(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((self.path, self.headers["Authorization"], self.headers.get("X-Agentd-Observe"),
                             body["session_id"]))
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
        serve_in_thread(server)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        support = self.root / "Agentic Complex 测试"
        forwarder = support / "agentd" / "codex_hook_forward.py"
        forwarder.parent.mkdir(parents=True)
        shutil.copy(AGENTD / "codex_hook_forward.py", forwarder)
        script = support / "bin" / "agentic-complex-hook.cmd"
        script.parent.mkdir()
        script.write_bytes(windows_hook_cmd(sys.executable, ["-I", "-B"], str(forwarder)).encode("ascii"))
        self.token = support / "agentd-state" / "hook.token"
        self.token.parent.mkdir()
        self.token.write_text("tok-123\n", encoding="utf-8")
        self.assertEqual(self.run_tool("--hook-script", str(script), url=f"http://127.0.0.1:{server.server_port}")[0], 0)
        [claude] = self.read_json(self.settings)["hooks"]["PermissionRequest"][0]["hooks"]
        self.assertEqual(claude["shell"], "powershell")
        # Claude Code with "shell": "powershell": pwsh.exe when present, else powershell.exe.
        runs = [(name, [shutil.which(name), "-NoProfile", "-NonInteractive", "-Command", claude["command"]])
                for name in ("pwsh", "powershell") if shutil.which(name)]
        self.assertIn("powershell", [name for name, _ in runs])
        for name, argv in runs:
            with self.subTest(shell=name):
                seen.clear()
                started = time.monotonic()
                done = subprocess.run(argv, input=b'{"session_id": "S"}', capture_output=True, timeout=30, cwd=support,
                                      creationflags=subprocess.CREATE_NO_WINDOW)
                print(f"hook run {name}: exit={done.returncode} {time.monotonic() - started:.2f}s posts={len(seen)}",
                      file=sys.stderr)
                # PowerShell passes the forwarder's reply on as a line.
                self.assertEqual((done.returncode, done.stdout.strip(), done.stderr), (0, b"{}", b""))
                self.assertEqual(seen, [("/hook/claude", "Bearer tok-123", None, "S")])


if __name__ == "__main__":
    unittest.main()
