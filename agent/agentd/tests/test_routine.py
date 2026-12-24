"""Her own day: the no-interrupt zone."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import routine  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.routine import Routine  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
import support  # noqa: E402
import test_spatial  # noqa: E402


def facts(**over):
    """The behavior snapshot (the server's situation()): the user is there, no session works, nothing waits."""
    return {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0, "presence": "active",
            "presence_s": 30.0, "focus": False, "own_job": False, "doing": "other", "meeting": False, "fullscreen": False,
            "typing": False, **over}


ANY = lambda name: True  # noqa: E731  a pack with air and boss postures


class GuardTest(unittest.TestCase):
    def test_no_new_guard_or_fly_in_the_no_interrupt_zone(self):
        for over in ({"meeting": True}, {"fullscreen": True}, {"typing": True},
                     {"presence": "afk", "presence_s": 60.0}):
            with self.subTest(over=over):
                r, start = Routine(rng=random.Random(4)), support.local(19, 15)
                busy = facts(focus_state="running_tool", busy_since=start, tool_since=start, **over)
                names = [(r.hard(start + t, busy, False, ANY) or (None,))[0] for t in range(5, int(routine.FLY_AFTER) + 31, 5)]
                self.assertFalse({"guard", "fly"} & set(names))


class ClockTest(unittest.TestCase):
    """How tired she is follows the hour, her mood the last result alone."""

    def test_at_one_at_night_she_yawns_and_sleeps_after_half_the_absence(self):
        for hour, yawns, asleep in ((1, True, True), (14, False, False)):
            with self.subTest(hour=hour):
                r, start = Routine(rng=random.Random(4)), support.local(19, hour)
                urges = set()
                for minute in range(60):
                    r.advance(start + minute * 60, sitting=False)
                    urges.add(r.urge(False))
                self.assertEqual("yawn" in urges, yawns)
                self.assertEqual(routine.sleep_cause(start, routine.SLEEP_AFTER_TIRED), "absence" if asleep else None)

    def test_the_last_result_holds_her_mood_for_twenty_minutes(self):
        for hour in (14, 1):
            with self.subTest(hour=hour):
                now = support.local(19, hour)
                b = Behavior(lambda *_: None, lambda *_: None, routine=Routine(), clock=lambda: now)
                self.assertEqual(b.mood(), "normal")
                for kind, mood in (("session_failed", "low"), ("session_done", "happy")):
                    b.event(kind)
                    self.assertEqual(b.mood(), mood)
                self.assertEqual([b.reaction(now), b.reaction(now), b.reaction(now)], ["sad", "happy", None])
                now += 19 * 60
                self.assertEqual(b.mood(), "happy")
                now += 2 * 60
                self.assertEqual(b.mood(), "normal")


class DayTest(unittest.TestCase):
    """A day with an injected clock: Spatial plays her routine; the host is a no-op that lets behaviors run out."""

    def spatial(self, rng):
        self.registry, self.now = Registry(epoch=7), support.local(19, 9)
        self.s = test_spatial.situation(activity="coding", idle_s=1.0)
        return Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                       rng=rng, routine=Routine(rng=rng))

    def test_she_goes_up_on_a_window_only_while_it_is_open_and_the_user_is_not_busy(self):
        tops = [{"window_id": 202, "generation": 1, "sit": True, "why": None}]
        for barrier in (None, "typing", "fullscreen", "user_speaking", "closed", "disabled"):
            with self.subTest(barrier=barrier):
                sp = self.spatial(random.Random(3))
                sp.capabilities = {"sit": True}
                sp.body_state.update({**test_spatial.BODY, "places": {**test_spatial.BODY["places"], "window_tops": tops}})
                sp.window_rim({"window_id": 202, "generation": 1})
                self.now += 2
                if barrier in ("typing", "fullscreen", "user_speaking"):
                    self.s[barrier] = True
                elif barrier == "closed":
                    sp.window_rim(None)
                elif barrier == "disabled":
                    sp.set_switches({**spatial.DEFAULT_SWITCHES, "sit_window_top": False})
                sp.poll()
                self.assertEqual([m["target"]["window_id"] for m in self.registry.intents_since(0)
                                  if m.get("type") == "sit" and m["target"]],
                                 [202] if barrier is None else [])


if __name__ == "__main__":
    unittest.main()
