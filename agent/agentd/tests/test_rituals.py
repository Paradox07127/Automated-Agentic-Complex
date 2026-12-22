import datetime
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from character.gate import Gate  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from test_server import HOOK, UI, FakeMouth, FakeRelay, KernelLines  # noqa: E402
from test_return import greeting_pack  # noqa: E402
from test_spatial import situation  # noqa: E402
from personal.memory import Memory  # noqa: E402
from brain.persona import PROMPT_USER  # noqa: E402
from personal.rituals import TEMPLATES, Rituals  # noqa: E402
from infra.store import open_store  # noqa: E402

DAY = datetime.date(2026, 10, 22)
REPORT = {"sessions": 2, "agents_done": 3, "agents_failed": 1, "gates_green": 1, "gates_red": 0, "guard_blocks": 0,
          "own_sessions": 0, "waiting": [{"name": "repo-x", "state": "awaiting_approval"},
                                         {"name": "repo-y", "state": "awaiting_approval", "word": "waiting for confirmation in Claude Code"}]}


def at(hour, minute=0, day=DAY):
    """Local clock time of day at hour:minute."""
    return time.mktime(datetime.datetime.combine(day, datetime.time(hour, minute)).timetuple())


class RitualsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "agentd.sqlite"
        self.now = at(8)
        self.summary = REPORT
        self.r = self.rituals()

    def rituals(self, **kwargs):
        db = open_store(self.path)
        self.addCleanup(db.close)
        return Rituals(db, clock=lambda: self.now, summary=lambda day: self.summary,
                       **{"memory": Memory(db), "character": lambda: "aster", "on_change": lambda: None,
                          "greeted": lambda day: False, **kwargs})

    def say(self, kind, state="completed", line_id=None):
        """pick() names kind; its line then settles in state."""
        picked = self.r.pick()
        self.assertIsNotNone(picked)
        self.assertEqual(picked[0], kind)
        line_id = line_id or f"l-{self.now}"
        self.r.begin(kind, line_id)
        self.r.settled(line_id, state)
        return picked[1]

    def test_first_tap_of_the_day_says_good_morning_then_nothing(self):
        data = self.say("morning")
        self.assertIn("{weekday}", TEMPLATES["morning"][0])
        TEMPLATES["morning"][0].format(**data, user_title=PROMPT_USER)
        self.now += 10
        self.assertIsNone(self.r.pick())
        self.assertEqual(self.r.pending(), [])

    def test_a_line_not_heard_is_offered_on_the_next_tap_and_one_the_user_cut_off_is_not(self):
        self.say("morning", "cancelled")
        self.assertEqual(self.r.pending(), ["morning"])
        self.say("morning", "failed", line_id="l-2")  # the very next tap, no wait
        self.say("morning", line_id="l-3")
        self.assertEqual(self.r.pending(), [])
        self.now = at(18)
        self.say("report", "interrupted", line_id="l-4")  # heard in part and cut off: dismissed for today
        self.assertEqual((self.r.pick(), self.r.pending()), (None, []))
        self.assertEqual([entry["kind"] for entry in self.r.today()], ["morning"])

    def test_quiet_birthday_is_not_a_ritual(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        memory = Memory(db)
        memory.set_mark(memory.add("管理员的生日是 10 月 22 日", "confirmed_by_user", kind="birthday"), "quiet", True)
        self.r = self.rituals(memory=memory)
        self.assertEqual(self.r.pending(), ["morning"])

    def test_a_birthday_another_character_keeps_to_itself_is_not_this_ones_ritual(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        memory = Memory(db)
        fact_id = memory.add("管理员的生日是 10 月 22 日", "confirmed_by_user", kind="birthday")
        for owner, pending in (("aster", ["birthday", "morning"]), ("other", ["morning"])):
            with self.subTest(owner=owner):
                db.execute("UPDATE facts SET owner = ? WHERE fact_id = ?", (owner, fact_id))
                db.commit()
                self.assertEqual(self.rituals(memory=memory, character=lambda: "aster").pending(), pending)


class HiddenRitualCheckTest(unittest.TestCase):
    def test_hidden_no_report_is_built_and_shown_the_cue_goes_out_again(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with patch("socketserver.TCPServer.server_bind"), patch("socketserver.TCPServer.server_activate"), \
                patch.object(AgentdServer, "_tick_loop"):
            server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        self.addCleanup(server.server_close)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        built = []
        server.rituals = Rituals(db, clock=lambda: at(21), summary=lambda day: built.append(day) or REPORT,
                                 memory=Memory(db), character=lambda: server.character, on_change=lambda: None,
                                 greeted=lambda day: False)

        def cues():
            return [item["data"]["kinds"] for item in server.feed.since(0) if item["event"] == "pending"]

        server.ritual_check()
        self.assertEqual((cues(), len(built)), ([["report"]], 1))
        server.set_avatar(False, "user")
        server.ritual_check()
        self.assertEqual((cues(), len(built)), ([["report"]], 1))
        server.set_avatar(True, "user")
        server.ritual_check()
        self.assertEqual((cues(), len(built)), ([["report"], ["report"]], 2))
        # Hidden and shown again between two checks: the shell may have dropped the cue, so it goes out again.
        server.set_avatar(False, "user")
        server.set_avatar(True, "user")
        server.ritual_check()
        self.assertEqual((cues(), len(built)), ([["report"], ["report"], ["report"]], 3))


class ReturnWelcomeTapTest(unittest.TestCase):
    """The first tap of a day on which her return performance welcomed the user: no morning greeting."""

    def setUp(self):
        support.enable_plugins(self)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.server = server = AgentdServer(("127.0.0.1", 0), HOOK, UI)
        thread = support.serve_in_thread(server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        server.character = "aster"
        server.mouth = FakeMouth(["早上好。"])
        server.speech = FakeRelay()
        server.gate = Gate(enabled=True)
        server.character_agent = KernelLines(server)
        server.history = SimpleNamespace(record=lambda **row: None, conversations=SimpleNamespace(active=None))
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        self.now = time.mktime(datetime.datetime.now().replace(hour=8, minute=0, second=0, microsecond=0).timetuple())
        server.rituals = Rituals(db, clock=lambda: self.now, summary=lambda day: None, memory=Memory(db),
                                 character=lambda: server.character, on_change=server.ritual_check, greeted=server.returning.welcomed_on)
        server.spatial.observe = lambda: situation()
        server.spatial.use_motion(MotionChooser(greeting_pack(tmp.name)))
        server.spatial.motion_step()

    def tap(self):
        kind = support.request(self, "POST", "/interaction/tap", {"at": "2026-10-22T08:00:00+08:00"})[1]["kind"]
        deadline = time.monotonic() + support.HANG
        while self.server._live_lines and time.monotonic() < deadline:  # the line settles before the store closes
            time.sleep(0.01)
        return kind

    def test_a_refused_ritual_stays_pending_and_the_day_her_welcome_played_has_no_morning_greeting(self):
        start_line = self.server.start_line
        self.server.start_line = lambda *args, **kwargs: False
        self.assertEqual(support.request(self, "POST", "/interaction/tap", {"at": "2026-10-22T08:00:00+08:00"}),
                         (409, {"error": "busy", "while": "dancing"}))
        self.assertIn("morning", self.server.rituals.pending())
        self.server.start_line = start_line
        self.assertEqual(self.tap(), "morning")
        self.now += 86400
        with patch.object(self.server.spatial, "perform_return", lambda record, played: played("welcome")):
            self.server.returning.returned({"ts": self.now, "data": {"away_s": 900}}, lambda: None)
        self.assertNotIn("morning", self.server.rituals.pending())
        self.assertEqual(self.tap(), "tap")


if __name__ == "__main__":
    unittest.main()
