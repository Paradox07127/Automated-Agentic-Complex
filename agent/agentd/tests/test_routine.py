"""Her own day: the activity scheduler, the looser sit variants and guard, and the no-interrupt zone that stays."""
from pathlib import Path
import random
import sys
import time
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import director, routine  # noqa: E402
from character.routine import ACTS, Routine  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from test_spatial import Quiet  # noqa: E402


def local(hour, minute=0):
    return time.mktime((2026, 10, 19, hour, minute, 0, 0, 0, -1))


def situation(**over):
    return {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
            "activity": "editing_code", "idle_s": 1.0, **over}


def facts(**over):
    """The behavior snapshot (the server's situation()): the user is there, no session works, nothing waits."""
    return {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0, "presence": "active",
            "presence_s": 30.0, "focus": False, "own_job": False, "scene": None, "meeting": False, "fullscreen": False,
            "typing": False, **over}


def body_state(climb=True):
    """A renderer's body_state: her body free, window 202's top within her climb when climb."""
    tops = [{"window_id": 202, "generation": 1, "sit": True, "climb": climb, "why": None if climb else "out_of_reach"}]
    return {"rev": 1, "at_ms": 1, "holder": None, "blocks": [],
            "places": {"floor_seat": True, "window_tops": tops, "edges": [],
                       "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}}


ANY = lambda name: True  # noqa: E731  a pack with air and boss postures


class GuardTest(unittest.TestCase):
    def run_tool(self, r, start, seconds, offers=ANY, **over):
        """hard() every 5 s for seconds into a tool run that began at start; the names it gave."""
        return [(r.hard(start + t, facts(focus_state="running_tool", busy_since=start, tool_since=start, **over),
                        False, offers) or (None,))[0] for t in range(5, int(seconds) + 1, 5)]

    def test_no_new_guard_or_fly_in_the_no_interrupt_zone(self):
        for over in ({"meeting": True}, {"fullscreen": True}, {"typing": True},
                     {"presence": "afk", "presence_s": 60.0}):
            with self.subTest(over=over):
                names = self.run_tool(Routine(rng=random.Random(4)), local(15), routine.FLY_AFTER + 30, **over)
                self.assertFalse({"guard", "fly"} & set(names))

    def test_no_game_guard_starts_or_holds_while_the_user_types_or_meets(self):
        start = local(15)
        for over in ({"typing": True}, {"meeting": True}):
            with self.subTest(over=over):
                game = facts(scene="gaming", fullscreen=True)
                self.assertIsNone(Routine(rng=random.Random(4)).hard(start, {**game, **over}, False, ANY))
                r = Routine(rng=random.Random(4))
                self.assertEqual(r.hard(start, game, False, ANY), ("guard", "gaming"))
                self.assertIsNone(r.hard(start + 1, {**game, **over}, False, ANY))


class HardScheduleTest(unittest.TestCase):
    def test_a_session_that_needs_the_user_ends_guard_and_fly_at_once(self):
        start = local(15)
        for needs in ("awaiting_approval", "awaiting_input", "error"):
            with self.subTest(needs=needs):
                r = Routine(rng=random.Random(4))
                now = start + routine.GUARD_TOOL_AFTER + 1
                busy = facts(focus_state="running_tool", busy_since=start, tool_since=start)
                self.assertEqual(r.hard(now, busy, False, ANY), ("guard", "tool_run"))
                self.assertIsNone(r.hard(now + 1, facts(focus_state=needs, needs_user=True), False, ANY))
                r = Routine(rng=random.Random(4))
                now = start + routine.FLY_AFTER
                self.assertEqual(r.hard(now, facts(focus_state="thinking", busy_since=start), False, ANY),
                                 ("fly", "session_busy"))
                self.assertIsNone(r.hard(now + 1, facts(focus_state=needs, needs_user=True), False, ANY))
                r = Routine(rng=random.Random(4))
                r._start("guard", ACTS["guard"], start)
                self.assertEqual(r.hard(start + 1, facts(), False, ANY), ("guard", "schedule"))
                self.assertIsNone(r.hard(start + 2, facts(focus_state=needs, needs_user=True), False, ANY))
                self.assertIsNone(r.doing(start + 2))

    def test_she_does_not_sleep_while_a_session_waits_for_the_user(self):
        away = {"presence": "afk", "presence_s": routine.SLEEP_AFTER + 300}
        self.assertEqual(Routine().hard(local(15), facts(**away), False, ANY), ("sleep", "absence"))
        for state, needs in (("awaiting_input", True), ("done", False)):
            with self.subTest(state=state):
                self.assertIsNone(Routine().hard(local(15), facts(focus_state=state, needs_user=needs, **away),
                                                 False, ANY))


class DayTest(unittest.TestCase):
    """A day with an injected clock: Spatial plays her routine; the host is a no-op that lets behaviors run out."""

    def spatial(self, rng, made_routine=None):
        """made_routine: her routine; None draws hers from rng."""
        self.registry, self.now = Registry(epoch=7), local(9)
        self.s = situation()
        made = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                       rng=rng, routine=made_routine or Routine(rng=rng))
        made.begin()
        return made

    def test_a_reachable_cover_gets_a_climb_that_is_her_routine_s_window_top(self):
        quiet = Quiet()
        sp = self.spatial(random.Random(3), quiet)
        sp.capabilities = {"climb_window_top": None}
        sp.body_state.update(body_state())
        sp.window_climb({"window_id": 202, "generation": 1})
        self.now += 1
        sp.poll()
        self.assertFalse(sp.running())
        self.now += 1
        sp.poll()
        climb, = sp.running()
        self.assertEqual((climb["type"], climb["target"]["window_id"], climb["trigger"]["event"]),
                         ("climb_window_top", 202, "window_rim"))
        self.assertEqual(quiet.doing(self.now), "window_top")

    def test_climb_hint_expires_changes_generation_and_respects_user_activity(self):
        for barrier in ("typing", "fullscreen", "user_speaking", "closed", "expired", "reopened", "disabled",
                        "out_of_reach"):
            with self.subTest(barrier=barrier):
                sp = self.spatial(random.Random(3))
                sp.capabilities = {"climb_window_top": None}
                sp.body_state.update(body_state(climb=barrier != "out_of_reach"))
                sp.window_climb({"window_id": 202, "generation": 1})
                self.now += 2
                if barrier in ("typing", "fullscreen", "user_speaking"):
                    self.s[barrier] = True
                elif barrier == "closed":
                    sp.window_climb(None)
                elif barrier == "expired":
                    self.now += director.CLIMB_LEASE
                elif barrier == "reopened":
                    sp.window_climb({"window_id": 202, "generation": 2})
                elif barrier == "disabled":
                    sp.set_switches({**spatial.DEFAULT_SWITCHES, "sit_window_top": False})
                sp.poll()
                self.assertFalse([row for row in sp.running() if row["type"] == "climb_window_top"])


if __name__ == "__main__":
    unittest.main()
