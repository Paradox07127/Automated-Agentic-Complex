from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from character.proactive_log import ProactiveLog  # noqa: E402
from infra.store import open_store  # noqa: E402
from personal.memory import Memory  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.thoughts import Thoughts  # noqa: E402
from test_server import FakeMouth, FakeRelay, KernelLines  # noqa: E402
from test_thoughts import FakeSemantic  # noqa: E402
from support import NO_LOG  # noqa: E402


class ProactiveLoggingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48810), "hook", "ui")
        self.addCleanup(self.server.server_close)
        self.server.mouth = FakeMouth(["好久", "没动了。"])
        self.server.character_agent = KernelLines(self.server)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        self.server.proactive_log = ProactiveLog(db)

    def test_feedback_takes_a_thought_id_and_the_first_vote_wins(self):
        from unittest.mock import Mock
        self.server.proactive = Mock()
        db = self.server.proactive_log.db
        self.server.proactive_log.shown("t1", "thought", "finished", None, "想法", None, None, 1.0)
        self.assertTrue(self.server.feedback("t1", "less"))
        self.assertTrue(self.server.feedback("t1", "dismissed"))
        self.server.proactive.feedback.assert_called_once_with("t1", "less", "thought")
        self.assertEqual(db.execute("SELECT outcome FROM proactive_log WHERE id = 't1'").fetchone(), ("less",))
        self.server.proactive_log.shown("t2", "thought", "finished", None, "又一个", None, None, 2.0)
        self.assertEqual(db.execute("SELECT outcome FROM proactive_log WHERE id = 't1'").fetchone(), ("less",))
        self.server.proactive_log.shown("t3", "thought", "finished", None, "再一个", None, None, 3.0)
        self.assertTrue(self.server.feedback("t2", "useful"), "an ignored thought still takes an explicit vote")
        self.assertEqual(db.execute("SELECT outcome FROM proactive_log WHERE id = 't2'").fetchone(), ("useful",))
        self.assertFalse(self.server.feedback("unknown", "useful"))
        self.assertFalse(self.server.feedback("t3", "ignored"))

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
        self.server.memory, self.server.proactive_log = Memory(log.db), None
        self.server.sync_privacy(revoked=("agent_sessions",))
        rows = log.db.execute("SELECT id, trigger, text, offer, reply FROM proactive_log ORDER BY id").fetchall()
        self.assertEqual(rows, [("l1", "comment", "一句话", "LINE OFFER", "LINE REPLY"), ("t1", "signal.turn_done", "", None, None)])


class ThoughtVoiceTest(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 48811), "hook", "ui")
        self.addCleanup(self.server.server_close)
        self.server.speech = FakeRelay()
        self.thoughts = Thoughts(Gate(enabled=True), self.server._proactive_publish, FakeSemantic(),
                                 egress=EgressPolicy(), log=NO_LOG, spawn=lambda f: f())

    def think(self):
        self.thoughts.notice("error")
        thought = self.thoughts.latest()
        shown = [item["data"] for item in self.server.feed.since(0) if item["event"] == "thought"]
        self.assertEqual([t["id"] for t in shown], [thought["id"]])
        return thought

    def test_a_thought_stays_text_while_she_cannot_speak(self):
        def muted():
            self.server.muted = True

        def hidden():
            self.server.avatar["visible"] = False

        def busy():
            self.server.speech.playing = True

        def line_waiting():
            self.server._live_lines.add(threading.Event())

        held = {"muted": muted, "hidden": hidden, "busy": busy, "line_waiting": line_waiting,
                "dancing": lambda: setattr(self.server.spatial, "dancing", lambda: True),
                "live": lambda: setattr(self.server.live, "active", lambda: True)}
        for name, hold in held.items():
            with self.subTest(name):
                self.setUp()
                hold()
                self.think()
                self.assertEqual(self.server.speech.calls, [])


if __name__ == "__main__":
    unittest.main()
