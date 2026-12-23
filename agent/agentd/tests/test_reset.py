"""Unified reset from the control panel: POST /reset stops the writers, clears every user-data store and checks it."""
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import shutil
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
from support import add_episode, deny_blacklist, HANG, NO_LOG, NO_SEMANTIC  # noqa: E402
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
from infra.store import FTS, checkpoint, open_store  # noqa: E402
from sessions.tasks import TaskLedger  # noqa: E402
from test_sessions import fake_argv  # noqa: E402
from test_server import KernelLines  # noqa: E402
from traces.trace_store import TraceStore  # noqa: E402
from support import serve_in_thread, wait_for  # noqa: E402
from infra.secrets import MemorySecrets  # noqa: E402
from mocap.service import MocapService  # noqa: E402
from mocap.settings import MocapSettings  # noqa: E402
from motion.performer import TRIED_DIR, Performer, ServiceError  # noqa: E402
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

    def turn(self, text, history=None):
        (history or self.server.history).record(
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

    def test_reset_empties_the_desktop_inbox_and_stack_and_nothing_announced_before_it_comes_back(self):
        server, path = self.server, self.state / "inbox.json"
        server.inbox.keep(path, "launch-1")

        def announced(kind):
            data = server.feed.publish("announce", {"level": "P2", "kind": kind, "headline": "私密提醒", "speak": False,
                                                    "state": "progress"})["data"]
            server.inbox.announced(data)
            server.stack_view.announce(data)
            return data

        before = [announced("session_done"), announced("dispatch_returned")]
        self.assertTrue(server.stack_view.collapse(f"announce-{before[0]['seq']}"))
        server.inbox.add_unread({"kind": "thought", "id": "t1", "text": "私密想法"})
        self.assertIn("私密", path.read_text(encoding="utf-8"))
        self.assertEqual(self.request("POST", "/reset", CONFIRM)[0], 200)
        empty = {"unread": None, "recent": []}

        def views():
            stack = self.request("GET", "/stack")[1]
            return self.request("GET", "/desktop/inbox")[1], stack["cards"], stack["history"]

        self.assertEqual(views(), (empty, [], []))
        self.assertFalse(path.exists())
        sent = {i["event"]: i["data"] for i in server.feed.since(0)}
        self.assertEqual((sent["inbox"]["recent"], sent["inbox"]["unread"], "stack" in sent), ([], None, False))
        for data in before:  # a follower that took them off the feed before the reset
            server.inbox.announced(data)
            server.stack_view.announce(data)
        self.assertEqual(views(), (empty, [], []))
        restarted = Inbox(lambda event, data: None)
        restarted.keep(path, "launch-1")
        self.assertEqual(restarted.view(), empty)
        after = announced("session_done")
        inbox, cards, _ = views()
        self.assertEqual(([x["id"] for x in inbox["recent"]], [c["id"] for c in cards]), ([f"announce-{after['seq']}"],) * 2)

    def test_a_reset_whose_inbox_file_cannot_go_lets_what_comes_after_through_and_nothing_from_before(self):
        server, path = self.server, self.state / "inbox.json"
        server.inbox.keep(path, "launch-1")

        def announced(headline):
            data = server.feed.publish("announce", {"level": "P2", "kind": "session_done", "headline": headline,
                                                    "speak": False, "state": "progress"})["data"]
            server.inbox.announced(data)
            server.stack_view.announce(data)
            return data
        before = announced("私密提醒")
        path.unlink()
        (path / "copy").mkdir(parents=True)  # a name unlink cannot take
        with patch.object(server, "handle_error"):
            self.assertEqual(self.request("POST", "/reset", CONFIRM)[1]["error"], "internal_error")
        server.inbox.announced(before)  # a follower that took it off the feed before the reset
        server.stack_view.announce(before)
        self.assertNotIn("私密提醒", json.dumps([server.feed.since(0), self.request("GET", "/stack")[1],
                                               self.request("GET", "/desktop/inbox")[1]], ensure_ascii=False))
        after = announced("新提醒")
        cards = self.request("GET", "/stack")[1]["cards"]
        recent = self.request("GET", "/desktop/inbox")[1]["recent"]
        self.assertEqual(([c["id"] for c in cards], [x["id"] for x in recent]), ([f"announce-{after['seq']}"],) * 2)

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

    @unittest.skipIf(sys.platform == "win32" or os.geteuid() == 0, "a folder's read bit holds only for a POSIX non-root user")
    def test_a_folder_that_cannot_be_listed_leaves_its_set_aside_files_counted_as_staying(self):
        from daemon.inbox import forget_set_aside
        folder = self.state / "unlisted"
        folder.mkdir()
        aside, other = folder / "inbox.json.unreadable", folder / "voice-tuning.json.unreadable"
        aside.write_text("私密想法", encoding="utf-8")
        other.write_text("kept", encoding="utf-8")
        folder.chmod(0o300)  # entries can be removed, not listed
        try:
            self.assertTrue(forget_set_aside(folder / "inbox.json"))
        finally:
            folder.chmod(0o700)
        self.assertEqual(forget_set_aside(folder / "inbox.json"), [])
        self.assertEqual((aside.exists(), other.exists()), (False, True))

    def test_history_clear_leaves_a_cleared_lines_end_on_the_replay_without_anything_it_said(self):
        self.turn("你好")
        self.server.feed.publish("line", {"line_id": "t", "text_delta": "回你好", "intents": ["私密意图"], "points": [],
                                          "final": True, "cancelled": False, "error": "model_error", "detail": "私密详情",
                                          "generation": 1, "run_id": "t", "lane": "agent", "conversation_id": "c",
                                          "guide_actions": [{"kind": "ask_followup", "question": "私密追问"}]})
        status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual(status, 200, body)
        ends = [i["data"] for i in self.server.feed.since(0) if i["event"] == "line"]
        self.assertEqual(ends, [{"seq": 1, "line_id": "t", "run_id": "t", "conversation_id": "c", "final": True, "generation": 1,
                                 "cancelled": False, "lane": "agent", "text_delta": "", "intents": [], "points": []}])

    def test_history_clear_deletes_the_inbox_files_set_aside_as_unreadable_and_fails_when_one_stays(self):
        path = self.state / "inbox.json"
        path.write_text('{"unread": [{"text": "私密想法"', encoding="utf-8")
        self.server.inbox.keep(path, "launch-1")
        self.assertTrue((self.state / "inbox.json.unreadable").is_file())
        (self.state / "inbox.json.unreadable-2").write_text("私密想法", encoding="utf-8")
        for name in ("inbox.json.unreadable-notes", "inbox.json.unreadable.bak"):  # names the inbox never sets aside under
            (self.state / name).write_text("kept", encoding="utf-8")
        status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual(status, 200, body)
        self.assertEqual(sorted(p.name for p in self.state.glob("inbox.json*")),
                         ["inbox.json", "inbox.json.unreadable-notes", "inbox.json.unreadable.bak"])
        (self.state / "inbox.json.unreadable-2" / "copy").mkdir(parents=True)  # a name unlink cannot take
        status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual((status, body.get("error")), (500, "internal_error"))

    def test_an_announcement_a_follower_places_as_the_reset_is_numbered_leaves_no_headline_in_the_replay(self):
        server = self.server
        server.inbox.keep(self.state / "inbox.json", "launch-1")

        def announce(headline):
            return server.feed.publish("announce", {"level": "P2", "kind": "session_done", "headline": headline,
                                                    "speak": False, "state": "progress"})["data"]

        late, publish = announce("私密提醒"), server.feed.publish

        def follower_places_late(event, data):
            item = publish(event, data)
            if event == "reset":  # the followers took it off the feed before the reset and place it only now
                server.inbox.announced(late)
                server.stack_view.announce(late)
            return item

        with patch.object(server.feed, "publish", follower_places_late):
            self.assertEqual(self.request("POST", "/reset", CONFIRM)[0], 200)
        self.assertNotIn("私密提醒", json.dumps(server.feed.since(0), ensure_ascii=False))
        after = announce("新提醒")
        server.inbox.announced(after)
        server.stack_view.announce(after)
        replay = json.dumps([i for i in server.feed.since(0) if i["event"] in ("inbox", "stack")], ensure_ascii=False)
        self.assertEqual((replay.count("新提醒") > 0, "私密提醒" in replay), (True, False))

    def test_reset_leaves_no_character_state_that_comes_back(self):
        from types import SimpleNamespace as NS
        from character.desk_log import TICK, DeskLog
        from character.focus import Focus
        from character.signals import Signals
        from character.thoughts import Thoughts
        from infra import paths
        from sessions.events import normalize_claude
        from sessions.registry import Registry
        from test_check_result import SWIFT
        from test_thoughts import FakeSemantic
        server, clock = self.server, [time.time()]
        server.desk = DeskLog(open_store(self.db), clock=lambda: clock[0])
        server.desk.span("visible", True)
        server.focus = Focus(paths.focus(self.state))
        server.focus_start(25)
        gate, registry, posts = Gate(enabled=True), Registry(coalesce=0), []
        signals = server.signals = Signals(gate, NS(post=posts.append, log=NO_LOG), registry, semantic=NO_SEMANTIC,
                                           egress=EgressPolicy())
        gate.typing = True
        for name, body in (("UserPromptSubmit", {}), ("PostToolUseFailure", {"tool_name": "Bash",
                           "tool_input": {"command": "swift test"}, **SWIFT}), ("Stop", {})):
            event = normalize_claude({"hook_event_name": name, "session_id": "A", "cwd": "/work/Endfield", **body})
            before = registry.sessions.get(event.key)
            signals.on_hook(event, body)
            registry.ingest(event)
            signals.on_transition(before and before.state, registry.sessions[event.key].to_dict(), event)
        jobs, published = [], []
        server.thoughts = Thoughts(Gate(enabled=True), lambda event, data: published.append(data), FakeSemantic(),
                                   egress=EgressPolicy(), log=NO_LOG, spawn=jobs.append, presence=lambda: "present")
        server.thoughts.notice("started")
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        jobs.pop()()  # the thought asked for before the reset
        self.assertEqual(published, [])
        gate.typing = False
        signals.tick(time.time() + 10)
        self.assertEqual(posts, [])
        self.assertFalse(server.focus.running())
        self.assertFalse(paths.focus(self.state).exists())
        self.assertFalse(server.gate.focus)
        reset_at = clock[0]
        server.desk.tick()  # within a tick of the reset: no row yet
        server.desk.count("pat")
        clock[0] += TICK
        server.desk.tick()  # the span still visible starts again on a fresh row
        self.assertEqual(server.desk.db.execute("SELECT kind, at, until FROM desk_log ORDER BY id").fetchall(),
                         [("pat", reset_at, None), ("visible", clock[0], clock[0])])

    def test_work_memory_asked_for_before_the_reset_is_not_stored_after_it(self):
        log = self.server.worklog = WorkLog(open_store(self.db), lambda: "aster")
        generation, now = log.generation, time.time()
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertIsNone(log.upsert_task({"project": None, "title": "写代码", "goal": "g", "goal_authority": "inferred",
                                           "status": "active", "status_authority": "inferred", "progress": "p",
                                           "next_step": None, "blockers": [], "first_at": now, "last_at": now,
                                           "requires": []}, generation=generation))
        self.assertIsNone(log.put_day("day", "2026-11-04", {"timezone": "UTC", "headline": "h", "body": {}, "inject": "i",
                                                            "partial": True, "sources": [], "requires": []},
                                      generation=generation))
        self.assertEqual((self.count("agentd.sqlite", "task_cards"), self.count("agentd.sqlite", "day_summaries")), (0, 0))

    def test_reset_empties_the_full_text_indexes(self):
        self.seed()
        for index in ("history_fts", "episodes_fts"):
            self.assertGreater(self.count("agentd.sqlite", index), 0, index)
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        for index in ("history_fts", "episodes_fts"):
            self.assertNotIn(index, body["rows"])
            self.assertEqual(self.count("agentd.sqlite", index), 0, index)
        self.assertEqual(self.server.history.search("你好", skip_recent=0), [])

    def test_reset_classifies_and_clears_owned_jobs_and_interactions(self):
        from character_agent.integration import CharacterAgentController
        from infra.store import DataLifecycle, USER_DATA, RETAINED
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        conversation = self.server.history.conversations.active
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'},
            conversation_id=conversation, source_turn_id='turn')
        controller.store.begin(job['run_id'], conversation, 'aster', 0)
        controller.interactions.wait_seconds = 0
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            controller.interactions.ask(job['run_id'], [{'id': 'q', 'question': 'private-question-text'}],
                valid=lambda: True, character_id='aster')
        if controller.observation_briefs:  # its first scheduled tick after the reset would start new briefs
            controller.observation_briefs.last_tick = controller.observation_briefs.clock()
        status, body = self.request('POST', '/reset', CONFIRM)
        self.assertEqual(status, 200, body)
        lifecycle = DataLifecycle([self.server.memory.db])
        tables = {r[0] for r in self.server.memory.db.execute("SELECT name FROM sqlite_master WHERE type='table'")
            if not r[0].startswith('sqlite_') and not any(r[0].startswith(fts + '_') for fts in FTS)}
        self.assertFalse(tables - USER_DATA - FTS - RETAINED)
        self.assertTrue(all(value == 0 for value in lifecycle.counts().values()))
        self.assertTrue(all(value == 0 for value in controller.data_counts().values()))

    def test_reset_clears_private_run_items(self):
        from character_agent.integration import CharacterAgentController
        from test_run_items import item
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        controller.store.begin('run', 'conversation', 'aster', 0)
        controller.store.item(item())
        self.assertEqual(len(controller.store.items('run')), 1)
        status, body = self.request('POST', '/reset', CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertEqual(controller.store.db.execute('SELECT COUNT(*) FROM character_run_items').fetchone()[0], 0)

    def test_global_clears_preserve_deletion_replay_until_runs_are_gone(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close)
        self.addCleanup(controller.workspace.close)
        conversations = self.server.history.conversations
        for scope in ('history', 'all'):
            with self.subTest(scope=scope):
                topic = conversations.get(conversations.active)
                run_id = 'pending-' + scope
                controller.store.begin(run_id, topic['id'], 'aster', 0)
                path = '/conversations/' + topic['id']
                body = {'expected_version': topic['revision']}
                controller.store.db.execute('PRAGMA query_only=ON')
                try:
                    with patch.object(self.server, 'handle_error'):
                        self.assertEqual(self.request('DELETE', path, body)[0], 500)
                        self.assertEqual(self.request('DELETE', '/memory?scope=' + scope)[0], 200)
                        self.assertEqual(self.request('POST', '/reset', CONFIRM)[0], 500)
                    self.assertIsNotNone(conversations.db.execute('SELECT 1 FROM conversation_settings WHERE key=?',
                        (conversation_deletion.PENDING + topic['id'],)).fetchone())
                    self.assertEqual(controller.store.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0], 1)
                finally:
                    controller.store.db.execute('PRAGMA query_only=OFF')
                self.assertEqual(self.request('POST', '/reset', CONFIRM)[0], 200)
                self.assertEqual(self.count('agentd.sqlite', 'conversation_settings'), 0)
                self.assertEqual(controller.store.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0], 0)

    def test_reset_finishes_a_pending_deletion(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close)
        self.addCleanup(controller.workspace.close)
        conversations = self.server.history.conversations
        topic = conversations.get(conversations.active)
        controller.store.begin('pending-run', topic['id'], 'aster', 0)
        conversations.begin_delete(topic['id'], {'expected_version': topic['revision']}, runs=controller.store)
        status, body = self.request('POST', '/reset', CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertEqual(self.count('agentd.sqlite', 'conversation_settings'), 0)
        self.assertEqual(controller.store.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0], 0)

    def motion(self, **client):
        """A performer of her motion library in state, its service a fake one: (the performer, its client)."""
        client = motion_base.FakeClient(motion_base.Clock(), **client)
        self.server.motion = Performer(MotionSettings(self.state, MemorySecrets()), self.server.registry.publish_event,
                                       lambda: motion_base.fixture_package(self.state / "pkg"), self.state / "motion-cache",
                                       offer=self.server.spatial.offer, client=client, retarget=motion_base.FakeRetarget,
                                       service_url=motion_base.SERVICE_URL)
        return self.server.motion, client

    def test_reset_deletes_the_mocap_clips_and_her_motion_library(self):
        self.server.mocap = MocapService(MocapSettings(self.state, MemorySecrets()), lambda: None,
                                         self.state / "mocap-cache")
        clip = "mc-0000000000000000"
        self.server.mocap.store.put(clip, b"{}", b"keys", b"face", generation=self.server.mocap.store.generation)
        performer, _ = self.motion()
        seed(performer.tried, "A person waves.")
        performer._recent.append("A person waves.")
        self.assertEqual(len(performer.library()), 1)
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        self.assertIsNone(self.server.mocap.store.get(clip))
        self.assertFalse((self.server.mocap.store.root / clip).exists())
        self.assertEqual((performer.library(), performer.recent_prompts()), ([], []))
        self.assertEqual([path for path in (self.state / TRIED_DIR).rglob("*") if path.is_file()], [])

    def test_a_reset_that_cannot_delete_a_mocap_clip_says_so_and_clears_the_rest(self):
        self.server.mocap = MocapService(MocapSettings(self.state, MemorySecrets()), lambda: None,
                                         self.state / "mocap-cache")
        store, rmtree = self.server.mocap.store, shutil.rmtree
        store.put("mc-0000000000000000", b"{}", b"keys", b"face", generation=store.generation)
        performer, _ = self.motion()
        seed(performer.tried, "A person waves.")

        def scanner(path, *args, **kwargs):  # another process holds the clips past every try
            if Path(path) != store.root:
                rmtree(path, *args, **kwargs)
        with patch("mocap.service.CLEAR_WAIT", 0), patch("mocap.service.shutil.rmtree", scanner):
            status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual((status, body["error"], body["rows"]["mocap_clips"]), (500, "reset_incomplete", 3), body)
        self.assertIsNone(store.get("mc-0000000000000000"))
        self.assertEqual(performer.library(), [])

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

    def test_history_clear_drops_her_unread_lines_and_keeps_the_announcements(self):
        server, path = self.server, self.state / "inbox.json"
        server.inbox.keep(path, "launch-1")
        server.inbox.announced(server.feed.publish("announce", {"level": "P2", "kind": "session_done",
                                                                "headline": "任务完成", "speak": False,
                                                                "state": "progress"})["data"])
        server.inbox.add_unread({"kind": "thought", "id": "t1", "text": "私密想法"})
        self.assertEqual(server.inbox.view()["unread"], {"count": 1, "text": "私密想法"})
        status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual(status, 200, body)
        view = self.request("GET", "/desktop/inbox")[1]
        self.assertEqual((view["unread"], [x["text"] for x in view["recent"]]), (None, ["任务完成"]))
        self.assertNotIn("私密", path.read_text(encoding="utf-8"))

    def test_history_clear_forgets_the_cleared_runs_and_keeps_a_queued_jobs(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        conversation = self.server.history.conversations.active
        self.turn("你好")
        controller.store.begin("t", conversation, "aster", 0)
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'},
                                           conversation_id=conversation, source_turn_id='t')
        controller.store.begin(job['run_id'], conversation, 'aster', 0)
        status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual(status, 200, body)
        self.assertEqual([r[0] for r in controller.store.db.execute("SELECT run_id FROM character_runs")],
                         [job['run_id']])

    def test_a_job_that_settles_while_history_clears_leaves_no_run_behind(self):
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        history = self.server.history
        conversation = history.conversations.active
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'}, conversation_id=conversation)
        controller.store.begin(job['run_id'], conversation, 'aster', 0)
        clear = history.clear
        def settled_meanwhile(**kw):  # its worker settles it after clear_history read which jobs still run
            with history.lock, history.db:
                history.db.execute("UPDATE personal_jobs SET state='completed' WHERE job_id=?", (job['job_id'],))
            return clear(**kw)
        with patch.object(history, "clear", settled_meanwhile):
            status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual(status, 200, body)
        self.assertEqual(controller.store.db.execute("SELECT run_id FROM character_runs").fetchall(), [])

    def ledger_runs(self):
        """A chat turn and its run t, a queued job's run and a run no chat line links: (history, runs, job's run id,
        ledger(), pending())."""
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        history, runs = self.server.history, controller.store
        conversation = history.conversations.active
        self.turn("你好")
        runs.begin("t", conversation, "aster", 0)
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'}, conversation_id=conversation)
        runs.begin(job['run_id'], conversation, 'aster', 0)
        runs.begin("unlinked", "e" * 32, "aster", 0)  # no chat line links it

        def ledger():
            return sorted(r[0] for r in runs.db.execute("SELECT run_id FROM character_runs"))

        def pending():
            with history.lock:
                return history.db.execute("SELECT COUNT(*) FROM conversation_settings WHERE key GLOB ?",
                                          (conversation_deletion.PENDING + '*',)).fetchone()[0]
        return history, runs, job['run_id'], ledger, pending

    def test_a_history_clear_cut_off_before_the_run_ledger_forgot_its_runs_is_finished_on_the_next_start(self):
        history, runs, job, ledger, pending = self.ledger_runs()
        with patch.object(runs, "forget_runs", side_effect=RuntimeError), patch.object(self.server, "handle_error"):
            self.request("DELETE", "/memory?scope=history")  # as a process that ends between the two stores' commits
        self.assertEqual((self.count("agentd.sqlite", "history_turns"), "t" in ledger(), pending()), (0, True, 1))
        conversation_deletion.recover(history.db, history.lock, None, runs=runs)  # as a start does
        self.assertEqual((ledger(), pending()), (sorted([job, "unlinked"]), 0))
        self.turn("再来")
        runs.begin("t", history.conversations.active, "aster", 0)
        self.assertEqual(self.request("DELETE", "/memory?scope=history")[0], 200)
        self.assertEqual((ledger(), pending()), (sorted([job, "unlinked"]), 0))

    def test_a_history_clear_whose_ledger_step_failed_is_finished_by_the_next_clear_in_the_same_process(self):
        history, runs, job, ledger, pending = self.ledger_runs()
        history.record(turn_id=None, source="text", character_id="aster", persona_revision=None, user_text="旧行",
                       reply="旧行", state="completed", started_at=time.time())  # a row with no run
        with patch.object(runs, "forget_runs", side_effect=sqlite3.OperationalError("database is locked")), \
                patch.object(self.server, "handle_error"):
            self.assertEqual(self.request("DELETE", "/memory?scope=history")[0], 500)
        self.assertEqual(self.request("DELETE", "/memory?scope=history")[0], 200)
        self.assertEqual((ledger(), pending()), (sorted([job, "unlinked"]), 0))

    def test_a_history_clear_that_fails_leaves_the_chat_and_every_run_after_the_next_start(self):
        history, runs, job, ledger, pending = self.ledger_runs()
        with patch.object(history.conversations, "clear", side_effect=sqlite3.OperationalError("database or disk is full")), \
                patch.object(self.server, "handle_error"):
            self.assertEqual(self.request("DELETE", "/memory?scope=history")[0], 500)
        self.assertEqual(pending(), 0)
        conversation_deletion.recover(history.db, history.lock, None, runs=runs)  # as a start does
        self.assertEqual((self.count("agentd.sqlite", "history_turns"), ledger()), (1, sorted([job, "t", "unlinked"])))

    def test_a_run_that_begins_once_history_cleared_outlives_a_clear_cut_off_before_the_ledger(self):
        history, runs, job, ledger, pending = self.ledger_runs()
        clear = history.clear

        def then_a_turn(**kw):  # her next line, recorded and begun once the chat's rows went
            deleted = clear(**kw)
            history.record(turn_id="t2", source="text", character_id="aster", persona_revision=None, user_text="新的",
                           reply="回新的", state="completed", started_at=time.time())
            runs.begin("t2", history.conversations.active, "aster", 0)
            return deleted
        with patch.object(history, "clear", then_a_turn), patch.object(runs, "forget_runs", side_effect=RuntimeError), \
                patch.object(self.server, "handle_error"):
            self.request("DELETE", "/memory?scope=history")
        conversation_deletion.recover(history.db, history.lock, None, runs=runs)  # as a start does
        self.assertEqual((ledger(), pending(), self.count("agentd.sqlite", "history_turns")),
                         (sorted([job, "t2", "unlinked"]), 0, 1))

    def test_history_clear_takes_the_cleared_runs_delivery_cards_off_the_stack_and_keeps_a_queued_jobs(self):
        from test_stack_view import Sources, produced
        from character_agent.integration import CharacterAgentController
        controller = self.server.character_agent = CharacterAgentController(self.server, self.state)
        self.addCleanup(controller.store.close); self.addCleanup(controller.workspace.close)
        conversation = self.server.history.conversations.active
        self.turn("你好")
        job = controller.jobs.store.submit('核查', {'user_request': 'private-job-text'}, conversation_id=conversation)
        sources = self.server.stack_view._sources = Sources()
        cleared, kept = produced("cleared"), produced("kept")
        cleared["delivery"]["run_id"] = "t"  # the turn's
        kept["delivery"].update(run_id=job['run_id'], summary="另一份")
        sources.rows["tasks"] = [cleared, kept]
        self.server.stack_view.refresh()
        status, body = self.request("DELETE", "/memory?scope=history")
        self.assertEqual(status, 200, body)
        sources.rows["tasks"] = [kept]
        self.server.stack_view.refresh()
        view = self.server.stack_view.view()
        self.assertNotIn("写好了", json.dumps([view, self.server.feed.since(0)], ensure_ascii=False))
        self.assertEqual([c["id"] for c in view["cards"]], ["d-kept"])

    def test_a_motion_generating_at_reset_stores_no_library_row(self):
        performer, client = self.motion(gate=threading.Event())
        ended = []

        def tried():
            try:
                ended.append(performer.try_motion("A person waves.", 3.0))
            except ServiceError as error:  # the try the reset cut short says so
                ended.append(error.reason)
        runs = {"variant": lambda: performer.generate_variant("A person waves.", 3.0, "ambient",
                                                              lambda *done: ended.append(done), lambda: True),
                "try": lambda: threading.Thread(target=tried, daemon=True).start()}
        for name, run in runs.items():
            with self.subTest(name):
                client.gate.clear(); client.calls.clear(); ended.clear()
                run()
                self.assertTrue(wait_for(lambda: client.calls))
                status, body = self.request("POST", "/reset", CONFIRM)
                self.assertEqual(status, 200, body)
                client.gate.set()
                self.assertTrue(wait_for(lambda: ended))
                self.assertEqual(performer.library(), [])
                if name == "try":
                    self.assertEqual((ended, len(performer.store._motions)), (["reset"], 0))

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
                         (200, {"facts_deleted": 0, "history_deleted": 0}))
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

    def test_reset_aborts_an_open_character_switch(self):
        status, body = self.request("POST", "/character/prepare", {"id": "birch"})
        self.assertEqual(status, 200, body)
        self.assertEqual(self.request("POST", "/reset", CONFIRM)[0], 200)
        state = self.request("GET", "/state")[1]
        self.assertEqual((state["switching"], state["character"], state["character_generation"]),
                         (None, "aster", 0))
        self.assertEqual(self.request("POST", "/character/commit", {"switch_id": body["switch_id"]}),
                         (404, {"error": "unknown_switch"}))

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

    def test_deleted_rows_leave_no_bytes_in_the_file_or_the_wal(self):
        marker = "reset-marker-" + "5f3e9c" * 8
        for _ in range(20):
            self.turn(marker)
        status, body = self.request("POST", "/reset", CONFIRM)
        self.assertEqual(status, 200, body)
        wal = Path(f"{self.db}-wal")
        self.assertEqual(wal.stat().st_size if wal.exists() else 0, 0)
        self.assertNotIn(marker.encode(), bytes(self.db.read_bytes()))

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

    def test_the_inbox_and_focus_files_set_aside_as_unreadable_are_removed_and_one_that_stays_fails_it(self):
        for name in ("inbox.json.unreadable", "inbox.json.unreadable-2", "focus.json.unreadable"):
            (self.state / name).write_text("私密想法", encoding="utf-8")
        others = ["focus.json.unreadable-notes", "inbox.json.unreadable-notes", "inbox.json.unreadable.bak"]
        for name in others:  # names neither file is set aside under
            (self.state / name).write_text("kept", encoding="utf-8")
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertEqual(sorted(p.name for p in self.state.glob("*.unreadable*")), others)
        (self.state / "focus.json.unreadable-2" / "copy").mkdir(parents=True)  # a name unlink cannot take
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line.get("error")), (1, "reset_incomplete"), line)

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

    def test_an_unclassified_table_deletes_nothing_and_exits_1(self):
        db = open_store(self.state / "agentd.sqlite")
        Commitments(db).add("喝水", time.time() + 600)
        db.execute("CREATE TABLE future_user_data (text TEXT)")
        db.commit()
        db.close()
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line), (1, {"error": "reset_schema_unclassified"}))
        self.assertEqual(self.count("agentd.sqlite", "commitments"), 1)

    def test_a_reader_that_keeps_the_wal_makes_it_incomplete_and_the_next_run_clears_it(self):
        marker = "reset-marker-" + "c4e82f" * 8
        db = open_store(self.state / "agentd.sqlite")
        Commitments(db).add(marker, time.time() + 600)
        wal = self.state / "agentd.sqlite-wal"
        reader = sqlite3.connect(self.state / "agentd.sqlite")
        self.addCleanup(reader.close)
        reader.execute("BEGIN")
        reader.execute("SELECT COUNT(*) FROM commitments").fetchone()
        db.close()  # not the last connection, so the -wal stays
        code, line = reset_local_data(self.state)
        self.assertEqual((code, line.get("error")), (1, "reset_incomplete"), line)
        self.assertIn(marker.encode(), wal.read_bytes())
        reader.rollback()
        code, line = reset_local_data(self.state)
        self.assertEqual(code, 0, line)
        self.assertNotIn(marker.encode(), wal.read_bytes() if wal.exists() else b"")
        self.assertNotIn(marker.encode(), (self.state / "agentd.sqlite").read_bytes())


if __name__ == "__main__":
    unittest.main()
