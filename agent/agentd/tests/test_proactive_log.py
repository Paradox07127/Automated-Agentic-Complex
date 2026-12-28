import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from support import NO_LOG, FakeMouth, FakeRelay, KernelLines, budget_store, give_stores

from brain.egress import EgressPolicy
from character.proactive_log import ProactiveLog
from infra.store import open_store
from models.usage import PURPOSES, UsageMeter
from personal.memory import Memory
from daemon.agentd_server import AgentdServer
from character.gate import Gate
from character.thoughts import Thoughts, Trigger
from test_thoughts import FakeSemantic


class ProactiveLoggingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook", "ui")
            give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server.mouth = FakeMouth(["好久", "没动了。"])
        self.server.character_agent = KernelLines(self.server)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        self.server.proactive_log = ProactiveLog(db)

    def test_a_revocation_takes_the_words_of_her_thoughts_and_leaves_her_lines(self):
        log = self.server.proactive_log
        log.shown("t1", "thought", "turn_done", "claude:A", "SESSION SUMMARY", "OFFER", "REPLY", 1.0)
        log.shown("l1", "line", "morning", None, "一句话", None, None, 2.0)
        self.server.thoughts = Thoughts(Gate(enabled=True), lambda event, data: None, FakeSemantic(), egress=EgressPolicy(), log=log)
        self.server.consent.revoke(("agent_sessions",)); self.server.sync_privacy()
        self.assertEqual(log.recent(5), [("一句话", None)])
        self.assertEqual(log.db.execute("SELECT trigger, text, offer, reply FROM proactive_log WHERE id = 't1'").fetchone(),
                         ("turn_done", "", None, None))

    def test_the_rows_of_an_earlier_version_take_the_names_of_today(self):
        log = self.server.proactive_log
        for id, trigger in (("a", "signal.turn_done"), ("b", "blocked"), ("c", "back")):
            log.shown(id, "thought", trigger, None, id, None, None, 1.0)
        self.assertEqual(ProactiveLog(log.db).stats(1, now=2.0).keys(), {"turn_done", "stuck", "back"})

    def test_what_the_user_says_answers_the_line_she_said_just_before(self):
        log = self.server.proactive_log
        log.shown("t1", "thought", "comment", None, "一", None, None, 1000.0)
        log.shown("t2", "thought", "comment", None, "二", "看看？", "好", 1001.0)
        log.said("好", now=1030.0)
        log.shown("t3", "thought", "comment", None, "三", None, None, 1040.0)
        log.said("在吗", now=2000.0)
        self.assertEqual(log.recent(5), [("三", None), ("二", "accepted"), ("一", "ignored")])

    def test_an_offer_the_user_takes_after_a_newer_line_came_counts_as_taken(self):
        log = self.server.proactive_log
        for at, ident in enumerate(("t1", "t2", "t3")):
            log.shown(ident, "thought", "comment", None, ident, "看看？", "好", 1000.0 + at)
        log.feedback("t2", "dismissed", 1003.0)
        for ident in ("t1", "t2"):
            log.said("好", {"kind": "thought", "id": ident}, now=1004.0)
        self.assertEqual(log.recent(5), [("t3", None), ("t2", "dismissed"), ("t1", "accepted")])

    def test_a_revocation_with_light_ai_off_takes_the_thoughts_words_from_the_store(self):
        log = self.server.proactive_log
        log.shown("t1", "thought", "turn_done", "claude:A", "SESSION SUMMARY", "OFFER", "REPLY", 1.0)
        log.shown("l1", "line", "comment", None, "一句话", "LINE OFFER", "LINE REPLY", 2.0)
        self.server.memory = Memory(log.db)
        self.server.consent.revoke(("agent_sessions",)); self.server.sync_privacy()
        rows = log.db.execute("SELECT id, trigger, text, offer, reply FROM proactive_log ORDER BY id").fetchall()
        self.assertEqual(rows, [("l1", "comment", "一句话", "LINE OFFER", "LINE REPLY"), ("t1", "turn_done", "", None, None)])


    def test_the_state_page_counts_a_shown_thought(self):
        self.server.server_port = 0
        before = self.server.diag_state()["gate"]["today"]
        self.server._proactive_publish("thought", {"id": "t1", "reason": "turn_done", "text": "SUMMARY",
                                                   "session_id": None, "offer": None, "reply": None,
                                                   "at": datetime.datetime.fromtimestamp(self.server.clock()).isoformat()})
        self.assertEqual(self.server.diag_state()["gate"]["today"], before + 1)

    def test_the_state_page_says_which_of_her_own_lines_ran_out_for_the_day(self):
        self.server.server_port = 0
        why = lambda: [w for w in self.server.diag_state()["gate"]["why"] if w.endswith(("_spent", "_cap"))]  # noqa: E731
        limits = {"daily_budget_usd": None, "daily_token_cap": None}
        self.server.usage = UsageMeter(budget_store(self), limits=lambda: limits)
        for _ in range(PURPOSES["thought"].day):
            self.server.usage.record("m", "thought", None)
        self.assertEqual(why(), ["thoughts_spent"])
        limits["daily_token_cap"] = 0
        self.assertEqual(why(), ["usage_cap"])


class ThoughtVoiceTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48811), "hook", "ui")
            give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server.speech = FakeRelay()
        self.thoughts = Thoughts(Gate(enabled=True), self.server._proactive_publish, FakeSemantic(),
                                 egress=EgressPolicy(), log=NO_LOG, spawn=lambda f: f())

    def think(self):
        self.thoughts.tell(Trigger("error", "s"))
        [line] = self.lines()
        self.assertEqual((line["final"], line["reason"]), (True, {"code": "thought"}))
        return line

    def lines(self):
        return [item["data"] for item in self.server.feed.since(0) if item["event"] == "line"]

    def test_a_forget_takes_the_thought_back_and_out_of_the_replay(self):
        line = self.think()
        self.assertTrue(line["speak"] and line["utterance_id"], line)
        self.thoughts.forget()
        self.assertEqual(self.lines(), [])
        [gone] = [item["data"] for item in self.server.feed.since(0) if item["event"] == "conversation"]
        self.assertEqual((gone["action"], gone["conversation_id"]), ("deleted", line["conversation_id"]))

    def feels(self, emotion):
        """(what her voice was given, the clause intents, the faces over her head) of a thought with this emotion."""
        events, faces = [], []
        publish = self.server.registry.publish_event
        self.server.registry.publish_event = lambda kind, data: (events.append((kind, data)), publish(kind, data))
        self.server._proactive_publish("thought", {"id": "t1", "reason": "started", "text": "测试过了。", "session_id": None, "offer": None,
                                                   "reply": None, "emotion": emotion, "at": datetime.datetime.now().astimezone().isoformat()})
        faces = [item["data"]["face"] for item in self.server.feed.since(0) if item["event"] == "mood"]
        return self.server.speech.emotions, [(data["intent"], data["emotion"], data["clause_id"] is not None)
                                             for kind, data in events if kind == "clause_intent"], faces

    def test_the_feeling_of_a_thought_reaches_her_voice_and_her_face_and_without_a_voice_her_face_alone(self):
        self.assertEqual(self.feels("happy"), (["happy"], [("none", "happy", True)], ["ponder"]))
        self.setUp()
        self.server.muted = True
        self.assertEqual(self.feels("happy"), ([], [("none", "happy", False)], ["ponder", "happy"]))
        for muted, voiced in ((False, [None]), (True, [])):
            with self.subTest(muted=muted):
                self.setUp()
                self.server.muted = muted
                self.assertEqual(self.feels(None), (voiced, [], ["ponder"]))

    def test_a_thought_stays_text_while_she_cannot_speak(self):
        def muted():
            self.server.muted = True

        def hidden():
            self.server.avatar["visible"] = False

        held = {"muted": muted, "hidden": hidden, "live": lambda: setattr(self.server.live, "active", lambda: True)}
        for name, hold in held.items():
            with self.subTest(name):
                self.setUp()
                hold()
                self.think()
                self.assertEqual(self.server.speech.calls, [])
