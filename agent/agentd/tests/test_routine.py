"""Her own day: the activity scheduler, the looser sit variants and guard, and the no-interrupt zone that stays."""
from pathlib import Path
import random
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import director, routine  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.routine import ACTS, NO_REPEAT, Routine  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402

KINDS = ("idle", "observe", "short_walk", "sit", "hold_window_edge", "climb_window_top")


def local(hour, minute=0):
    return time.mktime((2026, 10, 19, hour, minute, 0, 0, 0, -1))


def situation(**over):
    return {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "related": [], "window_id": 101,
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
GROUNDED = lambda name: False  # noqa: E731  a pack without them


class RoutineTest(unittest.TestCase):
    def draws(self, hour, activity, trials=400):
        rng, picked = random.Random(7), []
        for _ in range(trials):
            r = Routine(rng=rng)
            picked.append(r.choose(local(hour), KINDS, {"activity": activity, "working": False})[0])
        return picked

    def test_tea_comes_under_any_foreground_and_more_in_the_afternoon(self):
        for activity in ("editing_code", "reading", "comparing_sources", "unknown", None):
            with self.subTest(activity=activity):
                morning = self.draws(10, activity).count("tea")
                afternoon = self.draws(15, activity).count("tea")
                self.assertGreater(morning, 0)
                self.assertGreater(afternoon, morning)

    def test_no_activity_twice_within_twenty_minutes(self):
        r, now, starts = Routine(rng=random.Random(3)), local(9), {}
        r.advance(now, False)
        for _ in range(300):
            name, act, duration = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
            if name in ACTS:
                for before in starts.get(name, []):
                    self.assertGreaterEqual(now - before, NO_REPEAT, name)
                starts.setdefault(name, []).append(now)
            self.assertLessEqual(len(r.recent()), routine.RECENT)
            now += duration
            r.advance(now, act.sitting)
            r.end(now)
        self.assertGreaterEqual(len(starts), 6, "she does many different things")

    def test_a_celebration_is_followed_by_a_tea_break(self):
        r = Routine(rng=random.Random(5))
        r.after_celebration(local(10))
        self.assertEqual(r.choose(local(10, 1), KINDS, {"activity": "editing_code", "working": False})[0], "tea")

    def test_no_sitting_activity_without_a_sit_and_nothing_without_a_kind(self):
        r = Routine(rng=random.Random(1))
        for _ in range(50):
            name, act, _ = r.choose(local(15), ("idle", "observe"), {"activity": "typing", "working": False})
            self.assertIn(act.kind, ("idle", "observe"))
            r.end(local(15))
        self.assertIsNone(Routine().choose(local(15), (), {"activity": None, "working": False}))

    def test_guard_now_and_then_while_she_stands_and_the_user_is_there(self):
        r, now, guards = Routine(rng=random.Random(11)), local(9), []
        r.advance(now, False)
        while now < local(21):
            name, act, duration = r.choose(now, KINDS, {"activity": "editing_code", "working": False, "guard": True})
            if name == "guard":
                guards.append(now)
            now += duration
            r.advance(now, act.sitting)
            r.end(now)
        self.assertGreaterEqual(len(guards), 12 // 2)  # 12 hours, about one an hour
        self.assertLessEqual(len(guards), 12 * 2)
        for context in ({"activity": "away"}, {"present": False}, {"seated": True}, {"guard": False}):
            away = Routine(rng=random.Random(11))
            for _ in range(100):
                self.assertNotEqual(away.choose(local(15), KINDS, {"activity": "editing_code", "working": False,
                                                                   "guard": True, **context})[0], "guard")
                away.end(local(15))


class SitVariantTest(unittest.TestCase):
    def test_every_variant_under_any_activity(self):
        rng = random.Random(2)
        for activity in ("editing_code", "reading", "watching_video", "typing", None):
            with self.subTest(activity=activity):
                seen = {director.sit_variant(activity, rng) for _ in range(200)}
                self.assertEqual(seen, {"tea", "read", "still", None})

    def test_the_activity_still_weighs_its_own_variant_up(self):
        rng = random.Random(2)
        reading = [director.sit_variant("reading", rng) for _ in range(400)]
        self.assertGreater(reading.count("read"), reading.count("tea"))


class GuardTest(unittest.TestCase):
    def run_tool(self, r, start, seconds, offers=ANY, **over):
        """hard() every 5 s for seconds into a tool run that began at start; the names it gave."""
        return [(r.hard(start + t, facts(focus_state="running_tool", busy_since=start, tool_since=start, **over),
                        False, offers) or (None,))[0] for t in range(5, int(seconds) + 1, 5)]

    def test_a_long_tool_run_raises_a_guard_that_ends_on_its_own(self):
        start = local(15)
        names = self.run_tool(Routine(rng=random.Random(4)), start, routine.GUARD_TOOL_AFTER + routine.GUARD_FOR[1] + 10,
                              lambda name: name == "guard")
        guarding = [5 * (i + 1) for i, name in enumerate(names) if name == "guard"]
        self.assertEqual(guarding[0], routine.GUARD_TOOL_AFTER)
        self.assertNotEqual(names[-1], "guard")
        self.assertEqual(set(names) - {"guard"}, {"think"})

    def test_a_game_raises_a_guard_while_the_user_is_there(self):
        start = local(15)
        self.assertEqual(Routine(rng=random.Random(4)).hard(start, facts(scene="gaming", fullscreen=True), False, ANY),
                         ("guard", "gaming"))
        self.assertIsNone(Routine(rng=random.Random(4)).hard(start, facts(scene="gaming", presence="afk"), False, ANY))
        self.assertIsNone(Routine(rng=random.Random(4)).hard(start, facts(scene="gaming"), False, GROUNDED))

    def test_no_new_guard_or_fly_in_the_no_interrupt_zone(self):
        for over in ({"meeting": True}, {"fullscreen": True}, {"typing": True},
                     {"presence": "afk", "presence_s": 60.0}):
            with self.subTest(over=over):
                names = self.run_tool(Routine(rng=random.Random(4)), local(15), routine.FLY_AFTER + 30, **over)
                self.assertFalse({"guard", "fly"} & set(names))

    def test_a_session_done_offers_tea(self):
        r = Routine(rng=random.Random(5))
        Behavior(lambda a, m: None, clock=lambda: local(15), routine=r).event("session_done")
        self.assertEqual(r.choose(local(15) + 30, KINDS, {"activity": "editing_code", "working": False})[0], "tea")


class HardScheduleTest(unittest.TestCase):
    def run_busy(self, r, start, until, seated=False, offers=ANY, step=5.0, **over):
        """hard() every step from start to until into a session busy since start; [(seconds in, name)]."""
        seen, t = [], 0.0
        while t <= until:
            got = r.hard(start + t, facts(focus_state="thinking", busy_since=start, **over), seated, offers)
            seen.append((t, got and got[0]))
            t += step
        return seen

    def test_a_long_busy_session_flies_once_per_gap_while_she_stands_on_a_pack_with_air(self):
        start = local(15)
        seen = self.run_busy(Routine(rng=random.Random(1)), start, routine.FLY_AFTER + routine.FLY_GAP + 60)
        flying = [t for t, name in seen if name == "fly"]
        self.assertEqual(flying[0], routine.FLY_AFTER)
        self.assertLess(flying[-1], routine.FLY_AFTER + routine.FLY_LONGEST)  # once, and not again within FLY_GAP
        self.assertEqual({name for t, name in seen if name != "fly"}, {"think"})
        for offers, seated in ((GROUNDED, False), (ANY, True)):
            with self.subTest(air=offers is ANY, seated=seated):
                seen = self.run_busy(Routine(rng=random.Random(1)), start, 900, seated, offers)
                self.assertEqual({name for _, name in seen}, {"think"})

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
                r._start("guard", ACTS["guard"], start, 60.0)
                self.assertEqual(r.hard(start + 1, facts(), False, ANY), ("guard", "schedule"))
                self.assertIsNone(r.hard(start + 2, facts(focus_state=needs, needs_user=True), False, ANY))
                self.assertIsNone(r.doing(start + 2))

    def test_a_held_fly_or_guard_ends_once_her_character_has_no_posture_for_it(self):
        start = local(15)
        r = Routine(rng=random.Random(4))
        busy = facts(focus_state="thinking", busy_since=start)
        self.assertEqual(r.hard(start + routine.FLY_AFTER, busy, False, ANY), ("fly", "session_busy"))
        self.assertEqual(r.hard(start + routine.FLY_AFTER + 1, busy, False, GROUNDED), ("think", "session_busy"))
        r = Routine(rng=random.Random(4))
        tool = facts(focus_state="running_tool", busy_since=start, tool_since=start)
        self.assertEqual(r.hard(start + routine.GUARD_TOOL_AFTER, tool, False, ANY), ("guard", "tool_run"))
        self.assertEqual(r.hard(start + routine.GUARD_TOOL_AFTER + 1, tool, False, GROUNDED), ("think", "session_busy"))

    def test_no_guard_or_fly_starts_unless_she_may_start_one_but_one_that_holds_goes_on(self):
        start = local(15)
        r = Routine(rng=random.Random(4))
        busy = facts(focus_state="thinking", busy_since=start)
        self.assertEqual(r.hard(start + routine.FLY_AFTER, busy, False, ANY, start=False), ("think", "session_busy"))
        self.assertEqual(r.hard(start + routine.FLY_AFTER + 1, busy, False, ANY), ("fly", "session_busy"))
        self.assertEqual(r.hard(start + routine.FLY_AFTER + 2, busy, False, ANY, start=False), ("fly", "session_busy"))

    def test_her_own_background_run_is_a_session_she_thinks_through(self):
        start = local(15)
        self.assertEqual(Routine(rng=random.Random(4)).hard(start, facts(focus_state="background", busy_since=start),
                                                            False, GROUNDED), ("think", "session_busy"))

    def test_she_does_not_sleep_while_a_session_waits_for_the_user(self):
        away = {"presence": "afk", "presence_s": routine.SLEEP_AFTER + 300}
        self.assertEqual(Routine().hard(local(15), facts(**away), False, ANY), ("sleep", "absence"))
        for state, needs in (("awaiting_input", True), ("done", False)):
            with self.subTest(state=state):
                self.assertIsNone(Routine().hard(local(15), facts(focus_state=state, needs_user=needs, **away),
                                                 False, ANY))

    def test_an_activity_that_ends_as_it_starts_never_ran(self):
        r, now = Routine(rng=random.Random(3)), local(9)
        r.advance(now, False)
        needs = dict(r.needs)
        name, _, _ = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
        r.end(now, name)
        self.assertEqual((r.plan, r.recent(), r.needs, r._ended), (None, [], needs, {}))
        name, _, duration = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
        r.end(now + duration, name)
        self.assertIn(name, r._ended)


class ActivityTest(unittest.TestCase):
    """The Director's body activity on a Spatial without a chooser, as her Behavior publishes it to the registry."""

    def make(self, hour=15):
        self.registry, self.now, self.s, self.facts = Registry(epoch=7), local(hour), situation(), facts()
        rng = random.Random(3)
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                          rng=rng, recovery_delay=0, routine=Routine(rng=rng))
        self.sp.begin()
        self.sp.director._next_tick = self.now + 10 ** 6  # her routine starts nothing
        self.behavior = Behavior(self.registry.set_activity, clock=lambda: self.now)
        self.sp.director.behavior, self.sp.director.facts = self.behavior, lambda: dict(self.facts)

    def poll(self, seconds=1.0, **over):
        self.facts.update(over)
        self.now += seconds
        self.sp.poll()
        return self.registry.activity

    def test_the_hard_schedule_names_her_activity_else_she_relaxes_or_idles(self):
        cases = [({}, "relax"), ({"presence": "afk", "presence_s": 60.0}, "idle"),
                 ({"presence": "afk", "presence_s": routine.SLEEP_AFTER}, "sleep"), ({"pending": 1}, "wait"),
                 ({"focus_state": "running_tool"}, "think"), ({"focus": True}, "think"), ({"own_job": True}, "think"),
                 ({"pending": 1, "focus_state": "thinking"}, "wait")]
        for over, expected in cases:
            with self.subTest(over=over):
                self.make()
                self.assertEqual(self.poll(**over), expected)

    def test_a_react_shows_over_her_activity_for_a_while_unless_she_speaks(self):
        self.make()
        self.assertEqual(self.poll(focus_state="thinking"), "think")
        self.behavior.event("dispatch_done")
        self.s["voicing"] = True
        self.assertEqual(self.poll(), "think")  # no one-shot while she speaks
        self.s["voicing"] = False
        self.assertEqual((self.poll(), self.registry.mood), ("react", "happy"))
        self.assertEqual(self.poll(director.ONE_SHOT_S - 1), "react")
        self.assertEqual(self.poll(), "think")

    def test_a_yawn_comes_late_once_per_gap_and_a_fidget_after_a_long_relax(self):
        self.make(hour=23)
        shown = [self.poll() for _ in range(int(director.YAWN_GAP / 10))]
        self.assertEqual(shown[0], "yawn")
        self.assertEqual(shown.count("yawn"), director.ONE_SHOT_S)  # one yawn, for ONE_SHOT_S polls
        self.make()
        shown = [self.poll() for _ in range(int(director.FIDGET_AFTER + director.ONE_SHOT_S + 1))]
        self.assertEqual(shown.index("fidget"), director.FIDGET_AFTER)
        self.assertEqual(set(shown), {"relax", "fidget"})


class DayTest(unittest.TestCase):
    """A day with an injected clock: Spatial plays her routine; the host is a no-op that lets behaviors run out."""

    def spatial(self, rng):
        self.registry, self.now = Registry(epoch=7), local(9)
        self.s = situation()
        made = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                       rng=rng, recovery_delay=0,
                       routine=Routine(rng=rng))
        made.begin()
        return made

    def test_she_sits_about_half_the_day(self):
        sp = self.spatial(random.Random(21))
        # the user's day: coding with sessions at work, reading, a video in the afternoon, some typing
        day = [(9, "editing_code", "running_tool", False), (10, "reading", None, False),
               (11, "editing_code", "thinking", True), (12, "away", None, False), (13, "editing_code", "running_tool", False),
               (14, "watching_video", None, False), (15, "comparing_sources", None, False),
               (16, "editing_code", "running_tool", False), (17, "typing", None, True), (18, "reading", None, False),
               (19, "watching_video", None, False), (20, "editing_code", "running_tool", False),
               (21, "reading", None, False), (22, "unknown", None, False)]
        seated, polls, kinds = 0, 0, set()
        for hour, activity, state, typing in day:
            self.s.update(activity=activity, session="codex:A" if state else None, state=state or "idle",
                          typing=typing)
            while self.now < local(hour + 1):
                self.now += 5.0
                sp.poll()
                running = {b["type"] for b in sp.running()}
                kinds |= running
                seated += bool(running & {"sit", "climb_window_top"})
                polls += 1
        share = seated / polls
        self.assertGreaterEqual(share, 0.35)
        self.assertLessEqual(share, 0.55)
        self.assertTrue({"sit", "short_walk", "observe", "climb_window_top"} <= kinds, kinds)

    def test_a_reachable_cover_gets_a_free_climb_before_the_regular_tick(self):
        sp = self.spatial(random.Random(3))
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
        self.assertLess(self.now, sp.director._next_tick)

    def test_without_a_body_state_a_cover_climb_goes_and_is_her_own(self):
        sp = self.spatial(random.Random(3))
        sp.capabilities = {"climb_window_top": None}
        sp.window_climb({"window_id": 202, "generation": 1})
        for _ in range(3):
            self.now += 1
            sp.poll()
        climb, = sp.running()
        self.assertEqual((climb["type"], climb["trigger"]["event"]), ("climb_window_top", "window_rim"))
        self.assertEqual(sp.director.level, "routine")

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

    def test_the_no_interrupt_zone_holds(self):
        for over, banned in (({"fullscreen": True}, set(KINDS) - {"idle"}), ({"activity": "meeting"}, set(KINDS)),
                             ({"activity": "switching"}, set(KINDS)),
                             ({"typing": True}, {"sit", "short_walk", "climb_window_top"})):
            with self.subTest(over=over):
                sp = self.spatial(random.Random(3))
                self.s.update(over)
                for _ in range(720):
                    self.now += 5.0
                    sp.poll()
                    self.assertFalse({b["type"] for b in sp.running() if b["trigger"]["source"] == "tick"} & banned)

    def test_night_quiet_is_a_rest_and_no_routine(self):
        sp = self.spatial(random.Random(3))
        self.now = local(23, 30)
        sp.director._next_tick = self.now
        self.s.update(activity="unknown", idle_s=spatial.QUIET)
        for _ in range(120):
            self.now += 5.0
            sp.poll()
        self.assertEqual([(b["type"], b["trigger"]["event"]) for b in sp.running()], [("sit", "rest")])


if __name__ == "__main__":
    unittest.main()
