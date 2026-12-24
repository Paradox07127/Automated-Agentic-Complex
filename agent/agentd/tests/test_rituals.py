"""Her first greeting of the day: what it is about, and when the user hears it."""
import datetime
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
import test_server

from character.proactive import Proactive, WORK_FRESH
from infra.store import open_store
from personal.memory import Memory
from personal.rituals import Rituals

BIRTHDAY = "管理员的生日是 10 月 22 日"


def at(hour, minute=0):
    return datetime.datetime(2026, 10, 22, hour, minute).timestamp()


class RitualsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.now, self.memory = at(8), Memory(self.db)

    def due(self, character="aster"):
        return Rituals(self.db, clock=lambda: self.now, memory=self.memory, character=lambda: character).due()

    def test_a_birthday_is_wished_from_five_and_good_morning_ends_at_half_past_five(self):
        self.memory.add(BIRTHDAY, "confirmed_by_user", kind="birthday")
        for hour, minute, due in ((4, 59, []), (5, 0, ["birthday", "morning"]), (17, 29, ["birthday", "morning"]),
                                  (17, 30, ["birthday"])):
            with self.subTest(hour=hour, minute=minute):
                self.now = at(hour, minute)
                self.assertEqual(self.due(), due)

    def test_quiet_birthday_is_not_wished(self):
        self.memory.set_quiet(self.memory.add(BIRTHDAY, "confirmed_by_user", kind="birthday"), True)
        self.assertEqual(self.due(), ["morning"])

    def test_a_birthday_another_character_keeps_to_itself_is_not_wished_by_this_one(self):
        fact_id = self.memory.add(BIRTHDAY, "confirmed_by_user", kind="birthday")
        for owner, due in (("aster", ["birthday", "morning"]), ("other", ["morning"])):
            with self.subTest(owner=owner):
                self.db.execute("UPDATE facts SET owner = ? WHERE fact_id = ?", (owner, fact_id))
                self.db.commit()
                self.assertEqual(self.due(), due)


class FirstGreetingTest(test_server.FeedServerCase):
    """The user comes and goes by the beats the shell sends; greet_day is what the tick calls each second."""
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        server, self.now = self.server, at(7)
        self.db = support.give_stores(self, server, self.tmp.name)
        server.clock = lambda: self.now
        server.mouth = test_server.FakeMouth(["你来了。"])
        server.character_agent = test_server.KernelLines(server)
        server.gate.enabled = True
        server.rituals = Rituals(self.db, clock=server.clock, memory=server.memory, character=lambda: server.character)
        server.proactive = Proactive(None, server.gate, server.feed.publish, server.busy, claim=server.claim_line,
                                     clock=server.clock, activity=lambda: None, log=server.proactive_log,
                                     sessions=lambda: {"sessions": [], "outcomes": [
                                         {"display_session": "claude:s", "kind": "error", "ts": self.now - 60, "source": "claude",
                                          "project": "garden", "cwd": "/w/garden", "title": None}]})

    def beats(self, seconds, idle_s, **beat):
        for _ in range(seconds):
            self.now += 1
            self.server.user_now.coarse({"ts": self.now, "idle_s": idle_s, **beat})

    def returns(self, hour, minute=0, **beat):
        self.now = at(hour, minute) - 10
        self.beats(5, 1200)
        self.beats(5, 0, **beat)
        return self.said()

    def said(self):
        """The reason code and kind of each line since the last look, the tick having run."""
        self.server.greet_day()
        self.assertTrue(support.wait_for(lambda: not self.server._live_lines, timeout=support.HANG))
        lines = [item["data"] for item in self.server.feed.since(0) if item["event"] == "line" and item["data"]["final"]]
        new, self.told = lines[getattr(self, "told", 0):], len(lines)
        return [(line["reason"]["code"], line["reason"].get("kind")) for line in new if not line["cancelled"]]

    def test_the_first_return_of_a_birthday_brings_one_wish_and_no_second_welcome(self):
        self.server.memory.add(BIRTHDAY, "confirmed_by_user", kind="birthday")
        self.assertEqual(self.returns(4, 30), [("back", "back")])
        self.assertEqual(self.returns(8), [("ritual", "birthday")])
        self.assertIn("birthday", self.server.mouth.calls[-1][0])
        self.assertEqual(self.returns(9), [("back", "back")])
        self.assertEqual({row["kind"] for row in self.server.rituals.today()}, {"birthday", "morning"})

    def test_agentd_starting_with_the_user_there_says_good_morning_once(self):
        self.now = at(8)
        self.assertEqual(self.said(), [], "nobody is known to be there yet")
        self.beats(2, 0)
        self.assertEqual(self.said(), [("ritual", "morning")])
        self.assertEqual(self.said(), [])

    def test_a_call_do_not_disturb_a_dance_and_hiding_hold_it_until_they_end(self):
        def call(on): self.beats(5, 0, mic_active=on)
        def dance(on): self.server.spatial.dancing = lambda: on
        def hide(on): self.server.set_avatar(not on, "user")
        def quiet(on): self.server.set_quiet_until(float("inf") if on else None)
        self.server.spatial.dancing = lambda: False
        for hold in (call, dance, hide, quiet):
            with self.subTest(hold.__name__):
                self.db.execute("DELETE FROM ritual_log")
                self.db.commit()
                self.now = at(8) - 10
                self.beats(5, 1200)
                hold(True)
                self.beats(5, 0, mic_active=hold is call)
                self.assertEqual(self.said(), [])
                hold(False)
                self.assertEqual(self.said(), [("ritual", "morning")])

    def test_do_not_disturb_that_starts_while_she_words_it_keeps_it_for_later(self):
        started = self.server._run_character_line

        def disturbed(*args, **kwargs):
            self.server.gate.dnd = True
            started(*args, **kwargs)
        with patch.object(self.server, "_run_character_line", disturbed):
            self.assertEqual(self.returns(8), [])
        self.server.gate.dnd = False
        self.assertEqual(self.said(), [("ritual", "morning")])

    def test_a_message_that_cuts_it_while_she_words_it_only_puts_it_off_and_a_stop_ends_it(self):
        started = self.server._run_character_line
        for cut, said in (("supersede", [("ritual", "morning")]), ("stop", [])):
            def interrupted(*args, **kwargs):
                self.server._cut(cut)
                started(*args, **kwargs)
            with self.subTest(cut):
                self.db.execute("DELETE FROM ritual_log")
                self.db.commit()
                with patch.object(self.server, "_run_character_line", interrupted):
                    self.assertEqual(self.returns(8), [])
                self.assertEqual([self.said(), self.said()], [said, []])

    def test_after_it_she_does_not_ask_about_a_task_stuck_before_the_night(self):
        proactive, awake = self.server.proactive, [0.0]
        proactive.monotonic = lambda: awake[0]  # it stands still while the Mac sleeps
        proactive.activity = lambda: {"stuck": False, "withheld": None}
        proactive.followed([], [{"key": "k", "title": "修断线", "progress": "", "state": "blocked"}])
        awake[0] = WORK_FRESH
        self.assertEqual(self.returns(8), [("ritual", "morning")])
        proactive.beat({})
        self.assertEqual(self.said(), [])

    def test_a_touch_is_only_a_touch(self):
        self.now = at(18)
        status, body = self.request("POST", "/interaction/tap", {})
        self.assertEqual((status, body["kind"]), (202, "tap"))
        self.assertEqual(self.said(), [("tap", None)])
        self.assertEqual(self.returns(9), [("ritual", "morning")])

    def test_without_a_model_the_card_says_it_and_a_probe_still_running_is_waited_for(self):
        card = {"lines": {"greeting_morning": [{"zh-Hans": "早上好。"}]}}
        for route, said in (({"ready": False, "error": "runtime_pending"}, []),
                            ({"ready": False, "error": "signed_out"}, [("ritual", "morning")])):
            with self.subTest(route), patch.object(self.server.characters, "load_card", lambda _: card), \
                    patch.object(self.server.character_agent, "engine", SimpleNamespace(
                        public=lambda wait=True, route=route: {"routes": {"chat": route}})):
                self.assertEqual(self.returns(8) if not said else self.said(), said)
        self.assertEqual(self.server.mouth.calls, [])


if __name__ == "__main__":
    unittest.main()
