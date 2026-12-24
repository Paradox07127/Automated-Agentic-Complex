import datetime
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from support import budget_store, give_stores, NO_LOG

from brain.egress import EgressPolicy
from character.proactive_log import ProactiveLog
from infra.store import open_store
from models.usage import PURPOSES, UsageMeter
from personal.memory import Memory
from daemon.agentd_server import AgentdServer
from character.gate import Gate
from character.thoughts import Thoughts
from test_server import FakeMouth, FakeRelay, KernelLines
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

    def test_a_revocation_takes_the_shown_thoughts_words_a_restart_would_read_back(self):
        log = self.server.proactive_log
        log.shown("t1", "thought", "signal.turn_done", "claude:A", "SESSION SUMMARY", "OFFER", "REPLY", 1.0)
        log.shown("l1", "line", "comment", None, "一句话", None, None, 2.0)
        started = lambda: Thoughts(Gate(enabled=True), lambda event, data: None, FakeSemantic(),  # noqa: E731
                                   egress=EgressPolicy(), log=log, spawn=lambda f: f())
        self.server.thoughts = started()
        self.assertEqual(list(self.server.thoughts._recent), ["SESSION SUMMARY"])
        self.server.sync_privacy(revoked=("agent_sessions",))
        self.assertEqual(list(started()._recent), [])
        db = log.db
        self.assertEqual(db.execute("SELECT trigger, text, offer, reply FROM proactive_log WHERE id = 't1'").fetchone(),
                         ("signal.turn_done", "", None, None))
        self.assertEqual(log.recent("line", 5), [(2.0, "一句话")])

    def test_a_revocation_with_light_ai_off_takes_the_thoughts_words_from_the_store(self):
        log = self.server.proactive_log
        log.shown("t1", "thought", "signal.turn_done", "claude:A", "SESSION SUMMARY", "OFFER", "REPLY", 1.0)
        log.shown("l1", "line", "comment", None, "一句话", "LINE OFFER", "LINE REPLY", 2.0)
        self.server.memory = Memory(log.db)
        self.server.sync_privacy(revoked=("agent_sessions",))
        rows = log.db.execute("SELECT id, trigger, text, offer, reply FROM proactive_log ORDER BY id").fetchall()
        self.assertEqual(rows, [("l1", "comment", "一句话", "LINE OFFER", "LINE REPLY"), ("t1", "signal.turn_done", "", None, None)])


    def test_the_state_page_counts_a_shown_thought(self):
        self.server.server_port = 0
        before = self.server.diag_state()["gate"]["today"]
        self.server._proactive_publish("thought", {"id": "t1", "reason": "signal.turn_done", "text": "SUMMARY",
                                                   "session_id": None, "offer": None, "reply": None,
                                                   "at": datetime.datetime.fromtimestamp(self.server.clock()).isoformat()})
        self.assertEqual(self.server.diag_state()["gate"]["today"], before + 1)

    def test_the_state_page_says_which_of_her_own_lines_ran_out_for_the_day(self):
        self.server.server_port = 0
        why = lambda: [w for w in self.server.diag_state()["gate"]["why"] if w.endswith(("_spent", "_cap"))]  # noqa: E731
        limits = {"daily_budget_usd": None, "daily_token_cap": None}
        self.server.usage = UsageMeter(budget_store(self), limits=lambda: limits)
        for purpose, spent in (("proactive_decide", ["comments_spent"]), ("thought", ["thoughts_spent", "comments_spent"])):
            for _ in range(PURPOSES[purpose].day):
                self.server.usage.record("m", purpose, None)
            self.assertEqual(why(), spent)
        limits["daily_token_cap"] = 0
        self.assertEqual(why(), ["usage_cap"], "the user's own limit holds both and is named once")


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
        self.thoughts.notice("error")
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
