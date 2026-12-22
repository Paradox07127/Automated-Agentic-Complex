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
from sessions.own import MODES, ClaudeProcess, CodexProcess, OwnSession, SessionManager, installed_argv, real_argv  # noqa: E402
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
                                 **({"argv": argv} if argv is not None else {}))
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
                self.assertEqual(settings["hooks"]["PermissionRequest"][0]["hooks"][0]["timeout"], 10)


class ReaderTest(OwnSessionTestCase):
    def ends_in_error(self, script):
        manager = self.manager(script_argv(script))
        session = manager.create("claude", self.folder, "x")
        self.wait(lambda: not session.busy)
        self.assertEqual(session.state, "error")

    def test_undecodable_output_ends_the_turn(self):
        self.ends_in_error("import sys; sys.stdin.readline(); sys.stdout.buffer.write(b'\\xff\\n'); sys.stdout.flush()")

    def test_an_old_process_exit_does_not_end_the_turn_that_replaced_it(self):
        manager = self.manager()
        session = OwnSession("claude", self.folder, "x")
        manager.sessions[session.session_id] = session
        old, new = unittest.mock.Mock(), unittest.mock.Mock()
        session.backend = old

        def replaced(*_):
            # message() replacing the dead process and starting a turn, between the exit's check and its end.
            session.backend, session.busy, session.run = new, True, SessionRun()
        self.broker.cancel_session = replaced
        manager.exited(session, old)
        self.assertTrue(session.busy)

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
                         stdout=subprocess.DEVNULL if sys.argv[2] == "detached" else None)
with open(sys.argv[1] + ".tmp", "w") as f:
    f.write(str(child.pid))
os.replace(sys.argv[1] + ".tmp", sys.argv[1])
'''


class ProcessGroupTest(OwnSessionTestCase):
    def child_of(self, kind):
        pid_file = Path(self.folder) / f"{kind}.pid"
        manager = self.manager(lambda *_, **__: [sys.executable, "-c", LEAVES_A_CHILD, str(pid_file), kind])
        session = manager.create("claude", self.folder, "x")
        self.wait(pid_file.exists)
        pid = int(pid_file.read_text(encoding="utf-8"))
        self.addCleanup(kill, pid)
        self.wait(lambda: session.backend is not None and not session.backend.alive())
        return manager, session, pid

    def test_close_stops_what_the_cli_left_running(self):
        manager, _, pid = self.child_of("inherits_stdout")
        manager.close(2)
        self.wait(lambda: not exists(pid))

    def test_a_cli_that_exits_takes_what_it_left_running(self):
        _, session, pid = self.child_of("detached")
        self.wait(lambda: not session.busy)
        self.wait(lambda: not exists(pid))

    def test_a_start_that_fails_after_spawn_leaves_no_child(self):
        made = []

        class Recorded(ClaudeProcess):
            def __init__(self, *args):
                super().__init__(*args)
                made.append(self)
        manager = self.manager(script_argv("import sys; sys.stdin.read()"))
        original = manager.add_line

        def add_line(session, role, text):
            if role == "user":
                raise sqlite3.OperationalError("database is locked")
            original(session, role, text)
        manager.add_line = add_line
        with unittest.mock.patch("sessions.own.ClaudeProcess", Recorded):
            session = manager.create("claude", self.folder, "x")
        self.assertEqual(session.state, "error")
        [backend] = made
        self.assertIsNotNone(backend.proc.poll())

    def test_a_group_that_cannot_be_tracked_leaves_no_child(self):
        procs = []

        def track(proc):
            procs.append(proc)
            raise OSError("job assignment failed")
        manager = self.manager(script_argv("import sys; sys.stdin.read()"))
        with unittest.mock.patch("sessions.own.track_group", track):
            session = manager.create("claude", self.folder, "x")
        self.assertEqual(session.state, "error")
        [proc] = procs
        self.assertIsNotNone(proc.poll())


# The CLI stand-in fails with a reason on stderr after one line of output.
SAYS_AND_FAILS = r'''
import json, sys
sys.stdin.readline()
sys.stderr.write("disk quota exceeded\n")
sys.stderr.flush()
print(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "hi"}]}}), flush=True)
sys.exit(1)
'''


class ProgramTest(OwnSessionTestCase):
    def test_a_program_found_outside_path_is_started_and_the_name_alone_when_none_was(self):
        argv = installed_argv({"codex": "/apps/codex"}.get)
        self.assertEqual(argv("codex"), ["/apps/codex", "app-server"])
        self.assertEqual(argv("claude", "s.json", None, mode="read_only"), real_argv("claude", "s.json", None, mode="read_only"))

    def test_a_missing_program_is_named_in_the_transcript_and_in_the_bubble(self):
        gone = str(Path(self.folder) / "gone")
        for cwd, line in ((self.folder, "这台电脑上没有找到 claude，装好它的命令行程序后再试"), (gone, "claude 启动失败（")):
            manager = self.manager(lambda *_, **__: [str(Path(self.folder) / "no-such-cli")])
            session = OwnSession("claude", cwd, "hi")
            manager.sessions[session.session_id] = session
            self.assertEqual(manager.message(session.session_id, "hi"), "failed")
            self.assertIn(line, session.last_line)
            self.assertIn(line, self.announced[-1]["detail"])

    def test_a_file_missing_while_preparing_the_start_is_not_a_missing_program(self):
        config = str(Path(self.folder) / "runtime.json")

        def argv(*_, **__):
            raise FileNotFoundError(2, "No such file or directory", config)
        manager = self.manager(argv)
        session = OwnSession("claude", self.folder, "hi")
        manager.sessions[session.session_id] = session
        self.assertEqual(manager.message(session.session_id, "hi"), "failed")
        self.assertIn("claude 启动失败（FileNotFoundError）", session.last_line)
        self.assertNotIn("没有找到", self.announced[-1]["detail"])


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
            self.wait(lambda: not session.busy)
        self.assertIn("disk I/O error", "\n".join(logs.output))
        self.assertIsNotNone(session.backend.proc.poll())
        self.assert_released(manager, session)
        del manager.add_line  # the disk has room again
        again = manager.create("claude", self.folder, "y")
        self.wait(lambda: not again.busy)
        self.assertIn("hi", [line["text"] for line in again.lines])

    def test_a_failed_start_frees_the_session_when_its_lines_cannot_be_stored(self):
        manager = self.manager(script_argv("import sys; sys.stdin.read()"))
        self.unwritable(manager, {"user", "error"})
        session = OwnSession("claude", self.folder, "x")
        manager.sessions[session.session_id] = session
        with self.assertLogs("sessions.own", "ERROR"):
            self.assertEqual(manager.message(session.session_id, "x"), "failed")
        self.assertIsNone(session.backend)
        self.assert_released(manager, session)

    def test_a_rejected_codex_turn_frees_the_session_when_its_lines_cannot_be_stored(self):
        manager = self.manager()
        self.unwritable(manager, {"error"})
        session = OwnSession("codex", self.folder, "x")
        manager.sessions[session.session_id] = session
        session.busy, session.run = True, SessionRun()
        backend = CodexProcess.__new__(CodexProcess)
        backend.manager, backend.session = manager, session
        backend.call = unittest.mock.Mock(side_effect=RuntimeError("rejected"))
        backend.stop = unittest.mock.Mock()
        session.backend = backend
        with self.assertLogs("sessions.own", "ERROR"):
            backend._start_turn("x", session.run)
        self.assert_released(manager, session)

    def test_a_turn_end_the_session_row_cannot_record_still_releases_and_settles(self):
        tasks = self.ledger("failed", "interrupted")
        for status, task_state in (("failed", "failed"), ("interrupted", "cancelled")):
            with self.subTest(status):
                manager = self.manager()
                manager.tasks = tasks
                session = OwnSession("claude", self.folder, "x")
                session.origin, session.dispatch_turn = status, True
                manager.sessions[session.session_id] = session
                tasks.transition(status, "running", session_id=session.session_id)
                session.busy, session.run = True, SessionRun()
                manager.cancel_computer = unittest.mock.Mock()
                manager.store = unittest.mock.Mock(_idle_lock=threading.Lock(),
                                                   execute=unittest.mock.Mock(
                                                       side_effect=sqlite3.OperationalError("database or disk is full")))
                with self.assertLogs("sessions.own", "ERROR"):
                    manager.turn_ended(session, status, "boom")
                self.assertFalse(session.busy)
                manager.cancel_computer.assert_called_once_with(session, "own_turn_end")
                self.assertEqual(tasks.get(status)["state"], task_state)
                if status == "failed":
                    self.assertEqual(self.announced[-1]["kind"], "dispatch_failed")


class AdmissionTest(OwnSessionTestCase):
    def test_reset_admits_no_session_after_its_snapshot(self):
        tasks = self.ledger("t1")
        manager = self.manager()
        manager.tasks = tasks
        made, errors = [], []
        original = manager._stop

        def paused(timeout):
            original(timeout)
            try:
                manager.create("claude", self.folder, "late", origin="t1")
            except RuntimeError as error:
                errors.append(error)
        manager._stop = paused
        with unittest.mock.patch("sessions.own.ClaudeProcess", lambda *args: made.append(args)):
            manager.stop_all(0)
        self.assertEqual((made, len(errors), manager.sessions), ([], 1, {}))
        task = tasks.get("t1")
        self.assertEqual((task["state"], task["result"]), ("cancelled", {"reason": "closed"}))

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

    def test_a_file_change_without_its_kind_is_declined(self):
        self.backend.changes["f1"] = [{"path": "/repo/a.txt", "diff": "+a"}]
        with self.assertLogs("sessions.own", "ERROR"):
            _, reply = self.answer("item/fileChange/requestApproval", {"itemId": "f1"})
        self.assertEqual(reply["result"], {"decision": "decline"})

    def test_a_request_handled_after_its_turn_ended_is_declined(self):
        self.manager_.turn_ended(self.session, "completed", None)
        _, reply = self.answer("item/commandExecution/requestApproval", {"itemId": "c1", "command": "ls"})
        self.assertEqual(reply["result"], {"decision": "decline"})
        self.assertEqual(self.broker.pending(), [])


if __name__ == "__main__":
    unittest.main()
