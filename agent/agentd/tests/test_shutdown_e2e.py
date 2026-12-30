"""A real agentd on a free port leaves no own-session process behind when it is stopped or its parent dies."""
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

import support
from character_agent.services.jobs import JobStore
from character_agent.services.settings import DEFAULTS
from infra import paths
from infra.store import open_store
from personal.memory import Memory
from runner_fixture import FIXTURES
from support import exists, kill

AGENTD = Path(__file__).resolve().parents[1] / "server.py"
# Stands in for `claude` on PATH: starts a grandchild, records both pids in $G12_PIDS, then waits on stdin.
FAKE_CLAUDE = """
import os, subprocess, sys
if "-p" not in sys.argv:  # agentd's runtime probes (auth status, --version) also find this claude
    sys.exit(0)
pids = [os.getpid(), subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(60)"]).pid]
path = os.environ["G12_PIDS"]
with open(path + ".tmp", "w") as f:
    f.write(" ".join(map(str, pids)))
os.replace(path + ".tmp", path)
sys.stdin.read()
"""
# The same for work: it is there and signed in, asks before a command when agentd's engine runs it, and else works for ever.
WORKING_CLAUDE = """
import os, runpy, sys
if "--version" in sys.argv:
    print("2.1.327 (Claude Code)")
elif "--help" in sys.argv:
    print("--input-format --output-format")
elif "auth" in sys.argv:
    print('{"loggedIn": true, "authMethod": "claude.ai"}')
else:
    with open(os.environ["G12_PIDS"], "a") as f:
        f.write(str(os.getpid()) + "\\n")
    os.environ["FAKE_CLAUDE_SCRIPT"] = "permission" if "--permission-prompt-tool" in sys.argv else "works"
    runpy.run_path(%r, run_name="__main__")
""" % str(FIXTURES / "fake_claude_cli.py")
# Starts agentd (argv[1:]) with its output on stderr, prints its pid and waits for it.
PARENT = "import os, subprocess, sys; p = subprocess.Popen([*sys.argv[1:], '--parent-pid', str(os.getpid())], stdout=sys.stderr); print(p.pid, flush=True); p.wait()"


class ShutdownEndToEndTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32", prefix="efg12-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "bin").mkdir()
        (self.root / "ledger").mkdir()
        script = self.root / "fake_claude.py"
        script.write_text(FAKE_CLAUDE, encoding="utf-8")
        support.program(self.root / "bin", "claude", script)
        self.pids_file = self.root / "pids"
        # On Windows without the user's own directories, where a real Claude Code can be.
        rest = os.path.join(os.environ["SystemRoot"], "System32") if os.name == "nt" else os.environ.get("PATH", "")
        self.env = support.home_env(self.root / "home", PATH=f"{self.root / 'bin'}{os.pathsep}{rest}", G12_PIDS=str(self.pids_file),
                                    **dict.fromkeys(("APPDATA", "LOCALAPPDATA"), str(self.root / "home")))
        self.argv = [sys.executable, str(AGENTD), "--port", "0", "--state-dir", str(self.root / "state"),
                     *support.saved_config(self.root, proactive_speech=False), "--plugin-on", "coding_sessions",
                     "--plugin-off", "light_ai"]  # with it on, a session runs the best Claude Code installed here
        self.log = open(self.root / "agentd.log", "wb")
        self.addCleanup(self.log.close)
        self.started = []  # every pid this test may leave behind; killed in cleanup
        self.children = []  # those of them that are this process's own, as Popen

    def tearDown(self):
        for pid in set(self.started):  # Windows refuses to end one that is ending
            kill(pid)
        for agentd in self.children:  # until it is waited for, a killed child still counts as there
            agentd.wait(5)
        deadline = time.monotonic() + 5
        while any(map(exists, self.started)) and time.monotonic() < deadline:
            time.sleep(0.02)

    def output(self):
        self.log.flush()
        return (self.root / "agentd.log").read_text(errors="replace", encoding="utf-8")

    def wait(self, predicate, timeout, what):
        deadline = time.monotonic() + timeout
        while not predicate():
            if time.monotonic() > deadline:
                self.fail(f"{what}\n{self.output()}")
            time.sleep(0.05)

    def call(self, method, path, body=None):
        runtime = json.loads((self.root / "state" / "ui-runtime.json").read_text(encoding="utf-8"))
        conn = http.client.HTTPConnection("127.0.0.1", int(runtime["base_url"].rsplit(":", 1)[1]), timeout=10)
        conn.request(method, path, body and json.dumps(body),
                     {"Authorization": f"Bearer {runtime['ui_token']}", "Content-Type": "application/json"})
        response = conn.getresponse()
        answer = json.loads(response.read())
        conn.close()
        return response.status, answer

    def open_session(self):
        """Start one own Claude session over HTTP; the pids its fake claude recorded."""
        self.wait((self.root / "state" / "ui-runtime.json").exists, 15, "agentd did not start")
        self.assertEqual(self.call("POST", "/sessions", {"target": "claude", "cwd": str(self.root), "prompt": "等着"})[0], 201)
        self.wait(self.pids_file.exists, 10, "the fake claude did not start")
        pids = [int(pid) for pid in self.pids_file.read_text(encoding="utf-8").split()]
        self.started += pids
        self.assertTrue(all(map(exists, pids)))
        return pids

    def assertGone(self, pids, within=1.0):
        # An orphaned process is reaped by launchd, not at once.
        deadline = time.monotonic() + within
        while (alive := [pid for pid in pids if exists(pid)]) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(alive, [], self.output())

    def test_a_stop_request_leaves_no_child_behind(self):
        agentd = subprocess.Popen([*self.argv, "--parent-pid", str(os.getpid())], stdin=subprocess.PIPE, stdout=self.log,
                                  stderr=subprocess.STDOUT, env=self.env, cwd=str(AGENTD.parent))
        self.started.append(agentd.pid)
        self.children.append(agentd)
        self.addCleanup(agentd.stdin.close)
        pids = self.open_session()
        start = time.monotonic()
        if os.name == "nt":
            agentd.stdin.close()  # as the shell asks it to stop
        else:
            agentd.terminate()
        agentd.wait(8)
        self.assertLess(time.monotonic() - start, 8)
        self.assertGone(pids)

    def test_parent_exit_leaves_no_child_behind(self):
        parent = subprocess.Popen([sys.executable, "-c", PARENT, *self.argv], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=self.log, env=self.env, cwd=str(AGENTD.parent))
        self.started.append(parent.pid)
        self.addCleanup(parent.stdout.close)
        self.addCleanup(parent.stdin.close)  # open until the end, so only the parent's death can stop agentd
        agentd = int(parent.stdout.readline())
        self.started.append(agentd)
        pids = self.open_session()
        parent.kill()
        parent.wait(5)
        self.wait(lambda: not exists(agentd), 8, "agentd outlived its parent")
        self.assertGone(pids)

    def test_work_under_way_when_agentd_is_told_to_quit_goes_on_after_the_next_start(self):
        claude = support.program(self.root / "bin", "claude", self.root / "fake_claude.py")
        (self.root / "fake_claude.py").write_text(WORKING_CLAUDE, encoding="utf-8")
        state = self.root / "state"
        paths.character_runtime(state).parent.mkdir(parents=True)
        paths.character_runtime(state).write_text(json.dumps(
            {**DEFAULTS, "backend": "claude", "runtime_source": "local", "executable": claude, "approval_mode": "ask"}), encoding="utf-8")
        payload = {"engine": "claude", "folder": str(self.root), "instruction": "tidy up", "user_request": "tidy up", "changes_files": True,
                   "cwd_from": None, "source_run_id": None, "character_id": "aster"}
        with closing(open_store(paths.agentd_db(state))) as db:
            store = JobStore(Memory(db))
            coding = store.submit("coding", {**payload, "mode": "workspace_write", "once": True})["job_id"]
            unanswered = store.submit("unanswered", {**payload, "mode": None}, state="waiting_user")["job_id"]
        argv = [*self.argv[:-2], "--plugin-on", "personal_agent", "--parent-pid", str(os.getpid())]

        def start():
            agentd = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=self.log, stderr=subprocess.STDOUT, env=self.env, cwd=str(AGENTD.parent))
            self.started.append(agentd.pid)
            self.children.append(agentd)
            self.addCleanup(agentd.stdin.close)
            self.wait((state / "ui-runtime.json").exists, 60, "agentd did not start")
            return agentd

        def listed():
            return {work["id"]: (work["state"], work["reason"]) for work in self.call("GET", "/work")[1]["work"]}

        def at_work():
            """Hers waits at a command it asks about, the coding session works."""
            under_way = listed()
            self.started += map(int, self.pids_file.read_text(encoding="utf-8").split()) if self.pids_file.exists() else ()
            return (under_way[hers], under_way[coding]) == (("waiting", None), ("running", None)) \
                and any(session["state"] == "thinking" for session in self.call("GET", "/sessions")[1]["sessions"])
        agentd = start()
        [timed] = self.call("POST", "/timed", {"does": "work", "text": "hers", "instruction": "tidy up", "clock": "04:00", "days": [1]})[1].values()
        hers = self.call("POST", f"/timed/{timed['id']}/run")[1]["job_id"]
        self.wait(at_work, 60, "the work did not begin")
        by_hand = self.call("POST", "/sessions", {"target": "claude", "cwd": str(self.root), "prompt": "等着"})[1]["session_id"]
        self.wait(lambda: listed()[by_hand] == ("running", None), 10, "the user's session did not begin")
        agentd.stdin.close() if os.name == "nt" else agentd.terminate()
        agentd.wait(20)
        (state / "ui-runtime.json").unlink(missing_ok=True)
        start()
        self.assertEqual(listed(), {hers: ("stopped", "shutdown"), coding: ("stopped", "shutdown"), by_hand: ("stopped", "restart"),
                                    unanswered: ("waiting", None)}, self.output())
        for ident in (hers, coding):
            self.assertEqual(self.call("POST", f"/work/{ident}/send", {"text": "go on"})[1], {"id": ident, "sent": "resumed"})
        self.wait(at_work, 30, "the work did not go on")
