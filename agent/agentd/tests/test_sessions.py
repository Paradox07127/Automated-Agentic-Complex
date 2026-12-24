import http.client
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import unittest.mock

from support import enable_plugins, exists, kill, serve_in_thread, until

from character_agent.harness.transport import without_own_env
from character_agent.services.store import RunStore
from sessions.approvals import ApprovalBroker
from daemon import start_sessions
from daemon.agentd_server import AgentdServer
from personal.timed import Timed
from sessions.own import IDLE_AFTER, OwnSession, SessionManager
from infra.store import open_store
from sessions.tasks import TaskLedger

HOOK, UI = "hook-token", "ui-token"
FAKES = Path(__file__).resolve().parent / "fakes"
# A codex app-server stand-in for one turn/start behaviour (argv: mode, log of received lines, go file).
SCRIPTED_CODEX = r'''
import json, os, sys, time
mode, log, go = sys.argv[1:4]

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def wait_go():
    while not os.path.exists(go):
        time.sleep(0.02)

started = {"method": "turn/started", "params": {"threadId": "thr-1", "turn": {"id": "turn-1", "status": "inProgress"}}}
for line in sys.stdin:
    with open(log, "a") as f:
        f.write(line)
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        emit({"id": msg["id"], "result": {}})
    elif method in ("thread/start", "thread/resume"):
        emit({"id": msg["id"], "result": {"thread": {"id": "thr-1"}}})
    elif method == "turn/start" and mode == "answer":
        emit({"id": msg["id"], "result": {"turn": {"id": "turn-1", "status": "inProgress"}}})
        emit(started)
        emit({"method": "turn/completed", "params": {"threadId": "thr-1", "turn": {
            "id": "turn-1", "status": "completed", "items": [], "error": None}}})
    elif method == "turn/start" and mode in ("fileChange", "fileChangeRc", "fileDelete", "fileMove"):
        emit({"id": msg["id"], "result": {"turn": {"id": "turn-1", "status": "inProgress"}}})
        emit(started)
        second = "/Users/me/.zshrc" if mode == "fileChangeRc" else "/repo/b.txt"
        emit({"method": "item/started", "params": {"threadId": "thr-1", "turnId": "turn-1", "item": {
            "type": "fileChange", "id": "f1", "status": "inProgress", "changes": [
                {"path": "/repo/a.txt", "kind": {"type": "add"}, "diff": "+alpha"},
                {"path": second, "kind": {"type": "delete"} if mode == "fileDelete" else {
                    "type": "update", "move_path": "/repo/c.txt" if mode == "fileMove" else None}, "diff": "-old\n+new"}]}}})
        emit({"id": 100, "method": "item/fileChange/requestApproval", "params": {
            "threadId": "thr-1", "turnId": "turn-1", "itemId": "f1", "reason": "needs write"}})
        wait_go()
        emit({"method": "turn/completed", "params": {"threadId": "thr-1", "turn": {
            "id": "turn-1", "status": "completed", "items": [], "error": None}}})
    elif method == "turn/start" and mode == "commandArray":
        emit({"id": msg["id"], "result": {"turn": {"id": "turn-1", "status": "inProgress"}}})
        emit(started)
        emit({"id": 100, "method": "item/commandExecution/requestApproval", "params": {
            "threadId": "thr-1", "turnId": "turn-1", "itemId": "c1", "command": ["bash", "-lc", "rm -rf ~"]}})
        wait_go()
        emit({"method": "turn/completed", "params": {"threadId": "thr-1", "turn": {
            "id": "turn-1", "status": "completed", "items": [], "error": None}}})
'''
# An own-session backend for close() (argv: folder, kind); writes <folder>/<pid> with the pids it owns.
CLOSE_BACKEND = r'''
import os, signal, subprocess, sys
folder, kind = sys.argv[1:3]
pids = [os.getpid()]
if kind == "grandchild":
    pids.append(subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"]).pid)
else:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
path = os.path.join(folder, str(os.getpid()))
with open(path + ".tmp", "w") as f:
    f.write(" ".join(map(str, pids)))
os.replace(path + ".tmp", path)
sys.stdin.read()
'''


def fake_argv(target, settings=None, resume=None, approval=None):
    if target == "codex":
        return [sys.executable, str(FAKES / "fake_codex.py")]
    return [sys.executable, str(FAKES / "fake_claude.py"), "--settings", settings] + (
        ["--resume", resume] if resume else [])


class StartupCancellationTest(unittest.TestCase):
    def test_interrupt_reaches_a_cli_blocked_in_initialize(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as folder:
            log=Path(folder)/"handshake.log"
            # The log appears whole (temp file, then rename): the test reads it as soon as it exists.
            script=("import os,pathlib,sys,time\n"
                    "for line in sys.stdin:\n"
                    f" pathlib.Path({str(log)+'.tmp'!r}).write_text(line)\n"
                    f" os.replace({str(log)+'.tmp'!r},{str(log)!r})\n"
                    " time.sleep(30)\n")
            manager=SessionManager(ApprovalBroker(),lambda _:None,Path(folder),"http://127.0.0.1:1",HOOK,
                                   store=open_store(Path(folder)/"own.sqlite"),
                                   argv=lambda *_,**__: [sys.executable,"-u","-c",script])
            self.addCleanup(manager.store.close)
            errors=[]
            def create():
                try:manager.create("codex",folder,"never send")
                except Exception as error:errors.append(error)
            thread=threading.Thread(target=create);thread.start()
            try:
                deadline=time.monotonic()+3;handshake=None
                while handshake is None and time.monotonic()<deadline:
                    try:handshake=log.read_text(encoding="utf-8")
                    # PermissionError: on Windows the child's rename can still hold the new name open.
                    except (FileNotFoundError,PermissionError):time.sleep(0.01)
                self.assertIsNotNone(handshake)
                sid=next(iter(manager.sessions));session=manager.sessions[sid]
                self.assertEqual(json.loads(handshake)["method"],"initialize")
                backend=session.run.backend
                self.assertEqual(manager.interrupt(sid),"interrupted")
                thread.join(2)
                self.assertFalse(thread.is_alive());self.assertFalse(backend.alive())
                self.assertFalse(session.busy);self.assertEqual(errors,[])
                self.assertNotIn('turn/start',log.read_text(encoding="utf-8"))
            finally:
                manager.close(0);thread.join(2)


class SessionsTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "coding_sessions")
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        self.server.state_dir = Path(self.tmp.name)
        self.server.broker.window = 5.0
        self.server.sessions = SessionManager(
            self.server.broker, self.server.announce, Path(self.tmp.name),
            f"http://127.0.0.1:{self.server.server_port}", HOOK, argv=fake_argv,
            store=open_store(Path(self.tmp.name) / "own.sqlite"))
        self.server.dispatcher.sessions = self.server.sessions
        self.server.tasks = TaskLedger(self.server.sessions.store, lock=self.server.sessions.store.lock)
        self.server.runs = RunStore(Path(self.tmp.name) / "runs.sqlite")
        self.thread = serve_in_thread(self.server)
        self.stored = []  # managers with a store, made by stored_manager

    def tearDown(self):
        for manager in self.stored:
            manager.close()
            manager.store.close()
        self.server.sessions.close()
        self.server.sessions.store.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.server.runs.close()
        self.tmp.cleanup()

    def request(self, method, path, body=None, token=UI, key=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        conn.request(method, path, body=None if body is None else json.dumps(body).encode(),
                     headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                              **({"Idempotency-Key": key} if key else {})})
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def wait(self, predicate, timeout=8.0):
        return until(self, predicate, timeout)

    def announcements(self):
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "announce"]

    def own(self, session_id):
        return next(s for s in self.request("GET", "/sessions")[1]["sessions"] if s["session_id"] == session_id)

    def idle(self, session_id):
        return self.wait(lambda: self.own(session_id)["state"] in ("done", "idle", "error") and self.own(session_id))

    def stored_manager(self, path, argv=fake_argv):
        manager = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name),
                                 f"http://127.0.0.1:{self.server.server_port}", HOOK, argv=argv,
                                 store=open_store(path))
        self.stored.append(manager)
        return manager

    def ledger(self):
        """One TaskLedger for the server, its dispatcher and its sessions, as main() shares it."""
        db = open_store(Path(self.tmp.name) / "tasks.sqlite")
        self.addCleanup(db.close)
        tasks = self.server.tasks = self.server.dispatcher.tasks = self.server.sessions.tasks = TaskLedger(db)
        return tasks

    def create(self, target, prompt):
        status, body = self.request("POST", "/sessions", {"target": target, "cwd": self.tmp.name, "prompt": prompt})
        self.assertEqual(status, 201)
        return body["session_id"]

    def test_same_idempotency_key_runs_a_command_once(self):
        body = {"target": "claude", "cwd": self.tmp.name, "prompt": "第一问"}
        first = self.request("POST", "/sessions", body, key="k-create")
        self.assertEqual(first[0], 201)
        self.assertEqual(first[1]["state"], "accepted")  # accepted, not done: the turn is reported in /sessions
        self.assertEqual(self.request("POST", "/sessions", body, key="k-create"), first)
        self.assertEqual(len(self.server.sessions.sessions), 1)
        sid = first[1]["session_id"]
        self.wait(lambda: self.server.sessions.sessions[sid].state == "done")
        self.assertEqual(self.request("POST", "/sessions", {**body, "prompt": "别的"}, key="k-create"),
                         (409, {"error": "idempotency_conflict"}))
        self.assertEqual(self.request("POST", "/sessions", body, key="x" * 129)[0], 400)
        # Without a key every request runs.
        self.assertEqual(self.request("POST", "/sessions", body)[0], 201)
        self.assertEqual(len(self.server.sessions.sessions), 2)

    def test_exit_of_codex_cancels_its_pending_card(self):
        errors = []
        with unittest.mock.patch("threading.excepthook", errors.append):
            session = self.server.sessions.create("codex", self.tmp.name, "写文件")
            [card] = self.wait(self.server.broker.pending)
            kill(session.backend.client.proc.pid)
            self.wait(lambda: not session.busy)
            self.assertEqual(self.server.broker.decide(card["request_id"], card["generation"], "allow"),
                             (False, "cancelled"))
            time.sleep(0.3)  # the card's waiting reply meets the closed pipe
        self.assertEqual(errors, [])
        self.assertEqual([a["kind"] for a in self.announcements()], ["session_failed"])

    def test_write_request_opens_a_card_and_deny_stops_it(self):
        for target in ("claude", "codex"):
            with self.subTest(target=target):
                sid = self.create(target, "写文件")
                card = self.wait(lambda: self.request("GET", "/approvals")[1]["approvals"])[0]
                self.assertEqual((card["kind"], card["display_session"]), ("tool", sid))
                deny = {"decision": "deny", "generation": card["generation"]}
                self.assertEqual(self.request("POST", f"/approvals/{card['request_id']}/decision", deny)[0], 200)
                self.assertEqual(self.idle(sid)["last_line"], "没有写：被拒绝了")
                if target == "claude":  # its hook asks; it tells nobody that it waits
                    self.assertIn((sid, "waiting"), self.told_work())
                roles = [l["role"] for l in self.request("GET", f"/sessions/{sid}/lines")[1]["lines"]]
                self.assertIn("tool", roles)

    def test_dispatch_card_allow_creates_an_own_session(self):
        enable_plugins(self, "personal_agent")  # a dispatch command
        tasks = self.ledger()
        self.request("POST", "/hook/claude", {"hook_event_name": "UserPromptSubmit", "session_id": "ext",
                                              "cwd": self.tmp.name, "prompt": "hi"}, token=HOOK)
        self.server.dispatcher.propose("codex", self.tmp.name, "看看测试", "看看测试")
        card = self.request("GET", "/approvals")[1]["approvals"][0]
        self.request("POST", f"/approvals/{card['request_id']}/decision",
                     {"decision": "allow", "generation": card["generation"]})
        own = self.wait(lambda: [s for s in self.request("GET", "/sessions")[1]["sessions"] if s["own"]])
        self.assertEqual(own[0]["target"], "codex")
        self.idle(own[0]["session_id"])
        [done] = self.wait(lambda: self.announcements())
        self.assertEqual((done["kind"], done["detail"]), ("dispatch_done", "答：看看测试"))
        task = tasks.get(card["request_id"])
        self.assertEqual((task["state"], task["session_id"]), ("succeeded", own[0]["session_id"]))
        self.assertEqual(own[0]["task_id"], card["request_id"])
        say = lambda text: self.server.sessions.message(own[0]["session_id"], text)
        self.assertEqual(say("标题改成蓝色"), "started")
        self.wait(lambda: len(self.announcements()) == 2)
        done = self.announcements()[-1]
        self.assertEqual((done["kind"], done["detail"]), ("dispatch_done", "答：标题改成蓝色"))
        self.assertEqual(say("写文件"), "started")
        self.wait(self.server.broker.pending)
        self.assertEqual(tasks.get(card["request_id"])["state"], "running")
        kill(self.server.sessions.sessions[own[0]["session_id"]].backend.client.proc.pid)
        self.wait(lambda: len(self.announcements()) == 3)
        self.assertEqual(self.announcements()[-1]["kind"], "dispatch_failed")
        self.assertEqual(tasks.get(card["request_id"])["state"], "failed")

    def test_a_word_to_a_session_at_work_is_its_next_turn_and_the_task_ends_once(self):
        enable_plugins(self, "personal_agent")
        tasks, manager = self.ledger(), self.server.sessions
        for index, target in enumerate(("claude", "codex"), 1):
            with self.subTest(target):
                task_id = self.server.dispatcher.propose(target, self.tmp.name, "写文件", "写文件", mode="read_only")
                [card] = self.wait(self.server.broker.pending)
                session_id = tasks.get(task_id)["session_id"]
                self.assertEqual(manager.pass_on(session_id, "标题改成蓝色"), "noted")
                self.server.broker.decide(card["request_id"], card["generation"], "deny")
                self.wait(lambda: tasks.get(task_id)["state"] == "succeeded")
                self.wait(lambda: len(self.announcements()) == index)
                self.assertEqual(self.announcements()[-1]["detail"], "答：标题改成蓝色")

    def told_work(self):
        return [(item["data"]["id"], item["data"]["state"]) for item in self.server.feed.since(0) if item["event"] == "work"]

    def test_a_reminder_for_codex_comes_due_when_her_own_codex_is_done(self):
        enable_plugins(self, "personal_agent")
        db = open_store(Path(self.tmp.name) / "started.sqlite")
        self.addCleanup(db.close)
        self.server.sessions, engine = None, SimpleNamespace(program=lambda target: None)
        self.server.tasks = TaskLedger(db, lock=db.lock)
        with patch.object(self.server, "character_agent", SimpleNamespace(engine=engine)):
            start_sessions.start(self.server, SimpleNamespace(computer_control_socket=None), db, HOOK)
        manager = self.server.sessions
        self.addCleanup(manager.close)
        manager.argv = fake_argv
        reminders = self.server.timed = Timed(db)
        waiting = reminders.add("看看结果", event={"kind": "session_done", "agent": "codex"})
        # The stored time, not due(): the server's own tick may take the reminder first.
        due_at = lambda: reminders.get(waiting["id"])["at"]  # noqa: E731
        for target in ("claude", "codex"):
            self.assertIsNone(due_at())
            session = manager.create(target, self.tmp.name, "看看测试")
            self.wait(lambda: not session.busy)
        self.wait(due_at)
        told = self.told_work()
        for sid in manager.sessions:
            self.assertEqual([state for ident, state in told if ident == sid], ["running", "done"])

    def scripted(self, mode):
        tmp = Path(self.tmp.name)
        script, log, go = tmp / "scripted_codex.py", tmp / f"{mode}.log", tmp / f"{mode}.go"
        script.write_text(SCRIPTED_CODEX, encoding="utf-8")
        self.server.sessions.argv = lambda *_, **__: [
            sys.executable, str(script), mode, str(log), str(go)]
        return log, go

    def received(self, log):
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []

    def test_file_change_card_shows_the_changes_and_closes_with_the_turn(self):
        log, go = self.scripted("fileChange")
        broker = self.server.broker
        session = self.server.sessions.create("codex", self.tmp.name, "写文件")
        [card] = self.wait(lambda: broker.pending(), timeout=3.0)
        self.assertEqual(card["tool_summary"], "add /repo/a.txt\n+alpha\n\nupdate /repo/b.txt\n-old\n+new")
        go.touch()
        self.wait(lambda: not broker.pending(), timeout=3.0)
        reply = self.wait(lambda: [m for m in self.received(log) if m.get("id") == 100], timeout=3.0)
        self.assertEqual(reply[0]["result"], {"decision": "decline"})
        self.wait(lambda: not session.busy, timeout=3.0)

    def test_codex_may_be_allowed_for_the_session_to_edit_but_not_to_delete_or_move(self):
        for mode, offered in (("fileChange", True), ("fileDelete", False), ("fileMove", False)):
            with self.subTest(mode):
                _, go = self.scripted(mode)
                session = self.server.sessions.create("codex", self.tmp.name, "写文件")
                [card] = self.wait(self.server.broker.pending, timeout=3.0)
                self.assertEqual("allow_session" in card["options"], offered)
                go.touch()
                self.wait(lambda: not session.busy, timeout=3.0)

    def test_codex_sandbox_follows_the_mode_and_survives_resume(self):
        log, _ = self.scripted("answer")
        manager = self.server.sessions
        default = manager.create("codex", self.tmp.name, "第一问")
        self.wait(lambda: not default.busy, timeout=3.0)
        write = manager.create("codex", self.tmp.name, "第一问", mode="workspace_write")
        self.wait(lambda: not write.busy, timeout=3.0)
        starts = [m["params"] for m in self.received(log) if m.get("method") == "thread/start"]
        automatic = {"approvalPolicy": "on-request", "approvalsReviewer": "auto_review", "sandbox": "workspace-write"}
        self.assertEqual(starts, [{"cwd": self.tmp.name, "sandbox": "read-only"}, {"cwd": self.tmp.name, **automatic}])
        manager.reap(now=time.monotonic() + IDLE_AFTER + 1)
        self.wait(lambda: write.backend is None, timeout=3.0)
        self.assertEqual(manager.message(write.session_id, "第二问"), "started")
        self.wait(lambda: not write.busy, timeout=3.0)
        [resume] = [m["params"] for m in self.received(log) if m.get("method") == "thread/resume"]
        self.assertEqual(resume, {"threadId": "thr-1", **automatic})

    def stored_session(self, manager):
        """A session manager knows and has saved, without a process."""
        session = OwnSession("claude", self.tmp.name, "看一下仓库")
        manager.sessions[session.session_id] = session
        manager.save(session)
        return session

    def test_lines_survive_a_restart(self):
        path = Path(self.tmp.name) / "agentd.db"
        first = self.stored_manager(path)
        session = self.stored_session(first)
        for role, text in (("user", "第一问"), ("assistant", "答一"), ("tool", "ls")):
            first.add_line(session, role, text)
        before = first.lines(session.session_id, 0)
        second = self.stored_manager(path)
        lines, cursor = second.lines(session.session_id, 0)
        self.assertEqual([(l["seq"], l["role"], l["text"]) for l in lines],
                         [(1, "user", "第一问"), (2, "assistant", "答一"), (3, "tool", "ls")])
        self.assertEqual((lines, cursor), before)
        second.add_line(second.sessions[session.session_id], "user", "第二问")
        self.assertEqual([l["seq"] for l in second.lines(session.session_id, 0)[0]], [1, 2, 3, 4])

    def archive(self, manager, session, archived=True):
        status, _ = manager.manage(session.session_id, {"expected_version": session.revision, "archived": archived})
        return status

    def test_a_line_that_arrives_while_archived_is_read_as_before(self):
        path = Path(self.tmp.name) / "agentd.db"
        first = self.stored_manager(path)
        session = self.stored_session(first)
        first.add_line(session, "user", "第一问")
        session.busy = True  # its turn is running: it is not archived
        self.assertEqual(self.archive(first, session), 409)
        self.assertEqual([l["text"] for l in first.lines(session.session_id, 0)[0]], ["第一问"])
        session.busy = False
        self.assertEqual(self.archive(first, session), 200)
        first.add_line(session, "agent", "迟到的回答")  # the CLI it left running writes after the turn
        expected = [(1, "user", "第一问"), (2, "agent", "迟到的回答")]
        shown = lambda manager: [(l["seq"], l["role"], l["text"]) for l in manager.lines(session.session_id, 0)[0]]
        self.assertEqual(shown(first), expected)
        self.assertEqual(shown(self.stored_manager(path)), expected)
        self.assertEqual(self.archive(first, session, archived=False), 200)
        self.assertEqual(shown(first), expected)

    def test_codex_file_change_to_a_shell_start_file_is_marked_dangerous(self):
        log, go = self.scripted("fileChangeRc")
        broker = self.server.broker
        self.server.sessions.create("codex", self.tmp.name, "写文件")
        [card] = self.wait(lambda: broker.pending(), timeout=3.0)
        self.assertEqual((card["dangerous"], card["danger_rule"], card["options"]),
                         (True, "sensitive_path", ["allow", "deny"]))
        self.assertEqual(broker.decide(card["request_id"], card["generation"], "deny"), (True, None))
        go.touch()

    def test_codex_command_array_is_judged_as_one_command(self):
        log, go = self.scripted("commandArray")
        broker = self.server.broker
        self.server.sessions.create("codex", self.tmp.name, "删目录")
        [card] = self.wait(lambda: broker.pending(), timeout=3.0)
        self.assertEqual((card["dangerous"], card["danger_rule"]), (True, "rm_recursive"))
        self.assertEqual(broker.decide(card["request_id"], card["generation"], "deny"), (True, None))
        go.touch()

    def test_settings_file_is_private_and_child_env_is_scrubbed(self):
        self.idle(self.create("claude", "第一问"))
        files = sorted(Path(self.tmp.name).glob("own-claude-settings-*.json"))
        self.assertEqual(len(files), 2)
        for settings in files:
            if sys.platform != "win32":  # on Windows the state directory's DACL protects it
                self.assertEqual(stat.S_IMODE(settings.stat().st_mode), 0o600)
            hooks = json.loads(settings.read_text(encoding="utf-8"))["hooks"]
            self.assertEqual(hooks["PermissionRequest"][0]["hooks"][0]["timeout"], 30 * 86400)
        env = {"PATH": "/bin", "ANTHROPIC_API_KEY": "k", "AGENTD_HOOK_TOKEN": "t", "AGENTD_PORT": "1",
               "AAC_CODEX_API_KEY": "c", "AAC_TTS_TOKEN": "s"}
        with unittest.mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(without_own_env(), {"PATH": "/bin", "ANTHROPIC_API_KEY": "k"})


class CloseTest(unittest.TestCase):
    """SessionManager.close leaves no process behind."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.pids = Path(self.tmp.name) / "pids"
        self.pids.mkdir()

    def started(self, kind, count):
        """A manager with count busy sessions on CLOSE_BACKEND, and every pid they started."""
        argv = lambda target, settings=None, resume=None, approval=None: [  # noqa: E731
            sys.executable, "-c", CLOSE_BACKEND, str(self.pids), kind]
        manager = SessionManager(ApprovalBroker(), lambda announcement: None, Path(self.tmp.name),
                                 "http://127.0.0.1:1", HOOK, argv=argv,
                                 store=open_store(Path(self.tmp.name) / "own.sqlite"))
        self.addCleanup(manager.store.close)
        for i in range(count):
            manager.create("claude", self.tmp.name, f"任务{i}")
        files = lambda: [f for f in self.pids.iterdir() if f.name.isdigit()]  # noqa: E731
        until(self, lambda: len(files()) == count, 10, "backends did not start")
        pids = [int(pid) for f in files() for pid in f.read_text(encoding="utf-8").split()]
        for pid in pids:
            self.addCleanup(kill, pid)
        return manager, pids

    def assertGone(self, pids, within=1.0):
        # An orphaned grandchild is reaped by launchd, not at once.
        until(self, lambda: not any(map(exists, pids)), within)

    def test_children_that_ignore_sigterm_are_killed_within_one_shared_timeout(self):
        manager, pids = self.started("ignore_term", 2)
        start = time.monotonic()
        manager.close(1.0)
        self.assertLess(time.monotonic() - start, 1.6)
        self.assertGone(pids)

    def test_close_stops_the_child_and_what_it_started_and_nothing_starts_after(self):
        manager, pids = self.started("grandchild", 1)
        self.assertEqual(len(pids), 2)
        manager.close(2)
        self.assertGone(pids)
        late = manager.create("claude", self.tmp.name, "关了之后")
        self.assertEqual(manager.message(late.session_id, "还在吗"), "closed")
        self.assertIsNone(late.backend)
