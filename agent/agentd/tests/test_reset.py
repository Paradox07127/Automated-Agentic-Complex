"""Unified reset from the control panel: POST /reset stops the writers, clears every user-data store and checks it."""
from contextlib import closing
import http.client
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import add_episode, deny_blacklist, HANG, NO_LOG  # noqa: E402
from brain.egress import EgressPolicy  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from character.character_state import CharacterState  # noqa: E402
from personal.schedules import Schedules
from personal.commitments import Commitments  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from character.proactive_log import ProactiveLog  # noqa: E402
from character.gate import Gate  # noqa: E402
from personal.history import History  # noqa: E402
from personal import conversation_deletion
from character.judge import Judge, RulesBackend  # noqa: E402
from personal.memory import Memory  # noqa: E402
from personal.rituals import Rituals
from character.proactive import Proactive  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.inbox import Inbox  # noqa: E402
from sessions.own import OwnSession, SessionManager  # noqa: E402
from support import enable_plugins
from infra.store import checkpoint, open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
from test_sessions import fake_argv  # noqa: E402
from test_server import KernelLines  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
from support import serve_in_thread  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from mocap.service import MocapService  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402
from motion.performer import TRIED_DIR, Performer  # noqa: E402
from motion.settings import MotionSettings  # noqa: E402
import test_motion_performer as motion_base  # noqa: E402
from test_motion_library import seed  # noqa: E402

HOOK, UI = "hook-token", "ui-token"
CONFIRM = {"confirm": "delete all local data"}
CLEARED = {"agentd.sqlite": ("history_turns", "own_sessions", "trace_events", "facts", "fact_uses", "fact_sightings", "fact_marks", "ritual_log", "character_state", "character_state_log",
                            "desk_log",
                            "tasks", "task_events", "commitments", "schedules", "schedule_runs", "own_session_lines",
                            "idempotency_receipts", "episodes",
                            "session_summaries", "task_cards", "day_summaries", "proactive_log",
                            "agent_memory_processed", "memory_tombstones", "memory_agent_runs", "memory_agent_events", "personal_goals", "personal_jobs",
                            "personal_job_events", "personal_job_leases", "conversations", "conversation_turns",
                            "conversation_settings", "session_management", "personal_job_runs", "personal_deliveries",
                            "personal_delivery_events", "observation_briefs", "observation_brief_failures", "observation_content", "observation_frames", "observation_analyses", "observation_work_events", "observation_processed", "observation_input_identity", "observation_aliases"),
           "attention.sqlite": ("events", "context", "events_raw")}
KEPT = ("memory_settings", "capture_budget", "model_usage", "gate_day")
LOGS = ("capture.jsonl", "capture-judge.jsonl", "proactive-judge.jsonl")
LAUNCHER = Path(__file__).resolve().parents[3] / "app" / "Resources" / "agentd_launcher.py"


def reset_local_data(state):
    """agentd's `--reset-local-data` on state through the launcher, as the shell runs it: (exit code, its JSON line)."""
    done = subprocess.run([sys.executable, "-I", str(LAUNCHER), "--agentd-dir", str(Path(__file__).resolve().parents[1]),
                           "--", "--state-dir", str(state), "--reset-local-data"],
                          capture_output=True, text=True, encoding="utf-8", timeout=120)
    lines = done.stdout.splitlines()
    return done.returncode, json.loads(lines[-1]) if lines else done.stderr


class ScheduleResetTest(unittest.TestCase):
    def test_reset_retires_dispatch_cards_before_it_stops_sessions(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as root:
            db = open_store(Path(root) / 'agentd.sqlite')
            self.addCleanup(db.close)
            with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
                server = AgentdServer(('127.0.0.1', 48810), HOOK, UI)
            self.addCleanup(server.server_close)
            server._stopped.set(); server._ticker.join(2)
            server.memory = Memory(db)
            card = server.broker.open("agentd", "d-1", "codex", tool_summary="x", kind="dispatch",
                                      dispatch={"target": "codex", "cwd": root, "prompt": "x"}, window=600.0)
            seen = []

            class Sessions:
                store = None

                def stop_all(self, timeout):
                    seen.append(card.status)  # an allow on a card still pending here would start a session

                def clear(self):
                    pass
            server.sessions = Sessions()
            status, body = server.reset()
            self.assertEqual(status, 200, body)
            self.assertEqual(seen, ["cancelled"])


class ResetTest(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.state = state = Path(self.tmp.name)
        self.db = state / "agentd.sqlite"
        server = self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        server.character = "aster"  # these fixtures start as aster and switch to birch
        server.character_agent = KernelLines(server)
        server.broker.window = 5.0
        server.history = History(open_store(self.db), character_id=server.character)
        server.memory = Memory(open_store(self.db))
        server.rituals = Rituals(open_store(self.db), memory=server.memory, character=lambda: server.character,
                                 on_change=lambda: None, greeted=lambda day: False)
        server.trace = TraceStore(open_store(self.db), producer_epoch=server.registry.epoch)
        server.sessions = server.dispatcher.sessions = SessionManager(
            server.broker, server.announce, state, f"http://127.0.0.1:{server.server_port}", HOOK, hook_timeout=10,
            argv=fake_argv, store=open_store(self.db))
        server.attention = AttentionStore(state / "attention.sqlite", Blacklist(deny_blacklist(state / "blacklist.json")))
        server.capture = CaptureManager(server.feed, server.attention.blacklist, server.attention.focus,
                                        state / "capture.jsonl", judge_log=state / "capture-judge.jsonl",
                                        budget_db=open_store(self.db))
        server.proactive = Proactive(server.attention, server.gate, server.feed.publish, server.busy,
                                     claim=server.claim_line, activity=lambda: None,
                                     sessions=server.registry.snapshot, log=NO_LOG,
                                     judge=Judge(RulesBackend({}), state / "proactive-judge.jsonl"))
        server.egress = EgressPolicy()
        server.state = CharacterState(open_store(self.db), lambda cid: None)
        server.state.use("aster")
        server.load_receipts(open_store(self.db), server._receipts_lock)
        self.thread = serve_in_thread(server)

    def tearDown(self):
        self.server.sessions.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.tmp.cleanup()

    def request(self, method, path, body=None, token=UI):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        conn.request(method, path, body=None if body is None else json.dumps(body).encode(), headers=headers)
        response = conn.getresponse()
        data = json.loads(response.read() or b"null")
        conn.close()
        return response.status, data

    def count(self, name, table):
        db = sqlite3.connect(str(self.state / name))
        try:
            return db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        finally:
            db.close()

    def turn(self, text):
        self.server.history.record(
            turn_id="t", source="text", character_id="aster", persona_revision=None, user_text=text,
            reply=f"回{text}", state="completed", started_at=time.time())

    def seed(self):
        server, now = self.server, time.time()
        self.turn("你好")
        session = OwnSession("claude", self.tmp.name, "看一下仓库")
        server.sessions.sessions[session.session_id] = session
        server.sessions.save(session)
        server.sessions.add_line(session, "user", "看一下仓库")
        server._open_trace("line-1", 1, "text", "你好")
        fact=server.memory.add("管理员喜欢猫", "asserted_by_user")
        server.memory.record_uses([(fact,1)],"seed-memory-line","injected")
        server.memory.set_mark(fact, "locked", True)
        with server.memory.lock:
            server.memory._sight(fact, [{"source_id": "seed", "at": 1}], 0.9); server.memory.db.commit()
        server.rituals.begin("morning","seed-ritual")
        server.rituals.settled("seed-ritual","completed")
        server.memory.set_paused(False)
        server.attention.ingest({"ts": now, "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}})
        server.attention.ingest_browser({"type": "page", "ts": now, "url_host": "a.com", "title": "A",
                                         "text": "正文"})
        server.attention.ingest_events([{"ts": now, "kind": "value", "app": "Xcode", "value": "写一半"}])
        server.capture.budget.reserve("budget-1")
        db = open_store(self.db)
        TaskLedger(db).create("task-1", "claude", self.tmp.name, "看一下仓库", "read_only")
        Commitments(db).add("喝水", now + 600)
        schedules = Schedules(db)
        schedule = schedules.add('日报', '总结提交', {'kind': 'daily', 'at': '18:30', 'weekdays': [1, 2, 3, 4, 5]})
        schedules.run_now(schedule['schedule_id'])
        Gate(db=db).commit()
        episodes = Episodes(db)
        edited = add_episode(episodes, now - 600, now, "写代码", "你在写代码。", apps=["Xcode"])
        db.execute("UPDATE episodes SET title = ?, description = ?, edited = 1 WHERE id = ?", ("改过", "你改过了。", edited))
        db.commit()
        ProactiveLog(db).shown("line-p", "line", "comment", None, "在忙什么", None, None, now)
        work = WorkLog(db, lambda: "aster")
        ses = work.add_segment("agent_session", "sid-1", now - 600, now, input_sha256="h", requires=[], sources=["obs-1"])
        work.complete_segment(ses, {"title": "写代码", "goal": "g", "goal_authority": "user_said", "did": [], "outcome": "o",
                                    "status": "done", "blockers": [], "next_steps": [], "task_hint": None,
                                    "project": None, "user_facts": []})
        work.upsert_task({"project": None, "title": "写代码", "goal": "g", "goal_authority": "inferred", "status": "active",
                          "status_authority": "inferred", "progress": "p", "next_step": None, "blockers": [],
                          "first_at": now, "last_at": now, "requires": []})
        work.put_day("day", "2026-11-04", {"timezone": "UTC", "headline": "h", "body": {}, "inject": "i", "partial": True,
                                           "sources": [], "requires": []})
        from character_agent.services.jobs import JobStore
        jobs = JobStore(Memory(db))
        goal = jobs.create_goal('测试目标', '保留来源并验证删除')
        jobs.submit('测试后台工作', {'user_request': '测试数据'}, goal['goal_id'])
        jobs.claim()
        db.execute("INSERT INTO personal_deliveries(delivery_id,canonical_task_id,run_id,character_id,generation,revision,state,outcome,verification_source,title,payload,produced_at) VALUES('delivery-reset','task:task-1','reset-run','aster',1,1,'produced','needs_review','unverified','synthetic result','{}',?)", (now,))
        db.execute("INSERT INTO personal_delivery_events VALUES('delivery-reset',1,'produced',?,'product')", (now,))
        db.execute("INSERT INTO observation_briefs VALUES('brief-reset','aster','daily','2026-10-30','America/New_York',?,?,?,'completed',1,'{}','[]',0)", (now-86400,now,now))
        db.execute("INSERT INTO observation_brief_failures VALUES('brief-reset','invalid_brief_shape','observed_details[0].detail',?)", (now,))
        db.execute("INSERT INTO observation_content VALUES('hash-reset','complete evidence',NULL,?)",(now,))
        db.execute("INSERT INTO observation_frames VALUES('obs-reset','aster',?,'native_ax','editor','v1',1,'[]','{}','hash-reset',NULL)",(now,))
        db.execute("INSERT INTO observation_analyses VALUES('analysis-reset','aster',?,'run-reset','{}','[]')",(now,))
        db.execute("INSERT INTO observation_processed VALUES('obs-reset','analysis-reset',?)",(now,))
        db.execute("INSERT INTO observation_input_identity VALUES('event-reset','obs-reset')")
        db.execute("INSERT INTO observation_aliases VALUES('alias-reset','obs-reset')")
        db.execute("INSERT INTO observation_work_events VALUES('work-reset','aster',?,'task','{}','[]','analysis-reset')",(now,))
        db.execute("INSERT INTO agent_memory_processed VALUES('synthetic-source','digest')")
        db.execute("INSERT INTO memory_tombstones VALUES('digest',?)",(now,))
        db.execute("INSERT INTO desk_log (kind, at) VALUES ('pat', ?)", (now,))
        db.execute("INSERT INTO memory_agent_runs VALUES('memory-run','codex','native','aster',?,NULL,'running','v1','digest','{}',NULL)", (now,))
        db.execute("INSERT INTO memory_agent_events VALUES('memory-run',1,?,'proposal','{}')", (now,))
        db.execute("INSERT INTO model_usage (day, model, call, calls, input_tokens, cache_creation_input_tokens,"
                   " cache_read_input_tokens, output_tokens, cost_usd) VALUES ('2026-10-19', 'm', 'mouth', 1, 1, 0,"
                   " 0, 1, 0.1)")
        db.commit()
        db.close()
        server.capture._log("deny", 7, "daily_cap")
        server._proactive_lines.append("old-line")
        server.proactive._judge_lines["old-line"] = "j2"
        server.capture.judge.feedback("j1", "useful")
        server.proactive.judge.feedback("j2", "useful")
        server.state.on_event("dispatch_done")
        server.state.flush()
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=10)
        conn.request("POST", "/say", body=json.dumps({"text": ""}).encode(),
                     headers={"Authorization": f"Bearer {UI}", "Content-Type": "application/json",
                              "Idempotency-Key": "seed-key"})
        conn.getresponse().read()
        conn.close()

    def test_reset_empties_every_store_and_log_and_keeps_settings(self):
        self.seed()
        self.server.trace.flush()
        for name, tables in CLEARED.items():
            for table in tables:
                self.assertGreater(self.count(name, table), 0, table)
        for log in LOGS:
            self.assertGreater((self.state / log).stat().st_size, 0, log)
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertFalse(self.server.feedback("old-line", "useful"))
        self.assertEqual(body["rows"], {t: 0 for tables in CLEARED.values() for t in tables})
        self.assertEqual(set(body["deleted"]), set(body["rows"]))
        self.assertTrue(all(n > 0 for n in body["deleted"].values()), body["deleted"])
        self.assertEqual(sorted(body["logs"]), sorted(LOGS))
        self.server.trace.flush()
        for name, tables in CLEARED.items():
            for table in tables:
                self.assertEqual(self.count(name, table), 0, table)
        for log in LOGS:
            self.assertEqual((self.state / log).stat().st_size, 0, log)
        for table in KEPT:
            self.assertGreater(self.count("agentd.sqlite", table), 0, table)
        self.assertEqual(self.server.sessions.sessions, {})
        self.assertFalse(self.server.sessions.closed)
        self.assertEqual(self.server.rituals.today(),[])
        items = self.server.feed.since(0)
        # the empty stack goes out before the reset, on which a client reads /stack again
        self.assertEqual([i["event"] for i in items], ["reset", "inbox"])
        self.assertIn("at", items[0]["data"])

    def test_reset_deletes_the_inbox_and_focus_files_set_aside_as_unreadable_and_says_when_one_stays(self):
        from character.focus import Focus
        from infra import paths
        server, inbox, focus = self.server, self.state / "inbox.json", paths.focus(self.state)
        settings = self.state / "voice-tuning.json.unreadable"  # a setting's, which a reset keeps
        settings.write_text("kept", encoding="utf-8")
        for path in (inbox, focus):
            path.write_text('{"unread": [{"text": "私密想法"', encoding="utf-8")
        server.inbox.keep(inbox, "launch-1")
        server.focus = Focus(focus)
        self.assertFalse(server.focus.running())
        (self.state / "inbox.json.unreadable-2").write_text("私密想法", encoding="utf-8")
        aside = [self.state / name for name in ("inbox.json.unreadable", "inbox.json.unreadable-2", "focus.json.unreadable")]
        others = [self.state / name for name in ("inbox.json.unreadable-notes", "inbox.json.unreadable.bak", "focus.json.unreadable.bak")]
        for path in others:  # names neither file is set aside under
            path.write_text("kept", encoding="utf-8")
        self.assertTrue(all(path.is_file() for path in aside))
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertEqual([path for path in aside if path.exists()], [])
        self.assertTrue(settings.is_file())
        self.assertTrue(all(path.is_file() for path in others))
        held = self.state / "inbox.json.unreadable-3"  # a name unlink cannot take
        (held / "copy").mkdir(parents=True)
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual((status, body.get("error")), (500, "reset_incomplete"), body)

    def test_reset_deletes_the_mocap_clips_and_her_motion_library(self):
        self.server.mocap = MocapService(MocapSettings(self.state, MemorySecrets()), lambda: None,
                                         self.state / "mocap-cache")
        clip = "mc-0000000000000000"
        self.server.mocap.store.put(clip, b"{}", b"keys", generation=self.server.mocap.store.generation)
        performer = self.server.motion = Performer(
            MotionSettings(self.state, MemorySecrets()), self.server.registry.publish_event,
            lambda: motion_base.fixture_package(self.state / "pkg"), self.state / "motion-cache",
            offer=self.server.spatial.offer, client=motion_base.FakeClient(motion_base.Clock()),
            retarget=motion_base.FakeRetarget, service_url=motion_base.SERVICE_URL)
        seed(performer.tried, "A person waves.")
        performer._recent.append("A person waves.")
        self.assertEqual(len(performer.library()), 1)
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertIsNone(self.server.mocap.store.get(clip))
        self.assertFalse((self.server.mocap.store.root / clip).exists())
        self.assertEqual((performer.library(), performer.recent_prompts()), ([], []))
        self.assertEqual([path for path in (self.state / TRIED_DIR).rglob("*") if path.is_file()], [])

    def test_reset_deletes_the_mocap_clips_left_while_the_plug_in_is_off(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        self.server.state_dir = self.state
        clip = self.state / "mocap-cache" / "clips" / "mc-0000000000000000"
        clip.mkdir(parents=True)
        (clip / "keys.bin").write_bytes(b"keys")
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertFalse((self.state / "mocap-cache").exists())

    def test_a_history_clear_cut_off_before_the_run_ledger_forgot_its_runs_is_finished_on_the_next_start(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        history, runs = self.server.history, controller.store
        conversation = history.conversations.active
        self.turn("你好")
        runs.begin("t", conversation, "aster", 0)
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'}, conversation_id=conversation)
        runs.begin(job['run_id'], conversation, 'aster', 0)

        def ledger():
            return {r[0] for r in runs.db.execute("SELECT run_id FROM character_runs")}
        with patch.object(runs, "forget_runs", side_effect=RuntimeError), patch.object(self.server, "handle_error"):
            self.request("DELETE", "/memory?scope=history")  # as a process that ends between the two stores' commits
        self.assertEqual((self.count("agentd.sqlite", "history_turns"), ledger()), (0, {"t", job['run_id']}))
        conversation_deletion.recover(history.db, history.lock, None, runs=runs)  # as a start does
        self.assertEqual(ledger(), {job['run_id']})

    def test_unknown_shared_table_cannot_be_silently_skipped(self):
        self.seed()
        db=open_store(self.db)
        try:
            db.execute("CREATE TABLE future_user_data (text TEXT)")
            db.execute("INSERT INTO future_user_data VALUES ('synthetic')");db.commit()
            status,body=self.request("POST","/reset",CONFIRM)
            self.assertEqual((status,body),(500,{"error":"reset_schema_unclassified"}))
            self.assertGreater(self.count("agentd.sqlite","facts"),0)
            self.assertEqual(self.count("agentd.sqlite","future_user_data"),1)
        finally: db.close()

    def test_writes_are_refused_while_reset_runs_and_work_after(self):
        inside, release = threading.Event(), threading.Event()
        clear = self.server.history.clear

        def held():
            inside.set()
            release.wait(5)
            return clear()

        self.server.history.clear = held
        epoch = self.server.feed.stream_epoch
        result = {}
        resetter = threading.Thread(target=lambda: result.update(
            zip(("status", "body"), self.request("POST", "/reset", CONFIRM))))
        resetter.start()
        try:
            self.assertTrue(inside.wait(5))
            refused = (503, {"error": "resetting"})
            beat = {"ts": time.time(), "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}}
            self.assertEqual(self.request("POST", "/say", {"text": "你好"}), refused)
            self.assertEqual(self.request("POST", "/hook/claude", {"hook_event_name": "Stop", "session_id": "A"},
                                          token=HOOK), refused)
            self.assertEqual(self.request("POST", "/context/attention", beat), refused)
            self.assertEqual(self.request("DELETE", "/memory?scope=all"), refused)
            self.assertEqual(self.request("PUT", "/memory/paused", {"paused": True}), refused)
            switches = {"stay_in_place": True, "sit_window_top": True, "hold_window_edge": True}
            self.assertEqual(self.request("PUT", "/behavior/switches", switches), refused)
            receipt = {"behavior_id": "b-1-1", "phase": "running", "reason": None, "at_ms": 1, "turn_generation": 0}
            self.assertEqual(self.request("POST", "/behavior/receipts", receipt), refused)
            self.assertEqual(self.request("POST", "/character/prepare", {"id": "birch"}), refused)
            self.assertEqual(self.request("POST", "/character/commit", {"switch_id": "k2-0"}), refused)
            self.assertEqual(self.request("POST", "/character/abort", {"switch_id": "k2-0"}), refused)
            self.assertEqual(self.request("GET", "/state")[0], 200)
            self.assertEqual(self.request("POST", "/reset", CONFIRM), (409, {"error": "resetting"}))
        finally:
            release.set()
            resetter.join(10)
        self.assertEqual(result["status"], 200, result.get("body"))
        self.assertNotEqual(self.server.feed.stream_epoch, epoch)
        beat = {"ts": time.time(), "idle_s": 0, "front": {"app": "Xcode", "window_id": 7}}
        self.assertEqual(self.request("POST", "/context/attention", beat), (200, {}))
        self.assertEqual(self.request("DELETE", "/memory?scope=facts"),
                         (200, {"facts_deleted": 0}))
        status, body = self.request("POST", "/sessions", {"target": "claude", "cwd": self.tmp.name, "prompt": "再来"})
        self.assertEqual((status, body["state"]), (201, "accepted"))

    def test_a_line_that_outlives_the_reset_deadline_writes_nothing_after_it(self):
        entered, release = threading.Event(), threading.Event()

        class SlowMouth:
            history = []

            def pick_facts(self, *_args, **_kwargs):
                return {"trusted": [], "low_trust": []}

            def stream(self, text, context):
                entered.set()
                release.wait(5)  # the model call does not yield before reset gives up waiting
                yield "晚到的回复。"

        self.server.mouth = SlowMouth()
        self.assertEqual(self.request("POST", "/say", {"text": "你好"})[0], 202)
        self.assertTrue(entered.wait(5))
        status, body = self.server.reset(timeout=0.2)
        self.assertEqual((status, body["rows"]["history_turns"], body["rows"]["trace_events"]), (200, 0, 0))
        release.set()
        deadline = time.monotonic() + HANG
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertFalse(self.server._live_lines)
        self.assertEqual((self.count("agentd.sqlite", "history_turns"), self.count("agentd.sqlite", "trace_events")),
                         (0, 0))

    def test_a_model_run_that_ends_once_the_rows_are_gone_leaves_none_behind(self):
        from character_agent.integration import CharacterAgentController
        started, emptied = threading.Event(), threading.Event()

        class Session:
            def stream(self, *_, cancelled, **__):
                started.set()
                while not cancelled():
                    time.sleep(0.01)
                yield from ()

            def interrupt(self):
                pass

            def close(self):
                emptied.wait(HANG)
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state,
                                                                            session_factory=lambda _: Session())
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        controller.settings.save({"backend": "codex", "runtime_source": "local"})
        controller.semantic.on_usage = self.server._decision

        def summarize():
            with self.assertRaises(ValueError):
                controller.semantic.run("worklog_deep", "Return JSON", {})
        worker = threading.Thread(target=summarize, daemon=True)
        worker.start()
        self.assertTrue(started.wait(HANG))
        forget = self.server.forget_user_state

        def late():
            forget()
            emptied.set()
            worker.join(HANG)
        with patch.object(self.server, "forget_user_state", late):
            status, body = self.server.reset()
        self.assertEqual((status, {table: n for table, n in body["rows"].items() if n}), (200, {}))

    def test_reset_needs_the_exact_confirmation_and_the_ui_token(self):
        self.turn("留着")
        self.assertEqual(self.request("POST", "/reset", {"confirm": "yes"}),
                         (400, {"error": "invalid_payload", "path": "confirm"}))
        self.assertEqual(self.request("POST", "/reset", {**CONFIRM, "also": 1}),
                         (400, {"error": "invalid_payload", "path": "also"}))
        self.assertEqual(self.request("POST", "/reset"), (400, {"error": "invalid_body_size"}))
        self.assertEqual(self.request("POST", "/reset", CONFIRM, token=None)[0], 401)
        self.assertEqual(self.request("POST", "/reset", CONFIRM, token=HOOK)[0], 401)
        self.assertEqual(self.count("agentd.sqlite", "history_turns"), 1)

    def test_a_reset_a_reader_keeps_from_emptying_the_wal_is_incomplete_and_the_next_one_clears_it(self):
        marker = "reset-marker-" + "7a1d4b" * 8
        for _ in range(20):
            self.turn(marker)
        wal = Path(f"{self.db}-wal")
        reader = sqlite3.connect(self.db)
        self.addCleanup(reader.close)
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM history_turns").fetchone()  # its snapshot still has the marker rows
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual((status, body.get("error")), (500, "reset_incomplete"), body)
        self.assertIn(marker.encode(), wal.read_bytes())
        self.assertFalse(checkpoint(self.server.history))
        reader.rollback()
        self.assertTrue(checkpoint(self.server.history))
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertNotIn(marker.encode(), wal.read_bytes() if wal.exists() else b"")
        self.assertNotIn(marker.encode(), self.db.read_bytes())


class ResetLocalDataTest(unittest.TestCase):
    """`--reset-local-data`: POST /reset's deletion with no agentd running, also when a store will not open."""
    def setUp(self):
        self.state = Path(self.enterContext(tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")))

    def count(self, name, table):
        with closing(sqlite3.connect(self.state / name)) as db:
            return db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]

    def test_a_corrupt_store_is_removed_and_the_others_are_still_cleared(self):
        attention = AttentionStore(self.state / "attention.sqlite", Blacklist(deny_blacklist(self.state / "blacklist.json")))
        attention.ingest_events([{"ts": time.time(), "kind": "value", "app": "Xcode", "value": "写一半"}])
        attention.close()
        self.assertGreater(self.count("attention.sqlite", "events_raw"), 0)
        (self.state / "agentd.sqlite").write_bytes(b"not a database " * 512)
        (self.state / "agentd.sqlite-wal").write_bytes(b"junk")
        (self.state / "capture.jsonl").write_text('{"ts": 1}\n', encoding="utf-8")
        inbox = Inbox(lambda event, data: None)
        inbox.keep(self.state / "inbox.json", "launch-1")
        inbox.add_unread({"kind": "line", "id": "l1", "text": "第一句。"})
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertEqual((line["removed_corrupt"], line["logs"], line["rows"]),
                         (["agentd.sqlite"], ["capture.jsonl"], {"events": 0, "context": 0, "events_raw": 0}))
        self.assertGreater(line["deleted"]["events_raw"], 0)
        self.assertFalse((self.state / "agentd.sqlite").exists())
        self.assertFalse((self.state / "agentd.sqlite-wal").exists())
        self.assertEqual(self.count("attention.sqlite", "events_raw"), 0)
        self.assertEqual((self.state / "capture.jsonl").stat().st_size, 0)
        self.assertFalse((self.state / "inbox.json").exists())
        open_store(self.state / "agentd.sqlite").close()  # agentd starts over on an empty store

    def test_the_trace_archive_and_the_focus_timer_are_removed(self):
        from infra import paths
        (self.state / "trace-archive").mkdir()
        (self.state / "trace-archive" / "2026-10-01.jsonl.gz").write_bytes(b"archived trace text")
        paths.focus(self.state).write_text('{"ends_at": 1}', encoding="utf-8")
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertFalse((self.state / "trace-archive").exists())
        self.assertFalse(paths.focus(self.state).exists())

    def test_a_user_store_from_a_newer_agentd_is_removed_whole(self):
        db = open_store(self.state / "agentd.sqlite")
        Commitments(db).add("喝水", time.time() + 600)
        db.execute("CREATE TABLE future_user_data (text TEXT)")
        db.execute("PRAGMA user_version = 99")
        db.commit()
        db.close()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line["removed_corrupt"]), (0, ["agentd.sqlite"]))
        open_store(self.state / "agentd.sqlite").close()  # agentd starts over on an empty store



if __name__ == "__main__":
    unittest.main()
