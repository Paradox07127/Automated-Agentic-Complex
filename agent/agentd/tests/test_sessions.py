import http.client
import json
import os
from pathlib import Path
import signal
import stat
import sys
import tempfile
import threading
import time
import types
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sessions.approvals import ApprovalBroker  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from character.gate import Gate  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from sessions.own import CodexProcess, OwnSession, SessionManager, child_env  # noqa: E402
from infra.store import open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
import test_server  # noqa: E402
from support import deny_blacklist, enable_plugins, serve_in_thread  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
FAKES = Path(__file__).resolve().parent / "fakes"
# A codex app-server stand-in for one turn/start behaviour (argv: mode, log of received lines, go file); a mode
# without a branch leaves turn/start unanswered.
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
    elif method == "turn/start" and mode == "error":
        emit({"id": msg["id"], "error": {"code": -32000, "message": "rejected"}})
    elif method == "turn/start" and mode in ("fileChange", "fileChangeRc"):
        emit({"id": msg["id"], "result": {"turn": {"id": "turn-1", "status": "inProgress"}}})
        emit(started)
        second = "/Users/me/.zshrc" if mode == "fileChangeRc" else "/repo/b.txt"
        emit({"method": "item/started", "params": {"threadId": "thr-1", "turnId": "turn-1", "item": {
            "type": "fileChange", "id": "f1", "status": "inProgress", "changes": [
                {"path": "/repo/a.txt", "kind": {"type": "add"}, "diff": "+alpha"},
                {"path": second, "kind": {"type": "update", "move_path": None}, "diff": "-old\n+new"}]}}})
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


def fake_argv(target, settings=None, resume=None, mode="read_only"):
    if target == "codex":
        return [sys.executable, str(FAKES / "fake_codex.py")]
    return [sys.executable, str(FAKES / "fake_claude.py"), "--settings", settings] + (
        ["--resume", resume] if resume else [])


class StartupCancellationTest(unittest.TestCase):
    def test_delayed_old_process_exit_does_not_finish_the_replacement_turn(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as folder:
            manager=SessionManager(ApprovalBroker(),lambda _:None,Path(folder),"http://127.0.0.1:1",HOOK,10)
            session=OwnSession("claude",folder,"old task")
            old=unittest.mock.Mock();old.alive.return_value=False
            session.backend=old;manager.sessions[session.session_id]=session
            sent=[]
            class Replacement:
                def __init__(self,*_):manager.exited(session,old)
                def alive(self):return True
                def send(self,text):sent.append((text,session.busy))
                def interrupt(self):pass
                def stop(self,timeout=0):pass
            with unittest.mock.patch("sessions.own.ClaudeProcess",Replacement):
                self.assertEqual(manager.message(session.session_id,"new task"),"started")
            self.assertEqual(sent,[("new task",True)])
            self.assertEqual(session.run.phase,"running")
            manager.close(0)

    def test_interrupt_reaches_a_cli_blocked_in_initialize(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as folder:
            log=Path(folder)/"handshake.log"
            # The log appears whole (temp file, then rename): the test reads it as soon as it exists.
            script=("import os,pathlib,sys,time\n"
                    "for line in sys.stdin:\n"
                    f" pathlib.Path({str(log)+'.tmp'!r}).write_text(line)\n"
                    f" os.replace({str(log)+'.tmp'!r},{str(log)!r})\n"
                    " time.sleep(30)\n")
            manager=SessionManager(ApprovalBroker(),lambda _:None,Path(folder),"http://127.0.0.1:1",HOOK,10,
                                   argv=lambda *_,**__: [sys.executable,"-u","-c",script])
            manager.check_codex_version=lambda:None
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

    def test_interrupt_close_and_reset_fence_a_late_constructor(self):
        for action in ("interrupt", "close", "reset"):
            with self.subTest(action=action), tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as folder:
                manager=SessionManager(ApprovalBroker(),lambda _:None,Path(folder),"http://127.0.0.1:1",HOOK,10)
                entered,release=threading.Event(),threading.Event()
                sent,stopped,errors=[],[],[]
                class SlowProcess:
                    def __init__(self,*_):
                        entered.set()
                        if not release.wait(3):
                            raise TimeoutError("test startup gate")
                    def alive(self): return True
                    def send(self,text): sent.append(text)
                    def interrupt(self): sent.append("interrupt")
                    def stop(self,timeout=0): stopped.append(timeout)
                def create():
                    try: manager.create("claude",folder,"late task")
                    except Exception as error: errors.append(error)
                with unittest.mock.patch("sessions.own.ClaudeProcess",SlowProcess):
                    thread=threading.Thread(target=create);thread.start()
                    try:
                        self.assertTrue(entered.wait(2));sid=next(iter(manager.sessions))
                        if action=="interrupt": self.assertEqual(manager.interrupt(sid),"interrupted")
                        elif action=="close": manager.close(0)
                        else: manager.stop_all(0)
                    finally:
                        release.set();thread.join(3)
                self.assertFalse(thread.is_alive());self.assertEqual(errors,[])
                self.assertEqual(sent,[]);self.assertEqual(len(stopped),1)
                if action=="interrupt": self.assertFalse(manager.sessions[sid].busy)
                if action=="reset": self.assertEqual(manager.sessions,{})
                manager.close(0)


class SessionsTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "coding_sessions")
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        # Lists that read and hide no coding session: without lists to read, every session is hidden.
        self.server.state_dir = Path(self.tmp.name)
        deny_blacklist(self.server.state_dir / "blacklist.json")
        self.server.broker.window = 5.0
        self.server.sessions = SessionManager(
            self.server.broker, self.server.announce, Path(self.tmp.name),
            f"http://127.0.0.1:{self.server.server_port}", HOOK, hook_timeout=10, argv=fake_argv)
        self.server.dispatcher.sessions = self.server.sessions
        self.thread = serve_in_thread(self.server)
        self.stored = []  # managers with a store, made by stored_manager

    def tearDown(self):
        for manager in self.stored:
            manager.close()
            manager.store.close()
        self.server.sessions.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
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
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            value = predicate()
            if value:
                return value
            time.sleep(0.02)
        self.fail("timed out")

    def announcements(self):
        return [i["data"] for i in self.server.feed.since(0) if i["event"] == "announce"]

    def external(self):
        """A prompt of the user's own Claude session "ext", as its session log gives it."""
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "ext", "cwd": "/repo", "prompt": "hi"}
        self.assertTrue(self.server.observe_agent_event(normalize_claude(payload), payload, logged=True))

    def own(self, session_id):
        return next(s for s in self.request("GET", "/sessions")[1]["sessions"] if s["session_id"] == session_id)

    def idle(self, session_id):
        return self.wait(lambda: self.own(session_id)["state"] in ("done", "idle", "error") and self.own(session_id))

    def stored_manager(self, path, argv=fake_argv):
        manager = SessionManager(self.server.broker, self.server.announce, Path(self.tmp.name),
                                 f"http://127.0.0.1:{self.server.server_port}", HOOK, hook_timeout=10, argv=argv,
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
        ask = self.request("POST", f"/sessions/{sid}/messages", {"text": "追问"}, key="k-ask")
        self.assertEqual(ask, (202, {"state": "accepted"}))
        self.assertEqual(self.request("POST", f"/sessions/{sid}/messages", {"text": "追问"}, key="k-ask"), ask)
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
            session.backend.proc.kill()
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
                roles = [l["role"] for l in self.request("GET", f"/sessions/{sid}/lines")[1]["lines"]]
                self.assertIn("tool", roles)

    def test_a_stopped_child_leaves_no_pipe_open(self):
        for target in ("claude", "codex"):
            with self.subTest(target=target):
                sid = self.create(target, "第一问")
                self.idle(sid)
                proc = self.server.sessions.sessions[sid].backend.proc
                self.server.sessions.reap(now=time.monotonic() + self.server.sessions.idle_after + 1)
                deadline = time.monotonic() + 5
                while not (proc.stdin.closed and proc.stdout.closed) and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual((proc.stdin.closed, proc.stdout.closed), (True, True))

    def test_dispatch_card_allow_creates_an_own_session(self):
        enable_plugins(self, "personal_agent")  # a dispatch command
        tasks = self.ledger()
        self.request("POST", "/hook/claude", {"hook_event_name": "UserPromptSubmit", "session_id": "ext",
                                              "cwd": self.tmp.name, "prompt": "hi"}, token=HOOK)
        req = self.server.dispatcher.propose("codex", self.tmp.name, "看看测试", source="text")
        self.assertTrue(req.request_id)
        card = self.request("GET", "/approvals")[1]["approvals"][0]
        self.request("POST", f"/approvals/{card['request_id']}/decision",
                     {"decision": "allow", "generation": card["generation"]})
        own = self.wait(lambda: [s for s in self.request("GET", "/sessions")[1]["sessions"] if s["own"]])
        self.assertEqual(own[0]["target"], "codex")
        self.idle(own[0]["session_id"])
        [review] = self.wait(lambda: self.announcements())
        self.assertEqual((review["kind"], review["detail"]), ("dispatch_review", "答：看看测试"))
        task = tasks.get(card["request_id"])
        self.assertEqual((task["state"], task["session_id"]), ("needs_review", own[0]["session_id"]))
        self.assertEqual(own[0]["task_id"], card["request_id"])

    def test_session_cut_off_mid_turn_comes_back_as_error(self):
        path = Path(self.tmp.name) / "agentd.db"
        first = self.stored_manager(path)
        session = first.create("claude", self.tmp.name, "第一问")
        self.wait(lambda: session.state == "done")
        # A turn that writes no line: what the restart reads is what message() stored, however late it reads.
        self.assertEqual(first.message(session.session_id, "等"), "started")
        second = self.stored_manager(path)  # the first one never got to end the turn
        self.assertIn(session.session_id, second.sessions)
        restored = second.sessions[session.session_id]
        self.assertEqual((restored.state, restored.last_line), ("error", "答：第一问"))

    def test_external_sessions_are_listed_and_own_claude_is_not_doubled(self):
        self.external()
        sid = self.create("claude", "写文件")
        self.wait(lambda: self.request("GET", "/approvals")[1]["approvals"])
        sessions = self.request("GET", "/sessions")[1]["sessions"]
        self.assertEqual(sorted((s["own"], s["target"]) for s in sessions), [(False, "claude"), (True, "claude")])
        self.assertEqual(self.own(sid)["state"], "awaiting_approval")
        external = next(s for s in sessions if not s["own"])
        self.assertEqual((external["session_id"], external["cwd"]), ("claude:ext", "/repo"))

    def test_codex_that_fails_its_handshake_is_stopped(self):
        pid_file = Path(self.tmp.name) / "codex.pid"
        script = (f"import os, sys, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); "
                  "sys.stdin.readline(); print('{\"id\": 1, \"error\": {\"message\": \"no\"}}', flush=True); "
                  "time.sleep(30)")
        self.server.sessions.argv = lambda target, settings=None, resume=None: [sys.executable, "-c", script]
        self.assertEqual(self.request("POST", "/sessions", {"target": "codex", "cwd": self.tmp.name,
                                                            "prompt": "第一问"}), (502, {"error": "start_failed"}))
        [session_id] = self.server.sessions.sessions
        self.assertEqual(self.own(session_id)["state"], "error")
        pid = int(pid_file.read_text(encoding="utf-8"))
        self.wait(lambda: not exists(pid))

    def scripted(self, mode):
        tmp = Path(self.tmp.name)
        script, log, go = tmp / "scripted_codex.py", tmp / f"{mode}.log", tmp / f"{mode}.go"
        script.write_text(SCRIPTED_CODEX, encoding="utf-8")
        self.server.sessions.argv = lambda target, settings=None, resume=None: [
            sys.executable, str(script), mode, str(log), str(go)]
        return log, go

    def received(self, log):
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []

    def test_cancelled_queued_codex_sender_never_writes_turn_start(self):
        log,_=self.scripted("answer")
        entered,release=threading.Event(),threading.Event()
        original=CodexProcess._start_turn
        def delayed(backend,text,run):
            entered.set();release.wait(3);original(backend,text,run)
        with unittest.mock.patch.object(CodexProcess,"_start_turn",delayed):
            manager=self.server.sessions;session=manager.create("codex",self.tmp.name,"do not send")
            try:
                self.assertTrue(entered.wait(2));self.assertEqual(manager.interrupt(session.session_id),"interrupted")
            finally: release.set()
            self.wait(lambda:not session.busy,timeout=3)
        self.assertFalse(any(m.get("method")=="turn/start" for m in self.received(log)))

    def test_codex_turn_start_rejected_or_unanswered_frees_the_session_in_error(self):
        manager = self.server.sessions
        for mode, error in (("error", "RuntimeError"), ("unanswered", "TimeoutError")):
            with self.subTest(mode=mode):
                self.scripted(mode)
                with unittest.mock.patch.object(CodexProcess.call, "__defaults__", (0.3,)):
                    session = manager.create("codex", self.tmp.name, "第一问")
                    self.wait(lambda: not session.busy, timeout=3.0)
                self.assertEqual(self.own(session.session_id)["state"], "error")
                [line] = [line["text"] for line in session.lines if line["role"] == "error"]
                self.assertIn(error, line)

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

    def test_codex_sandbox_follows_the_mode_and_survives_resume(self):
        log, _ = self.scripted("answer")
        manager = self.server.sessions
        default = manager.create("codex", self.tmp.name, "第一问")
        self.wait(lambda: not default.busy, timeout=3.0)
        write = manager.create("codex", self.tmp.name, "第一问", mode="workspace_write")
        self.wait(lambda: not write.busy, timeout=3.0)
        starts = [m["params"] for m in self.received(log) if m.get("method") == "thread/start"]
        self.assertEqual(starts, [{"cwd": self.tmp.name, "sandbox": "read-only"},
                                  {"cwd": self.tmp.name, "sandbox": "workspace-write"}])
        manager.reap(now=time.monotonic() + manager.idle_after + 1)
        self.wait(lambda: not manager.alive(write.session_id), timeout=3.0)
        self.assertEqual(manager.message(write.session_id, "第二问"), "started")
        self.wait(lambda: not write.busy, timeout=3.0)
        [resume] = [m["params"] for m in self.received(log) if m.get("method") == "thread/resume"]
        self.assertEqual(resume, {"threadId": "thr-1", "sandbox": "workspace-write"})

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

    def reads(self, manager, session_id):
        """What the page reads of a session's lines, from each cursor it can hold."""
        return [manager.lines(session_id, after) for after in (-1, 0, 2, 9, 600)]

    def test_an_archived_session_keeps_no_lines_in_memory_and_reads_them_unchanged(self):
        path = Path(self.tmp.name) / "agentd.db"
        first = self.stored_manager(path)
        kept, archived = self.stored_session(first), self.stored_session(first)
        for i in range(505):  # past LINES_KEPT: the oldest are trimmed in memory and in the store alike
            first.add_line(archived, ("user", "agent", "tool")[i % 3], f"第 {i} 行")
        first.add_line(kept, "user", "第一问")
        before = {s.session_id: self.reads(first, s.session_id) for s in (kept, archived)}
        self.assertEqual([l["seq"] for l in before[archived.session_id][1][0]][:2], [6, 7])
        self.assertEqual(self.archive(first, archived), 200)
        self.assertIsNone(archived.lines)
        self.assertEqual(self.reads(first, archived.session_id), before[archived.session_id])
        second = self.stored_manager(path)
        self.assertIsNone(second.sessions[archived.session_id].lines)
        self.assertEqual(len(second.sessions[kept.session_id].lines), 1)
        for session_id, reads in before.items():
            self.assertEqual(self.reads(second, session_id), reads)
        restored = second.sessions[archived.session_id]
        self.assertEqual(second.message(archived.session_id, "再问"), "archived")
        self.assertEqual(self.archive(second, restored, archived=False), 200)
        self.assertEqual(list(restored.lines), before[archived.session_id][1][0])
        second.add_line(restored, "user", "再问")
        lines, cursor = second.lines(archived.session_id, 505)
        self.assertEqual(([(l["seq"], l["role"], l["text"]) for l in lines], cursor), ([(506, "user", "再问")], 506))

    def test_a_line_that_arrives_while_archived_is_read_as_before(self):
        path = Path(self.tmp.name) / "agentd.db"
        first = self.stored_manager(path)
        session = self.stored_session(first)
        first.add_line(session, "user", "第一问")
        session.busy = True  # its turn is running: it is not archived
        self.assertEqual(self.archive(first, session), 409)
        self.assertEqual([l["text"] for l in session.lines], ["第一问"])
        session.busy = False
        self.assertEqual(self.archive(first, session), 200)
        first.add_line(session, "agent", "迟到的回答")  # the CLI it left running writes after the turn
        expected = [(1, "user", "第一问"), (2, "agent", "迟到的回答")]
        shown = lambda manager: [(l["seq"], l["role"], l["text"]) for l in manager.lines(session.session_id, 0)[0]]
        self.assertEqual(shown(first), expected)
        self.assertEqual(shown(self.stored_manager(path)), expected)
        self.assertEqual(self.archive(first, session, archived=False), 200)
        self.assertEqual(shown(first), expected)

    def test_a_line_the_store_missed_keeps_an_archived_session_in_memory(self):
        first = self.stored_manager(Path(self.tmp.name) / "agentd.db")
        session = self.stored_session(first)
        first.add_line(session, "user", "第一问")
        session.lines.append({"seq": 2, "role": "agent", "text": "未存下", "ts": 0.0})  # its INSERT failed
        self.assertEqual(self.archive(first, session), 200)
        self.assertEqual([l["text"] for l in first.lines(session.session_id, 0)[0]], ["第一问", "未存下"])

    def test_clear_deletes_the_stored_sessions_and_lines(self):
        path = Path(self.tmp.name) / "agentd.db"
        manager = self.stored_manager(path)
        session = self.stored_session(manager)
        manager.add_line(session, "user", "第一问")
        manager.clear()
        self.assertIsNone(self.stored_manager(path).lines(session.session_id, 0))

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
            self.assertEqual(hooks["PermissionRequest"][0]["hooks"][0]["timeout"], 10)
        env = {"PATH": "/bin", "ANTHROPIC_API_KEY": "k", "AGENTD_HOOK_TOKEN": "t", "AGENTD_PORT": "1",
               "AAC_CODEX_API_KEY": "c", "AAC_TTS_TOKEN": "s"}
        with unittest.mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(child_env(), {"PATH": "/bin", "ANTHROPIC_API_KEY": "k"})
        with unittest.mock.patch.dict(os.environ, {**env, "AAC_ANTHROPIC_API_KEY": "k"}, clear=True):
            self.assertEqual(child_env(), {"PATH": "/bin"})


class LatestAnnouncementTest(unittest.TestCase):
    """While speech plays, an own session's announcements keep only its newest valid state."""
    request, wait = SessionsTest.request, SessionsTest.wait

    def setUp(self):
        enable_plugins(self, "coding_sessions")
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        gate = Gate(enabled=True)
        # The ticker never runs by itself: each test runs the ticks it means.
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, gate=gate, tick_interval=3600)
        self.server.broker.window = 5.0
        self.server.sessions = SessionManager(
            self.server.broker, self.server.announce, Path(self.tmp.name),
            f"http://127.0.0.1:{self.server.server_port}", HOOK, hook_timeout=10, argv=fake_argv)
        self.relay = self.server.speech = test_server.FakeRelay()
        self.thread = serve_in_thread(self.server)
        # An own Claude session in a turn, as its CLI's hooks name it.
        self.session = OwnSession("claude", self.tmp.name, "写文件")
        self.session.native_id, self.session.busy = "native-1", True
        self.server.sessions.sessions[self.session.session_id] = self.session

    def tearDown(self):
        self.server.sessions.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.tmp.cleanup()

    def hook(self, name, **extra):
        return self.request("POST", "/hook/claude", {"hook_event_name": name, "session_id": "native-1",
                                                     "cwd": self.tmp.name, **extra}, token=HOOK)

    def announce(self, kind, headline):
        self.server.announce({"ts": time.time(), "level": "P1", "kind": kind, "headline": headline,
                              "project": self.tmp.name, "session_id": self.session.session_id, "detail": None})

    def test_exit_of_claude_cancels_the_card_its_hook_opened(self):
        write = {"tool_name": "Write", "tool_input": {"file_path": "x.txt", "content": "hi"}}
        asking = threading.Thread(target=self.hook, args=("PermissionRequest",), kwargs=write)
        asking.start()
        [card] = self.wait(self.server.broker.pending)
        backend = self.session.backend = types.SimpleNamespace(
            stderr_tail=lambda: "", proc=types.SimpleNamespace(returncode=0), stop=lambda timeout=None: None)
        self.server.sessions.exited(self.session, backend)
        self.assertEqual(self.server.broker.decide(card["request_id"], card["generation"], "allow"),
                         (False, "cancelled"))
        asking.join(5)


class CloseTest(unittest.TestCase):
    """SessionManager.close leaves no process behind."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.pids = Path(self.tmp.name) / "pids"
        self.pids.mkdir()

    def started(self, kind, count):
        """A manager with count busy sessions on CLOSE_BACKEND, and every pid they started."""
        argv = lambda target, settings=None, resume=None, mode="read_only": [  # noqa: E731
            sys.executable, "-c", CLOSE_BACKEND, str(self.pids), kind]
        manager = SessionManager(ApprovalBroker(), lambda announcement: None, Path(self.tmp.name),
                                 "http://127.0.0.1:1", HOOK, hook_timeout=10, argv=argv)
        for i in range(count):
            manager.create("claude", self.tmp.name, f"任务{i}")
        deadline = time.monotonic() + 10
        while len(files := [f for f in self.pids.iterdir() if f.name.isdigit()]) < count:
            self.assertLess(time.monotonic(), deadline, "backends did not start")
            time.sleep(0.02)
        pids = [int(pid) for f in files for pid in f.read_text(encoding="utf-8").split()]
        self.addCleanup(self.kill, pids)
        return manager, pids

    @staticmethod
    def kill(pids):
        for pid in pids:
            try:
                if exists(pid):
                    os.kill(pid, getattr(signal, "SIGKILL", signal.SIGTERM))  # Windows ends it at once on SIGTERM
            except OSError:
                pass

    def assertGone(self, pids, within=1.0):
        # An orphaned grandchild is reaped by launchd, not at once.
        deadline = time.monotonic() + within
        while (alive := [pid for pid in pids if exists(pid)]) and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertEqual(alive, [])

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


def exists(pid):
    if sys.platform == "win32":  # os.kill(pid, 0) would end the process there
        import ctypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = ctypes.c_void_p
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(ctypes.c_void_p(handle), 0) == 0x102  # WAIT_TIMEOUT: still running
        finally:
            kernel32.CloseHandle(ctypes.c_void_p(handle))
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


if __name__ == "__main__":
    unittest.main()
