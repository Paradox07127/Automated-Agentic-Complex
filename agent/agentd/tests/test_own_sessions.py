import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.own import SessionRun  # noqa: E402
from sessions.own import MODES, CodexProcess, OwnSession, SessionManager  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
from support import exists, kill, program  # noqa: E402
from tool_gateway.computer_use import SERVER_NAME  # noqa: E402

HOOK = "hook-token"


def script_argv(script):
    return lambda *_, **__: [sys.executable, "-c", script]


class OwnSessionTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.folder = self.tmp.name
        self.broker = ApprovalBroker()
        self.announced = []

    def manager(self, argv=None):
        manager = SessionManager(self.broker, self.announced.append, Path(self.folder), "http://127.0.0.1:1", HOOK, 10,
                                 store=open_store(Path(self.folder) / "own.sqlite"),
                                 **({"argv": argv} if argv is not None else {}))
        self.addCleanup(manager.store.close)
        self.addCleanup(manager.close, 0)
        return manager

    def ledger(self, *task_ids):
        db = open_store(Path(self.folder) / "tasks.sqlite")
        self.addCleanup(db.close)
        tasks = TaskLedger(db)
        for task_id in task_ids:
            tasks.create(task_id, "claude", self.folder, "t", "read_only")
            tasks.transition(task_id, "approved")
        return tasks

    def wait(self, predicate, timeout=5.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.02)
        self.fail("timed out")


class PermissionSettingsTest(OwnSessionTestCase):
    def test_each_mode_asks_for_what_it_does_not_grant(self):
        manager = self.manager()
        expected = {"read_only": ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"], "workspace_write": []}
        self.assertEqual(set(manager.settings_paths), set(MODES))
        for mode, ask in expected.items():
            with self.subTest(mode=mode):
                settings = json.loads(manager.settings_paths[mode].read_text(encoding="utf-8"))
                self.assertEqual(settings["permissions"], {"ask": ask})


class ReaderTest(OwnSessionTestCase):
    def ends_in_error(self, script):
        manager = self.manager(script_argv(script))
        said = len(self.announced)
        session = manager.create("claude", self.folder, "x")
        self.wait(lambda: len(self.announced) > said)
        self.assertEqual((session.busy, session.state), (False, "error"))

    def test_stderr_tail_is_masked_and_keeps_the_end_of_a_long_line(self):
        script = ("import sys; sys.stderr.write('key sk-ant-abc123secret refused\\n' + 'x' * 100000 + ' final reason');"
                  " sys.stderr.flush(); sys.exit(1)")
        with self.assertLogs("sessions.own", "WARNING") as logs:
            self.ends_in_error(script)
        said = json.dumps([logs.output, self.announced])
        self.assertNotIn("sk-ant-abc123secret", said)
        self.assertTrue(self.announced[-1]["detail"].endswith("final reason"))
        script = "import sys; sys.stderr.write('key sk-ant-abc123secret refused\\n'); sys.stderr.flush(); sys.exit(1)"
        with self.assertLogs("sessions.own", "WARNING") as logs:
            self.ends_in_error(script)
        self.assertNotIn("sk-ant-abc123secret", json.dumps([logs.output, self.announced]))


# The CLI stand-in starts a child that outlives it, writes its pid to argv[1], and exits.
LEAVES_A_CHILD = r'''
import os, subprocess, sys
sys.stdin.readline()
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"],
                         stdout=subprocess.DEVNULL)
with open(sys.argv[1] + ".tmp", "w") as f:
    f.write(str(child.pid))
os.replace(sys.argv[1] + ".tmp", sys.argv[1])
'''


class ProcessGroupTest(OwnSessionTestCase):
    def test_a_cli_that_exits_takes_what_it_left_running(self):
        pid_file = Path(self.folder) / "child.pid"
        manager = self.manager(lambda *_, **__: [sys.executable, "-c", LEAVES_A_CHILD, str(pid_file)])
        session = manager.create("claude", self.folder, "x")
        self.wait(pid_file.exists)
        pid = int(pid_file.read_text(encoding="utf-8"))
        self.addCleanup(kill, pid)
        self.wait(lambda: not session.busy)
        self.wait(lambda: not exists(pid))


# The CLI stand-in fails with a reason on stderr after one line of output.
SAYS_AND_FAILS = r'''
import json, sys
sys.stdin.readline()
sys.stderr.write("disk quota exceeded\n")
sys.stderr.flush()
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "hi"}]}}), flush=True)
sys.exit(1)
'''


class UnwritableTranscriptTest(OwnSessionTestCase):
    def unwritable(self, manager, roles):
        original = manager.add_line

        def add_line(session, role, text):
            if role in roles:
                raise sqlite3.OperationalError("disk I/O error")
            original(session, role, text)
        manager.add_line = add_line

    def assert_released(self, manager, session):
        self.assertFalse(session.busy)
        self.assertEqual(session.state, "error")
        self.assertEqual(self.announced[-1]["kind"], "session_failed")
        self.assertEqual(manager.manage(session.session_id, {"expected_version": session.revision}, delete=True),
                         (200, {"deleted": True}))

    def test_a_cli_exit_frees_the_session_when_its_lines_cannot_be_stored(self):
        cli = program(self.folder, "claude", Path(self.folder) / "says_and_fails.py")
        (Path(self.folder) / "says_and_fails.py").write_text(SAYS_AND_FAILS, encoding="utf-8")
        manager = self.manager(lambda *_, **__: [cli])
        self.unwritable(manager, {"agent", "error"})
        with self.assertLogs("sessions.own", "ERROR") as logs:
            session = manager.create("claude", self.folder, "x")
            self.wait(lambda: self.announced)
        self.assertIn("disk I/O error", "\n".join(logs.output))
        self.assertIsNotNone(session.backend.proc.poll())
        self.assert_released(manager, session)
        del manager.add_line  # the disk has room again
        again = manager.create("claude", self.folder, "y")
        self.wait(lambda: not again.busy)
        self.assertIn("hi", [line["text"] for line in manager.lines(again.session_id, 0)[0]])


class AdmissionTest(OwnSessionTestCase):
    def test_a_dispatched_task_does_not_stay_running_after_close(self):
        tasks = self.ledger("t1")
        manager = self.manager()
        manager.tasks = tasks
        manager.close(0)
        with self.assertRaises(RuntimeError):
            manager.create("claude", self.folder, "late", origin="t1")
        self.assertEqual(tasks.get("t1")["state"], "cancelled")


class CodexApprovalTest(OwnSessionTestCase):
    def setUp(self):
        super().setUp()
        self.manager_ = self.manager()
        self.session = OwnSession("codex", self.folder, "x")
        self.session.native_id = "thr-1"
        self.manager_.sessions[self.session.session_id] = self.session
        self.session.busy, self.session.run = True, SessionRun()
        self.session.run.phase = "running"
        self.backend = CodexProcess.__new__(CodexProcess)
        self.backend.manager, self.backend.session, self.backend.changes = self.manager_, self.session, {}
        self.written = []
        self.backend.write = self.written.append

    def answer(self, method, params, decision=None):
        """Codex's request answered on its own thread; decision answers the card it opens, if any."""
        message = {"id": 7, "method": method, "params": params}
        thread = threading.Thread(target=self.backend._approval, args=(message, self.session.run))
        thread.start()
        card = None
        if decision is not None:
            self.wait(self.broker.pending)
            [card] = self.broker.pending()
            self.broker.decide(card["request_id"], card["generation"], decision)
        thread.join(5)
        self.assertFalse(thread.is_alive())
        [reply] = self.written
        self.assertEqual(reply["id"], 7)
        return card, reply

    def test_a_permissions_request_too_long_to_show_is_declined(self):
        permissions = {"fileSystem": {"write": [f"/repo/dir{i}" for i in range(1000)]}}
        _, reply = self.answer("item/permissions/requestApproval", {"reason": "needs write", "permissions": permissions})
        self.assertEqual(reply["result"], {"permissions": {}, "scope": "turn"})
        self.assertEqual(self.broker.pending(), [])

    def test_a_form_with_fields_is_declined_without_a_card(self):
        _, reply = self.answer("mcpServer/elicitation/request", {
            "serverName": "other", "message": "Your name?", "mode": "form",
            "requestedSchema": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}})
        self.assertEqual(reply["result"], {"action": "decline", "content": None})
        self.assertEqual(self.broker.pending(), [])

    def test_an_unbound_desktop_server_request_is_declined_without_a_card(self):
        for params in ({"threadId": "thr-other", "mode": "form", "requestedSchema": {"type": "object", "properties": {}},
                        "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_params": {"action": "click"}}},
                       {"threadId": "thr-1", "mode": "url", "url": "https://example.com"}):
            with self.subTest(params["mode"]):
                self.written.clear()
                _, reply = self.answer("mcpServer/elicitation/request", {"serverName": SERVER_NAME, "message": "act",
                                                                         **params})
                self.assertEqual(reply["result"], {"action": "decline", "content": None})
                self.assertEqual(self.broker.pending(), [])

    def test_a_request_handled_after_its_turn_ended_is_declined(self):
        self.manager_.turn_ended(self.session, "completed", None)
        _, reply = self.answer("item/commandExecution/requestApproval", {"itemId": "c1", "command": "ls"})
        self.assertEqual(reply["result"], {"decision": "decline"})
        self.assertEqual(self.broker.pending(), [])


if __name__ == "__main__":
    unittest.main()
