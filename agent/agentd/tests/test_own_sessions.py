from concurrent.futures import Future
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import fingerprint  # noqa: E402
from sessions.own import ClaudeBackend, CodexBackend, OwnSession, SessionManager, SessionRun, real_argv  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
from support import exists, kill, program  # noqa: E402
from tool_gateway.computer_use import ComputerControlConfig, SERVER_NAME  # noqa: E402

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
        manager = SessionManager(self.broker, self.announced.append, Path(self.folder), "http://127.0.0.1:1", HOOK,
                                 store=open_store(Path(self.folder) / "own.sqlite"),
                                 **({"argv": argv} if argv is not None else {}))
        self.addCleanup(manager.store.close)
        self.addCleanup(manager.close, 0)
        return manager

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
        for mode, ask in expected.items():
            with self.subTest(mode=mode):
                settings = json.loads(manager.settings_paths[mode].read_text(encoding="utf-8"))
                self.assertEqual(settings["permissions"], {"ask": ask})


class ReaderTest(OwnSessionTestCase):
    def test_stderr_tail_is_masked_and_keeps_the_end_of_a_long_line(self):
        script = ("import sys; sys.stderr.write('key sk-ant-abc123secret refused\\n' + 'x' * 100000 + ' final reason');"
                  " sys.stderr.flush(); sys.exit(1)")
        send = ClaudeBackend.send
        def late(backend, text):  # it failed before the turn was sent
            self.wait(lambda: backend.client.closed)
            send(backend, text)
        with self.assertLogs("sessions.own", "WARNING") as logs, patch.object(ClaudeBackend, "send", late):
            session = self.manager(script_argv(script)).create("claude", self.folder, "x")
            self.wait(lambda: self.announced)
        self.assertEqual((session.busy, session.state), (False, "error"))
        said = json.dumps([logs.output, self.announced])
        self.assertNotIn("sk-ant-abc123secret", said)
        self.assertTrue(self.announced[-1]["detail"].endswith("final reason"))

    def test_a_cli_that_is_gone_before_its_session_holds_it_is_told(self):
        manager, start = self.manager(script_argv("import sys; sys.exit(3)")), ClaudeBackend.__init__
        exited, gone = manager.exited, threading.Event()
        def tell(*args):
            exited(*args)
            gone.set()
        manager.exited = tell
        def late(*args):
            start(*args)
            gone.wait(5)
        with patch.object(ClaudeBackend, "__init__", late):
            session = manager.create("claude", self.folder, "x")
        self.wait(lambda: self.announced)
        self.assertEqual((session.busy, session.state), (False, "error"))

    def test_a_cli_that_exits_without_a_word_is_told_with_its_code(self):
        self.manager(script_argv("import sys; sys.stdin.readline(); sys.exit(3)")).create("claude", self.folder, "x")
        self.wait(lambda: self.announced)
        self.assertIn("3", self.announced[-1]["detail"])

    def test_a_cli_found_on_path_gets_its_arguments_whole(self):
        script = Path(self.folder) / "says_its_arguments.py"
        script.write_text(SAYS_ITS_ARGUMENTS, encoding="utf-8")
        program(self.folder, "claude", script)
        args = [json.dumps({"command": "D:\\Tom & Jerry\\x.exe"}), "%PATH%", "a|b"]
        with patch.dict(os.environ, {"PATH": f"{self.folder}{os.pathsep}{os.environ['PATH']}"}):
            session = self.manager(lambda *_, **__: ["claude", *args]).create("claude", self.folder, "x")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line), ("done", json.dumps(args)))

    def test_a_cli_that_died_between_turns_is_replaced_though_a_child_holds_its_output(self):
        manager = self.manager(script_argv(ANSWERS_AND_DIES))
        session = manager.create("claude", self.folder, "x")
        self.wait(lambda: not session.busy)
        first = session.backend.client
        self.addCleanup(first.signal, True)
        self.wait(lambda: first.proc.returncode is not None)
        self.assertEqual(manager.message(session.session_id, "y"), "started")
        self.wait(lambda: not session.busy)
        self.assertEqual(session.state, "done")


class ApprovalModeTest(OwnSessionTestCase):
    def card(self):
        self.wait(self.broker.pending)
        [card] = self.broker.pending()
        return card

    def decide(self, card, decision):
        self.assertTrue(self.broker.decide(card["request_id"], card["generation"], decision)[0])

    def start(self, target, script, mode="workspace_write"):
        manager = self.manager(script_argv(script))
        return manager, manager.create(target, self.folder, "go", mode=mode)

    def test_the_setting_picks_claudes_mode_and_a_session_that_only_reads_asks_whatever_it_is(self):
        for approval, flag in ((None, "default"), ("ask", "default"), ("auto", "auto"), ("all", "bypassPermissions")):
            with self.subTest(approval):
                argv = real_argv("claude", "s.json", approval=approval)
                self.assertEqual(argv[argv.index("--permission-mode") + 1], flag)
        manager = self.manager()
        for approval in ("ask", "auto", "all"):
            manager.approval_mode = lambda: approval
            self.assertEqual([manager.approval(OwnSession("claude", self.folder, "x", mode)) for mode in ("read_only", "workspace_write")],
                             [None, approval])

    def test_a_call_the_engines_own_check_refused_is_asked_once_and_the_turn_goes_on_with_the_users_yes(self):
        for target, script, tool in (("claude", REFUSING_CLAUDE, "Bash"), ("codex", REFUSING_CODEX, "command")):
            for decision, said in (("allow", "done"), ("deny", "refused")):
                with self.subTest(target, decision=decision):
                    manager, session = self.start(target, script)
                    card = self.card()
                    self.assertEqual((card["tool_name"], card["tool_summary"], card["dangerous"], session.busy), (tool, "git push -f", True, True))
                    self.decide(card, decision)
                    self.wait(lambda: not session.busy)
                    self.assertEqual((session.state, session.last_line, self.broker.pending()), ("done", said, []))
                    manager.close(0)
                    manager.store.close()

    def test_where_claudes_own_check_does_not_run_it_goes_on_and_asks_by_its_hook(self):
        _, session = self.start("claude", UNCHECKED_CLAUDE)
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, session.last_line, self.broker.recent(9)), ("done", "asked for git push -f", []))

    def test_a_stop_closes_the_card_of_a_refused_call_and_ends_the_turn(self):
        for target, script in (("claude", REFUSING_CLAUDE), ("codex", REFUSING_CODEX)):
            with self.subTest(target):
                manager, session = self.start(target, script)
                self.card()
                self.assertEqual(manager.interrupt(session.session_id), "interrupted")
                self.wait(lambda: not session.busy)
                self.wait(lambda: not self.broker.pending())
                self.assertEqual(session.state, "idle")
                manager.close(0)
                manager.store.close()

    def test_a_call_the_user_refused_on_its_hooks_card_is_not_asked_again(self):
        self.broker.on_decision = None
        manager = self.manager(script_argv(REFUSING_CLAUDE))
        request = self.broker.open("claude", "native-1", "Bash", tool_fp=fingerprint({"command": "git push -f"}))
        self.broker.decide(request.request_id, request.generation, "deny")
        session = manager.create("claude", self.folder, "go", mode="workspace_write")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.state, self.broker.pending()), ("done", []))

    def test_another_setting_starts_the_next_turn_on_a_new_process(self):
        manager = self.manager(script_argv(ANSWERS))
        session = manager.create("claude", self.folder, "x", mode="workspace_write")
        self.wait(lambda: not session.busy)
        first = session.backend
        manager.message(session.session_id, "y")
        self.wait(lambda: not session.busy)
        self.assertIs(session.backend, first)
        manager.approval_mode = lambda: "ask"
        self.assertEqual(manager.message(session.session_id, "z"), "started")
        self.wait(lambda: not session.busy)
        self.assertEqual((session.backend is first, first.alive(), session.backend.approval, session.state), (False, False, "ask", "done"))


# A turn whose one call the engine's own check refuses, until the user's words name it.
REFUSING_CLAUDE = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] != "user": continue
    emit({"type": "system", "subtype": "init"})
    named = "git push -f" in message["message"]["content"]
    emit({"type": "result", "result": "done" if named else "refused", "permission_denials": [] if named else
          [{"tool_name": "Bash", "tool_use_id": "t", "tool_input": {"command": "git push -f"}}] * 2})
'''
# In auto mode its check does not run, so it refuses the call; in default mode its PermissionRequest hook asks.
UNCHECKED_CLAUDE = r'''
import json, sys
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
mode = "auto"
for line in sys.stdin:
    message = json.loads(line)
    if message["type"] == "control_request":
        mode = message["request"]["mode"]
        emit({"type": "control_response", "response": {"subtype": "success", "request_id": message["request_id"], "response": {}}})
    elif mode == "auto":
        emit({"type": "result", "is_error": True, "result": "refused", "permission_denials": [
              {"tool_name": "Bash", "tool_use_id": "t", "tool_input": {"command": "git push -f"}, "auto_mode_unchecked": "no_check_in_session"}]})
    else:
        emit({"type": "result", "result": "asked for git push -f" if "git push -f" in message["message"]["content"] else "asked for nothing"})
'''
REFUSING_CODEX = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
turns = 0
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if "id" not in message: continue
    if method != "turn/start":
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
        continue
    turns += 1
    turn, named = f"turn-{turns}", "git push -f" in message["params"]["input"][0]["text"]
    emit({"id": message["id"], "result": {"turn": {"id": turn}}})
    emit({"method": "turn/started", "params": {"threadId": "thr", "turn": {"id": turn}}})
    if not named:
        emit({"method": "item/autoApprovalReview/completed", "params": {"threadId": "thr", "turnId": turn,
              "review": {"status": "denied"}, "action": {"type": "command", "command": "git push -f", "cwd": "/", "source": "shell"}}})
    emit({"method": "item/completed", "params": {"item": {"type": "agentMessage", "text": "done" if named else "refused"}}})
    emit({"method": "turn/completed", "params": {"threadId": "thr", "turn": {"id": turn, "status": "completed"}}})
'''
ANSWERS = r'''
import json, sys
for line in sys.stdin:
    print(json.dumps({"type": "result", "result": "ok"}), flush=True)
'''
SAYS_ITS_ARGUMENTS = r'''
import json, sys
sys.stdin.readline()
print(json.dumps({"type": "result", "result": json.dumps(sys.argv[1:])}), flush=True)
sys.stdin.read()
'''
ANSWERS_AND_DIES = r'''
import json, subprocess, sys
sys.stdin.readline()
subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)"], stdin=subprocess.DEVNULL)
print(json.dumps({"type": "result", "result": "ok"}), flush=True)
'''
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
print("a warning that is no message")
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
        self.assertFalse(session.backend.alive())
        self.assert_released(manager, session)
        del manager.add_line  # the disk has room again
        again = manager.create("claude", self.folder, "y")
        self.wait(lambda: not again.busy)
        self.assertIn("hi", [line["text"] for line in manager.lines(again.session_id, 0)[0]])


class TranscriptTest(OwnSessionTestCase):
    def test_a_deletions_checkpoint_waits_for_the_lines_being_read(self):
        manager, found = self.manager(), []
        session = OwnSession("claude", self.folder, "x")
        manager.sessions[session.session_id] = session
        for text in ("一", "二"):
            manager.add_line(session, "agent", text)

        def truncate():
            try:
                found.append(manager.store.truncate_wal())
            except sqlite3.Error as error:
                found.append(str(error))
        deletion = threading.Thread(target=truncate)

        def row(cursor, values):  # called with the SELECT half read
            if deletion.ident is None:
                deletion.start()
                deletion.join(0.5)
            return values
        manager.store.row_factory = row
        lines, _ = manager.lines(session.session_id, 0)
        deletion.join(5)
        self.assertEqual(([line["text"] for line in lines], found), (["一", "二"], [True]))


class AdmissionTest(OwnSessionTestCase):
    def test_a_dispatched_task_that_did_not_start_says_why(self):
        db = open_store(Path(self.folder) / "tasks.sqlite")
        self.addCleanup(db.close)
        manager = self.manager(lambda *_, **__: [str(Path(self.folder) / "no-such-tool")])
        tasks = manager.tasks = TaskLedger(db)
        for task in ("missing", "late"):
            tasks.create(task, "claude", self.folder, "t", "read_only")
            tasks.transition(task, "approved")
        manager.create("claude", self.folder, "x", origin="missing")
        manager.close(0)
        with self.assertRaises(RuntimeError):
            manager.create("claude", self.folder, "x", origin="late")
        # Only the tool that was tried is one to check the installation of.
        self.assertEqual([(tasks.get(t)["state"], tasks.get(t)["result"]["reason"]) for t in ("missing", "late")],
                         [("failed", "start_failed"), ("cancelled", "not_started")])


# A Codex that is stuck at its first turn/start until the second, then lets that turn begin ("late") or refuses it.
STUCK_CODEX = r'''
import json, sys
def emit(message):
    print(json.dumps(message), flush=True)
def turn(kind, id, **fields):
    emit({"method": "turn/" + kind, "params": {"threadId": "thr", "turn": {"id": id, **fields}}})
stuck = None
for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "turn/start" and stuck is None:
        stuck = message["id"]
    elif method == "turn/start":
        if sys.argv[1] == "late":
            emit({"id": stuck, "result": {"turn": {"id": "t1"}}})
            turn("started", "t1")
            stop = json.loads(sys.stdin.readline())
            assert (stop["method"], stop["params"]["turnId"]) == ("turn/interrupt", "t1"), stop
            turn("completed", "t1", status="interrupted")
        else:
            emit({"id": stuck, "error": {"code": -1, "message": "refused"}})
        emit({"id": message["id"], "result": {"turn": {"id": "t2"}}})
        turn("started", "t2")
        turn("completed", "t2", status="completed")
    elif "id" in message:
        emit({"id": message["id"], "result": {"thread": {"id": "thr"}}})
'''


class CodexStopTest(OwnSessionTestCase):
    def test_stop_ends_a_turn_codex_has_not_begun_and_leaves_the_next_one_alone(self):
        for mode in ("late", "refused"):
            with self.subTest(mode):
                manager = self.manager(lambda *_, **__: [sys.executable, "-c", STUCK_CODEX, mode])
                session = manager.create("codex", self.folder, "x")
                self.assertEqual(manager.interrupt(session.session_id), "interrupted")
                self.wait(lambda: not session.busy, 1)
                self.assertEqual(session.state, "idle")
                self.assertEqual(manager.message(session.session_id, "y"), "started")
                self.wait(lambda: not session.busy)
                self.assertEqual((session.state, self.announced), ("done", []))
                self.assertNotIn("error", [line["role"] for line in manager.lines(session.session_id, 0)[0]])


class CodexApprovalTest(OwnSessionTestCase):
    def setUp(self):
        super().setUp()
        self.manager_ = self.manager()
        self.session = OwnSession("codex", self.folder, "x")
        self.session.native_id = "thr-1"
        self.manager_.sessions[self.session.session_id] = self.session
        self.session.busy, self.session.run = True, SessionRun()
        self.session.run.phase = "running"
        self.backend = CodexBackend.__new__(CodexBackend)
        self.backend.manager, self.backend.session, self.backend.changes = self.manager_, self.session, {}

    def answer(self, method, params, decision=None):
        """The reply to Codex's request; decision answers the card it opens, if any."""
        reply = Future()
        threading.Thread(target=self.backend._answer, args=(method, params, reply, self.session.run)).start()
        if decision is not None:
            self.wait(self.broker.pending)
            [card] = self.broker.pending()
            self.broker.decide(card["request_id"], card["generation"], decision)
        return reply.result(5)

    def test_a_permissions_request_too_long_to_show_is_declined(self):
        permissions = {"fileSystem": {"write": [f"/repo/dir{i}" for i in range(1000)]}}
        reply = self.answer("item/permissions/requestApproval", {"reason": "needs write", "permissions": permissions})
        self.assertEqual(reply, {"permissions": {}, "scope": "turn"})
        self.assertEqual(self.broker.pending(), [])

    def test_only_the_desktop_servers_own_form_on_this_thread_gets_a_card(self):
        self.manager_.computer_control = ComputerControlConfig("/tmp/desktop.sock")
        form = {"serverName": SERVER_NAME, "threadId": "thr-1", "message": "act", "mode": "form",
                "requestedSchema": {"type": "object", "properties": {}},
                "_meta": {"codex_approval_kind": "mcp_tool_call", "tool_params": {"action": "click"}}}
        fields = {"requestedSchema": {"type": "object", "properties": {"name": {"type": "string"}}}}
        for change in ({"serverName": "other", **fields}, fields, {"threadId": "thr-other"}, {"_meta": {}},
                       {"mode": "url", "url": "https://example.com"}):
            with self.subTest(change):
                reply = self.answer("mcpServer/elicitation/request", {**form, **change})
                self.assertEqual(reply, {"action": "decline", "content": None})
                self.assertEqual(self.broker.pending(), [])
        reply = self.answer("mcpServer/elicitation/request", form, "deny")
        self.assertEqual(reply["action"], "decline")

    def test_a_request_handled_after_its_turn_ended_is_declined(self):
        self.manager_.turn_ended(self.session, "completed", None)
        reply = self.answer("item/commandExecution/requestApproval", {"itemId": "c1", "command": "ls"})
        self.assertEqual(reply, {"decision": "decline"})
        self.assertEqual(self.broker.pending(), [])


if __name__ == "__main__":
    unittest.main()
