"""Her own day: the no-interrupt zone."""
from pathlib import Path
import random
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import routine  # noqa: E402
from character.routine import Routine  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402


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


def body_state():
    """A renderer's body_state: her body free, window 202's top within her climb."""
    tops = [{"window_id": 202, "generation": 1, "sit": True, "climb": True, "why": None}]
    return {"rev": 1, "at_ms": 1, "holder": None, "blocks": [],
            "places": {"floor_seat": True, "window_tops": tops, "edges": [],
                       "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}}


ANY = lambda name: True  # noqa: E731  a pack with air and boss postures


class GuardTest(unittest.TestCase):
    def test_no_new_guard_or_fly_in_the_no_interrupt_zone(self):
        for over in ({"meeting": True}, {"fullscreen": True}, {"typing": True},
                     {"presence": "afk", "presence_s": 60.0}):
            with self.subTest(over=over):
                r, start = Routine(rng=random.Random(4)), local(15)
                busy = facts(focus_state="running_tool", busy_since=start, tool_since=start, **over)
                names = [(r.hard(start + t, busy, False, ANY) or (None,))[0] for t in range(5, int(routine.FLY_AFTER) + 31, 5)]
                self.assertFalse({"guard", "fly"} & set(names))


class DayTest(unittest.TestCase):
    """A day with an injected clock: Spatial plays her routine; the host is a no-op that lets behaviors run out."""

    def spatial(self, rng):
        self.registry, self.now = Registry(epoch=7), local(9)
        self.s = situation()
        made = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                       rng=rng, routine=Routine(rng=rng))
        made.begin()
        return made

    def test_she_climbs_a_window_only_while_it_is_open_and_the_user_is_not_busy(self):
        for barrier in (None, "typing", "fullscreen", "user_speaking", "closed", "disabled"):
            with self.subTest(barrier=barrier):
                sp = self.spatial(random.Random(3))
                sp.capabilities = {"climb_window_top": None}
                sp.body_state.update(body_state())
                sp.window_climb({"window_id": 202, "generation": 1})
                self.now += 2
                if barrier in ("typing", "fullscreen", "user_speaking"):
                    self.s[barrier] = True
                elif barrier == "closed":
                    sp.window_climb(None)
                elif barrier == "disabled":
                    sp.set_switches({**spatial.DEFAULT_SWITCHES, "sit_window_top": False})
                sp.poll()
                self.assertEqual("climb_window_top" in [row["type"] for row in sp.running()], barrier is None)


if __name__ == "__main__":
    unittest.main()
