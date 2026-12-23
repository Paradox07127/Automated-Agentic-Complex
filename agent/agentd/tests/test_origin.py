import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import codex_hook_forward  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.tokens import write_secret  # noqa: E402
from support import deny_blacklist, enable_plugins, environment_proxy, serve_in_thread, wait_for  # noqa: E402

HOOK, UI = "hook-token", "ui-token"


# A process on a fresh pty (the agent) runs a hook whose stdin/stdout (and maybe stderr) are not the terminal.
TTY_PROBE = r"""
import json, os, pty, sys
sys.path.insert(0, sys.argv[1])
keep_stderr, out = sys.argv[2] == "1", sys.argv[3]
pid, master = pty.fork()
if pid == 0:
    expected = os.ttyname(0)
    hook = os.fork()
    if hook == 0:
        null = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1) if keep_stderr else (0, 1, 2):
            os.dup2(null, fd)
        import codex_hook_forward
        with open(out, "w") as stream:
            json.dump({"expected": expected, "got": codex_hook_forward._tty()}, stream)
        os._exit(0)
    os.waitpid(hook, 0)
    os._exit(0)
try:
    while os.read(master, 1024):
        pass
except OSError:
    pass
os.waitpid(pid, 0)
"""


class TtyTest(unittest.TestCase):
    def probe(self, keep_stderr):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "tty.json"
            subprocess.run([sys.executable, "-c", TTY_PROBE, str(Path(codex_hook_forward.__file__).parent),
                            "1" if keep_stderr else "0", str(out)], timeout=20, check=True)
            return json.loads(out.read_text(encoding="utf-8"))

    @unittest.skipIf(sys.platform == "win32", "Windows has no pty or tty devices; origin reads no terminal device there")
    def test_hook_reports_the_real_terminal_device(self):
        for keep_stderr in (False, True):
            with self.subTest(keep_stderr=keep_stderr):
                result = self.probe(keep_stderr)
                self.assertRegex(result["expected"], r"^/dev/(?:tty[a-z]\w*|pts/\d+)$")
                self.assertEqual(result["got"], result["expected"])


class OriginTest(unittest.TestCase):
    # pid -> (parent pid, exe): the agent 10 runs in pwsh 9 inside Windows Terminal 8; VS Code 30 and Cursor 40 run too.
    TREE = {10: (9, "claude.exe"), 9: (8, "pwsh.exe"), 8: (1, "windowsterminal.exe"), 1: (0, "explorer.exe"),
            30: (1, "code.exe"), 40: (1, "cursor.exe")}

    def host(self, tree, born=None):
        def depth(pid):
            return 1 + depth(tree[pid][0]) if pid in tree else 0
        born = born or {pid: depth(pid) for pid in tree}  # a parent always started before its child
        return codex_hook_forward._windows_host(10, tree, born.get)

    def test_windows_host_is_the_nearest_ancestor_past_the_shells(self):
        self.assertEqual(self.host(self.TREE), "windowsterminal.exe")
        self.assertEqual(self.host({**self.TREE, 9: (40, "pwsh.exe"), 40: (1, "cursor.exe")}), "cursor.exe")

    def test_windows_host_is_none_unless_an_ancestor_hosts_the_session(self):
        cases = {"started from Explorer": {**self.TREE, 9: (1, "pwsh.exe")},
                 "a terminal started from Windows Terminal": {**self.TREE, 9: (20, "pwsh.exe"), 20: (21, "wezterm-gui.exe"),
                                                             21: (8, "pwsh.exe")},
                 "parent gone": {**self.TREE, 9: (99, "pwsh.exe")}}
        for name, tree in cases.items():
            with self.subTest(name):
                self.assertIsNone(self.host(tree))

    def test_windows_host_ignores_a_parent_pid_reused_after_its_child_started(self):
        """The pwsh that started the agent is gone and Cursor got its pid: the session is not Cursor's."""
        tree = {**self.TREE, 10: (40, "claude.exe")}
        self.assertIsNone(self.host(tree, {10: 5, 40: 7, 1: 0}))
        self.assertIsNone(self.host(self.TREE, {10: 5, 9: 4, 1: 0}))  # Windows Terminal cannot be opened

    def test_windows_origin_names_the_host_over_term_program(self):
        with mock.patch.object(codex_hook_forward.os, "name", "nt"), \
                mock.patch.object(codex_hook_forward, "_agent_pid", return_value=10), \
                mock.patch.object(codex_hook_forward, "_windows_host", return_value="cursor.exe") as host:
            origin = codex_hook_forward.origin({"TERM_PROGRAM": "vscode"})
            self.assertEqual((origin["kind"], origin["term_program"]), ("terminal", "cursor.exe"))
            host.return_value = None
            origin = codex_hook_forward.origin({"TERM_PROGRAM": "vscode"})
            self.assertEqual((origin["kind"], origin["term_program"]), ("unknown", "vscode"))
        host.assert_called_with(10)

    @unittest.skipUnless(sys.platform == "win32", "reads real Windows process start times")
    def test_windows_started_orders_a_child_after_its_parent(self):
        child = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"], stdin=subprocess.PIPE,
                                 creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            parent, born = codex_hook_forward._windows_started(os.getpid()), codex_hook_forward._windows_started(child.pid)
            self.assertIsInstance(parent, int)
            self.assertLessEqual(parent, born)
        finally:
            child.communicate(b"", timeout=30)

    @unittest.skipUnless(sys.platform == "win32", "walks the real Windows process tree")
    def test_windows_pid_skips_the_real_cmd_and_powershell(self):
        """A hook started through cmd.exe or powershell.exe records this test's own python.exe, which outlives them."""
        with tempfile.TemporaryDirectory() as tmp:
            probe = Path(tmp) / "probe.py"
            probe.write_text("import os, sys\nsys.path.insert(0, sys.argv[1])\nimport codex_hook_forward\n"
                             "print(os.getppid(), codex_hook_forward._agent_pid())\n", encoding="utf-8")
            agentd = str(Path(codex_hook_forward.__file__).parent)
            # A venv's python.exe starts the base one as its child: the probe would record that launcher.
            python = getattr(sys, "_base_executable", sys.executable)
            powershell = Path(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "WindowsPowerShell", "v1.0",
                              "powershell.exe")
            runs = {"cmd": f'cmd.exe /d /s /c ""{python}" -I "{probe}" "{agentd}""',
                    "powershell": [str(powershell), "-NoProfile", "-NonInteractive", "-Command",
                                   f"& '{python}' -I '{probe}' '{agentd}'"]}
            for name, argv in runs.items():
                with self.subTest(shell=name):
                    done = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
                                          creationflags=subprocess.CREATE_NO_WINDOW)
                    self.assertEqual(done.returncode, 0, done.stderr)
                    parent, agent = map(int, done.stdout.split())
                    self.assertNotEqual(parent, os.getpid())
                    self.assertEqual(agent, os.getpid())


class OriginServerTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "coding_sessions")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        self.server.state_dir = Path(self.tmp.name)
        deny_blacklist(self.server.state_dir / "blacklist.json")
        from sessions.own import SessionManager
        self.server.sessions = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name),
                                              f"http://127.0.0.1:{self.server.server_port}", HOOK, hook_timeout=10)
        serve_in_thread(self.server)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.token = Path(self.tmp.name) / "hook.token"
        write_secret(self.token, HOOK + "\n")

    def forward(self, endpoint, payload, env):
        argv = ["--url", f"http://127.0.0.1:{self.server.server_port}", "--token-file", str(self.token),
                "--endpoint", endpoint]
        with mock.patch.dict("os.environ", env, clear=True), \
                mock.patch.object(codex_hook_forward, "_tty", return_value="/dev/ttys009"), \
                mock.patch.object(codex_hook_forward, "_windows_host", return_value="windowsterminal.exe"):
            return codex_hook_forward.main(argv, io.BytesIO(json.dumps(payload).encode()), io.BytesIO())

    def sessions(self):
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        conn.request("GET", "/sessions", headers={"Authorization": f"Bearer {UI}"})
        data = json.loads(conn.getresponse().read())
        conn.close()
        return {s["session_id"]: s for s in data["sessions"]}

    def ask(self, session, env):
        """Forwards a PermissionRequest with env's origin and denies its card; the forwarder's exit code."""
        payload = {"hook_event_name": "PermissionRequest", "session_id": session, "cwd": "/repo", "tool_name": "Bash",
                   "tool_input": {"command": "ls"}}
        result = {}
        thread = threading.Thread(target=lambda: result.update(code=self.forward("/hook/claude", payload, env)))
        thread.start()
        cards = wait_for(self.server.broker.pending)
        self.assertTrue(cards)
        self.server.broker.decide(cards[0]["request_id"], cards[0]["generation"], "deny")
        thread.join(5)
        return result["code"]

    def log(self, payload):
        """payload as the session log gives it: without an origin."""
        self.server.observe_agent_event(normalize_claude(payload), payload, logged=True)

    def test_forwarded_origin_is_listed_and_the_last_one_wins(self):
        self.assertEqual(self.ask("T", {"TERM_PROGRAM": "Apple_Terminal"}), 0)
        self.assertEqual(self.sessions()["claude:T"]["origin"]["kind"], "terminal")
        self.ask("T", {"TMUX": "/tmp/tmux-501/default,1,0", "TMUX_PANE": "%1"})
        origin = self.sessions()["claude:T"]["origin"]
        tty = None if sys.platform == "win32" else "/dev/ttys009"
        self.assertEqual((origin["kind"], origin["tmux_pane"], origin["tty"]), ("tmux", "%1", tty))
        self.log({"hook_event_name": "Stop", "session_id": "T"})
        self.assertEqual(self.sessions()["claude:T"]["origin"]["kind"], "tmux")


class FailOpenTest(unittest.TestCase):
    """The forwarder never slows the agent down: exit 0, nothing printed, within its time budget."""
    PAYLOAD = json.dumps({"hook_event_name": "PreToolUse", "session_id": "F", "tool_name": "Bash"}).encode()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.token = Path(self.tmp.name) / "hook.token"
        write_secret(self.token, HOOK + "\n")

    def listener(self, listen=True):
        """listen=False: a port nothing listens on (a bound socket without listen() is not refused on macOS)."""
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        if listen:
            sock.listen(4)
            self.addCleanup(sock.close)
        else:
            sock.close()
        return sock, url

    def run_forwarder(self, url, token=None, stdin=PAYLOAD, *, http_timeout=0.8):
        """The script as a hook runs it: its own process, stdin, stdout and stderr on pipes."""
        start = time.monotonic()
        done = subprocess.run([sys.executable, "-I", codex_hook_forward.__file__, "--url", url, "--token-file",
                               str(token or self.token), "--endpoint", "/hook/claude", "--timeout", str(http_timeout)],
                              input=stdin, capture_output=True, timeout=10)
        return (done.returncode, done.stdout, done.stderr), time.monotonic() - start

    def test_hung_agentd_returns_within_a_second(self):
        _, url = self.listener()  # the backlog accepts; nothing ever answers
        # Leave room for process startup and the terminal probe inside the wall-clock assertion.
        result, elapsed = self.run_forwarder(url, http_timeout=0.4)
        self.assertEqual(result, (0, b"", b""))
        self.assertLess(elapsed, 1.0)

    def test_missing_or_unreadable_token_prints_nothing(self):
        _, url = self.listener()
        unreadable = Path(self.tmp.name) / "locked.token"
        write_secret(unreadable, HOOK)
        unreadable.chmod(0)
        for token in (Path(self.tmp.name) / "missing.token", unreadable, Path(self.tmp.name)):
            with self.subTest(token=token.name):
                self.assertEqual(self.run_forwarder(url, token=token)[0], (0, b"", b""))

    def test_agentd_is_never_reached_through_a_proxy_of_the_environment(self):
        proxied = environment_proxy(self)  # the hook's payload holds what the user asked the agent
        _, url = self.listener(listen=False)
        with self.assertRaises(OSError):
            codex_hook_forward.forward(self.PAYLOAD, url, HOOK, 0.5)
        self.assertFalse(proxied())

    def test_slow_ps_is_cut_short(self):
        bin_dir = Path(self.tmp.name) / "bin"
        bin_dir.mkdir()
        (bin_dir / "ps").write_text("#!/bin/sh\nexec /bin/sleep 5\n", encoding="utf-8")
        (bin_dir / "ps").chmod(0o755)
        start = time.monotonic()
        with mock.patch.dict("os.environ", {"PATH": f"{bin_dir}:{os.environ.get('PATH', '')}"}), \
                mock.patch.object(codex_hook_forward.os, "isatty", return_value=False):
            self.assertIsNone(codex_hook_forward.origin({})["tty"])
        self.assertLess(time.monotonic() - start, 0.4)


if __name__ == "__main__":
    unittest.main()
