import datetime
from pathlib import Path
import sys
import tempfile
import threading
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
from test_return import greeting_pack, run_sent  # noqa: E402
from test_spatial import situation  # noqa: E402
from personal.memory import Memory  # noqa: E402
from brain.persona import PROMPT_USER  # noqa: E402
from personal.rituals import TEMPLATES, Rituals  # noqa: E402
from infra.store import open_store  # noqa: E402

DAY = datetime.date(2026, 10, 22)
REPORT = {"sessions": 2, "agents_done": 3, "agents_failed": 1, "gates_green": 1, "gates_red": 0, "guard_blocks": 0,
          "own_sessions": 0, "waiting": [{"name": "repo-x", "state": "awaiting_approval"},
                                         {"name": "repo-y", "state": "awaiting_approval", "word": "waiting for confirmation in Claude Code"}]}
EMPTY = {"sessions": 0, "agents_done": 0, "agents_failed": 0, "gates_green": 0, "gates_red": 0, "guard_blocks": 0,
         "own_sessions": 0, "waiting": []}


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
        return Rituals(db, clock=lambda: self.now, summary=lambda day: self.summary, **kwargs)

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

    def test_before_five_there_is_no_morning(self):
        self.now = at(4, 59)
        self.assertIsNone(self.r.pick())
        self.now = at(5)
        self.assertEqual(self.r.pick()[0], "morning")

    def test_report_after_the_report_time(self):
        self.say("morning")
        self.now = at(17, 29)
        self.assertIsNone(self.r.pick())
        self.now = at(17, 30)
        data = self.say("report")
        text = TEMPLATES["report"][0].format(**data, user_title=PROMPT_USER)
        self.assertIn("repo-x", text)
        self.assertIn("repo-x waiting for approval", text)
        self.assertIn("repo-y waiting for confirmation in Claude Code", text, "an observed session waits in its own app")
        for harness in ("gate", "guard"):  # the harness handles its gates and guards itself
            self.assertNotIn(harness, text)
        self.now += 10
        self.assertIsNone(self.r.pick())

    def test_first_tap_after_the_report_time_skips_the_morning(self):
        self.now = at(18)
        self.assertEqual(self.r.pending(), ["report"])
        self.say("report")
        self.assertIsNone(self.r.pick())

    def test_report_needs_a_session_event_today(self):
        self.summary = EMPTY
        self.now = at(18)
        self.assertIsNone(self.r.pick())
        self.assertEqual(self.r.pending(), [])

    def test_a_day_with_episodes_and_no_session_has_a_report(self):
        days = []
        self.r = self.rituals(arc=lambda day: days.append(day) or "10:00–10:40 调试服务器；10:40–11:00 看文档")
        self.now = at(18)
        for summary in (EMPTY, None):
            with self.subTest(summary=summary):
                self.summary = summary
                kind, data = self.r.pick()
                self.assertEqual(kind, "report")
                self.assertEqual((data["sessions"], data["own_sessions"], data["waiting"]), (0, 0, "none"))
                text = TEMPLATES["report"][0].format(**data, user_title=PROMPT_USER)
                self.assertEqual(data["arc"], "10:00–10:40 调试服务器；10:40–11:00 看文档")
                self.assertNotIn("调试服务器", text)  # observed: the line's live material carries it
        self.assertEqual(days[0], DAY.isoformat())

    def test_no_episodes_and_no_session_event_has_no_report(self):
        self.r = self.rituals(arc=lambda day: None)
        self.summary = EMPTY
        self.now = at(18)
        self.assertEqual(self.r.pending(), [])

    def test_a_report_without_episodes_says_there_is_no_record(self):
        self.r = self.rituals(arc=lambda day: None)
        self.now = at(18)
        kind, data = self.r.pick()
        self.assertEqual((kind, data["arc"], data["sessions"]), ("report", "no record", 2))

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

    def test_a_restart_reads_the_log_back(self):
        self.say("morning", line_id="l-m")
        self.r = self.rituals()
        self.assertIsNone(self.r.pick())
        self.assertEqual(self.r.pending(), [])
        self.assertEqual([entry["kind"] for entry in self.r.today()], ["morning"])
        # The next day starts over.
        self.now = at(8, day=DAY + datetime.timedelta(days=1))
        self.assertEqual(self.r.pick()[0], "morning")
        self.assertEqual(self.r.today(), [])

    def test_a_line_cut_off_is_not_offered_after_a_restart(self):
        self.say("morning", "interrupted")
        self.r = self.rituals()
        self.assertIsNone(self.r.pick())

    def test_clear_forgets_what_was_said(self):
        self.say("morning")
        self.r.clear()
        self.assertEqual(self.r.today(), [])
        self.assertEqual(self.r.pick()[0], "morning")

    def test_birthday_from_a_confirmed_fact(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        memory = Memory(db)
        memory.add("管理员的生日是 10 月 22 日", "confirmed_by_user", kind="birthday")
        self.r = self.rituals(memory=memory)
        self.assertEqual(self.r.pending(), ["birthday", "morning"])
        self.say("birthday")
        self.now = at(8, day=DAY + datetime.timedelta(days=1))
        self.assertEqual(self.r.pending(), ["morning"])
        for text in ("生日：1990-10-23", "10/23 是我生日", "Birthday: October 23", "Oct. 23rd, 1995", "23rd of Oct",
                     "October 32 or October 23", "February 30, corrected to October 23"):
            with self.subTest(text=text):
                memory.clear("all")
                memory.add(text, "confirmed_by_user", kind="birthday")
                self.assertEqual(self.r.pending(), ["birthday", "morning"])
        for invalid in ("13/45", "0/10", "2026-10-00", "Feb 35", "2/32"):
            with self.subTest(invalid=invalid):
                memory.clear("all")
                memory.add(invalid, "confirmed_by_user", kind="birthday")
                self.assertEqual(self.r.pending(), ["morning"])


    def test_quiet_birthday_is_not_a_ritual(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        memory = Memory(db)
        memory.set_mark(memory.add("管理员的生日是 10 月 22 日", "confirmed_by_user", kind="birthday"), "quiet", True)
        self.r = self.rituals(memory=memory)
        self.assertEqual(self.r.pending(), ["morning"])

    def test_the_morning_names_a_festival_only_on_its_day(self):
        def morning(language):
            kind, data = self.r.pick(language=language)
            self.assertEqual(kind, "morning")
            return TEMPLATES["morning"][0].format(**data, user_title=PROMPT_USER)

        self.now = at(8, day=datetime.date(2026, 9, 25))
        self.assertIn("中秋节", morning("zh-Hans"))
        self.assertIn("Mid-Autumn Festival", morning("en"))
        self.assertIn("中秋節", morning("ja"))
        self.now = at(8, day=datetime.date(2027, 2, 6))
        self.assertIn("春节", morning("zh-Hans"))
        self.now = at(8)
        self.assertEqual(self.r.pick(language="en")[1]["festival"], "")
        self.assertNotIn("Today is", morning("en"))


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
        server.rituals = Rituals(db, clock=lambda: at(21), summary=lambda day: built.append(day) or REPORT)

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
        server.rituals = Rituals(db, clock=lambda: self.now, summary=lambda day: None, on_change=server.ritual_check,
                                 greeted=server.returning.welcomed_on)
        server.spatial.observe = lambda: situation()
        server.spatial.use_motion(MotionChooser(greeting_pack(tmp.name)))
        server.spatial.motion_step()

    def back(self, stage):
        self.server.spatial.stage = lambda: stage
        since = self.server.registry.intent_seq
        self.server.user_event({"revision": 1, "ts": self.now - 60, "name": "user.return",
                                "data": {"absence_id": "a-1", "away_s": 900}})
        run_sent(self.server, since)

    def tap(self):
        kind = support.request(self, "POST", "/interaction/tap", {"at": "2026-10-22T08:00:00+08:00"})[1]["kind"]
        deadline = time.monotonic() + support.HANG
        while self.server._live_lines and time.monotonic() < deadline:  # the line settles before the store closes
            time.sleep(0.01)
        return kind

    def test_a_tap_during_a_dance_says_nothing_and_leaves_the_morning_for_later(self):
        play = {"behavior_id": None, "origin": "user", "phase": "started", "resting": False, "busy": True,
                "clip": "imported_vmd_demo"}
        self.server.spatial.user_play(True)
        self.server.spatial.motion_state(play)
        self.assertIsNone(self.tap())
        self.assertIn("morning", self.server.rituals.pending())
        self.server.spatial.motion_state({**play, "phase": "ended", "resting": True, "busy": False})
        self.assertEqual(self.tap(), "morning")

    def test_a_ritual_whose_line_is_refused_answers_busy_and_stays_pending(self):
        start_line = self.server.start_line
        self.server.start_line = lambda *args, **kwargs: False
        self.assertEqual(support.request(self, "POST", "/interaction/tap", {"at": "2026-10-22T08:00:00+08:00"}),
                         (409, {"error": "busy", "while": "dancing"}))
        self.assertIn("morning", self.server.rituals.pending())
        self.server.start_line = start_line
        self.assertEqual(self.tap(), "morning")

    def test_a_welcome_that_played_today_leaves_no_morning_greeting(self):
        self.back("engaged")
        self.assertEqual(self.server.spatial.diag()["return"]["played"], ["welcome"])
        self.assertNotIn("morning", self.server.rituals.pending())  # /feed and presence say no morning tap either
        self.assertEqual(self.tap(), "tap")

    def test_a_return_without_a_welcome_keeps_the_morning(self):
        self.back("offstage")
        self.assertEqual(self.tap(), "morning")


if __name__ == "__main__":
    unittest.main()
