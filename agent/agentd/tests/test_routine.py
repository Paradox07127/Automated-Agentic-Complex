"""Her own day: the activity scheduler, the looser sit variants and guard, and the no-interrupt zone that stays."""
import math
from pathlib import Path
import random
import sys
import time
import types
import unittest
import unittest.mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import director, routine  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.interactions import preset  # noqa: E402
from character.routine import ACTS, Routine  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from test_spatial import Quiet  # noqa: E402

KINDS = ("idle", "observe", "short_walk", "sit", "hold_window_edge", "climb_window_top")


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

    def test_an_activity_starts_only_while_the_need_that_drives_it_is_up(self):
        r, now, starts = Routine(rng=random.Random(3)), local(9), {}
        r.advance(now, False)
        for _ in range(300):
            needs = {**r.needs, "unrest": 1.0 - r.needs["comfort"]}
            name, act, duration = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
            if name in ACTS:
                self.assertGreaterEqual(needs[act.need], routine.NEED_FLOOR, name)
                starts[name] = starts.get(name, 0) + 1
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
        self.assertGreaterEqual(len(guards), 2)  # 12 hours: now and then, as her boredom comes back
        self.assertLessEqual(len(guards), 12 * 2)
        for context in ({"activity": "away"}, {"present": False}, {"seated": True}, {"guard": False}):
            away = Routine(rng=random.Random(11))
            for _ in range(100):
                self.assertNotEqual(away.choose(local(15), KINDS, {"activity": "editing_code", "working": False,
                                                                   "guard": True, **context})[0], "guard")
                away.end(local(15))



    def test_the_interaction_preset_sets_how_soon_her_boredom_calls_for_a_walk(self):
        def minutes_until_walk(rate):
            made, start = Routine(rng=random.Random(0)), local(10)
            made.needs["boredom"] = 0.0
            made.advance(start, False, rate=rate)
            for minute in range(1, 120):
                made.advance(start + minute * 60, False, rate=rate)
                if made.wants(start + minute * 60, "walk"):
                    return minute
        quiet, balanced, active = (minutes_until_walk(preset(name).need_rate) for name in ("quiet", "balanced", "active"))
        self.assertLess(active, balanced)
        self.assertLess(balanced, quiet)

    def test_the_next_activity_follows_from_the_last_one(self):
        def draws(last, follow):
            rng, picked, now = random.Random(7), [], local(15)
            with unittest.mock.patch.object(routine, "FOLLOW", follow, create=True):
                for _ in range(400):
                    r = Routine(rng=rng)
                    r.take(now, last)
                    r.end(now + 1, last)
                    picked.append(r.choose(now + 2, KINDS, {"activity": "editing_code", "working": False})[0])
            return picked
        follow = getattr(routine, "FOLLOW", {})
        after_sit, plain = draws("quiet_sit", follow), draws("quiet_sit", {})
        up = lambda picked: picked.count("stretch") + picked.count("walk")  # noqa: E731
        self.assertGreater(up(after_sit), up(plain), "after a long sit she gets up more often")
        sits = lambda picked: sum(name in ("tea", "read", "quiet_sit") for name in picked)  # noqa: E731
        self.assertGreater(sits(draws("walk", follow)), sits(draws("walk", {})), "after a walk she sits more often")

    def test_music_from_the_front_app_brings_more_relaxed_activities(self):
        def draws(music):
            rng = random.Random(7)
            return [Routine(rng=rng).choose(local(15), KINDS, {"activity": "editing_code", "working": False,
                                                               "music": music})[0] for _ in range(400)]
        relaxed = lambda picked: sum(name in ("tea", "stretch", "quiet_sit") for name in picked)  # noqa: E731
        self.assertGreater(relaxed(draws(True)), relaxed(draws(False)) * 1.2)

    def test_an_activity_may_end_only_past_its_least_time_and_has_ended_by_its_most(self):
        early, ends = 0, []
        for seed in range(400):
            r, now = Routine(rng=random.Random(seed)), local(15)
            name, act, _ = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
            least, most = act.duration
            second = 1
            while r.doing(now + second) == name:
                second += 1
            self.assertGreaterEqual(second, least, name)
            self.assertLessEqual(second, math.ceil(most), name)
            early += second - least < 0.1 * (most - least)
            ends.append((second - least) / (most - least))
        # her chance to end starts at nothing and rises: few end just past the least time, and the ends spread over it
        self.assertLess(early, 0.05 * len(ends))
        self.assertGreater(sum(end < 0.5 for end in ends), 0.3 * len(ends))
        self.assertGreater(sum(end > 0.5 for end in ends), 0.3 * len(ends))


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

    def test_a_long_tool_run_raises_a_guard_while_her_body_still_shows_the_thinking_before_it(self):
        start = local(15)
        shown = facts(focus_state="thinking", busy_since=start, tool_since=start)
        self.assertEqual(Routine(rng=random.Random(4)).hard(start + routine.GUARD_TOOL_AFTER, shown, False, ANY),
                         ("guard", "tool_run"))

    def test_no_game_guard_starts_or_holds_while_the_user_types_or_meets(self):
        start = local(15)
        for over in ({"typing": True}, {"meeting": True}):
            with self.subTest(over=over):
                game = facts(scene="gaming", fullscreen=True)
                self.assertIsNone(Routine(rng=random.Random(4)).hard(start, {**game, **over}, False, ANY))
                r = Routine(rng=random.Random(4))
                self.assertEqual(r.hard(start, game, False, ANY), ("guard", "gaming"))
                self.assertIsNone(r.hard(start + 1, {**game, **over}, False, ANY))

    def test_a_game_does_not_free_the_tool_run_it_interrupted_for_another_guard(self):
        start, r, guard = local(15), Routine(rng=random.Random(4)), lambda name: name == "guard"
        tool = facts(focus_state="running_tool", busy_since=start, tool_since=start)
        now = start + routine.GUARD_TOOL_AFTER
        self.assertEqual(r.hard(now, tool, False, guard), ("guard", "tool_run"))
        now += routine.GUARD_FOR[1]
        self.assertEqual(r.hard(now, {**tool, "scene": "gaming"}, False, guard), ("guard", "gaming"))
        now += routine.GUARD_FOR[1]
        self.assertEqual(r.hard(now, tool, False, guard), ("think", "session_busy"), "one guard per tool run")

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

    def test_a_long_busy_session_flies_once_per_busy_run_while_she_stands_on_a_pack_with_air(self):
        start, r = local(15), Routine(rng=random.Random(1))
        seen = self.run_busy(r, start, 3600)
        flying = [t for t, name in seen if name == "fly"]
        self.assertEqual(flying[0], routine.FLY_AFTER)
        self.assertLess(flying[-1], routine.FLY_AFTER + routine.FLY_LONGEST)  # once, however long the run
        self.assertEqual({name for t, name in seen if name != "fly"}, {"think"})
        again = self.run_busy(r, start + 3600, 600)  # the next busy run
        self.assertEqual([t for t, name in again if name == "fly"][0], routine.FLY_AFTER)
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
                r._start("guard", ACTS["guard"], start)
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
        self.assertEqual((r.plan, r.recent(), r.needs), (None, [], needs))
        name, _, duration = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
        r.end(now + duration, name)
        self.assertEqual(r.recent(), [name])

    def test_an_activity_whose_behavior_was_refused_never_ran(self):
        r, now = Routine(rng=random.Random(3)), local(9)
        r.advance(now, False)
        needs = dict(r.needs)
        name, _, _ = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
        r.withdraw(name)
        self.assertEqual((r.plan, r.recent(), r.needs), (None, [], needs))
        name, _, _ = r.choose(now, KINDS, {"activity": "editing_code", "working": False})
        r.withdraw("guard" if name != "guard" else "tea")
        self.assertEqual(r.recent(), [name], "only the activity she does now")

    def test_a_yawn_eases_her_drowsiness_only_once_it_played(self):
        r = Routine(rng=random.Random(3))
        r.needs["drowsy"] = 1.0
        self.assertEqual([r.urge(False), r.urge(False)], ["yawn", "yawn"])
        r.yawned()
        self.assertIsNone(r.urge(False))

    def test_drowsiness_from_the_night_is_gone_by_a_lively_morning(self):
        r = Routine(rng=random.Random(3))
        r.advance(local(1), False, away=True)
        r.advance(local(3), False, away=True)
        self.assertGreater(r.needs["drowsy"], 0.5)
        r.advance(local(11), False)
        self.assertGreaterEqual(routine.energy_now(None, local(11)), routine.TIRED)
        self.assertIsNone(r.urge(False), "no yawn at eleven with her energy up")
        tired = Routine(rng=random.Random(3), state=types.SimpleNamespace(snapshot=lambda: {"energy": 0.1}))
        tired.advance(local(11), False)
        tired.advance(local(12), False)
        self.assertGreater(tired.needs["drowsy"], 0, "tired by day she still grows drowsy")

    def test_the_nod_need_grows_while_the_user_types_on_and_a_nod_or_a_pause_clears_it(self):
        r = Routine(rng=random.Random(3))
        full = 60.0 / routine.NOD_RATE
        r.advance(0.0, False, typing=True)
        r.advance(full - 1, False, typing=True)
        self.assertFalse(r.urge_nod())
        r.advance(full, False, typing=True)
        self.assertEqual([r.urge_nod(), r.urge_nod()], [True, False], "a nod clears it")
        r.advance(2 * full - 1, False, typing=True)
        r.advance(2 * full, False)
        r.advance(3 * full - 1, False, typing=True)
        self.assertFalse(r.urge_nod(), "a pause in typing starts it over")


class ActivityTest(unittest.TestCase):
    """The Director's body activity on a Spatial without a chooser, as her Behavior publishes it to the registry."""

    def make(self, hour=15, energy=None):
        """energy: her state's energy; None follows the clock."""
        self.registry, self.now, self.s, self.facts = Registry(epoch=7), local(hour), situation(), facts()
        self.routine = Quiet()  # her routine starts nothing
        if energy is not None:
            self.routine.state = types.SimpleNamespace(snapshot=lambda: {"energy": energy})
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                          rng=random.Random(3), routine=self.routine)
        self.sp.begin()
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

    def test_a_react_shows_over_her_activity_unless_she_speaks(self):
        self.make()
        self.assertEqual(self.poll(focus_state="thinking"), "think")
        self.behavior.event("dispatch_done")
        self.s["voicing"] = True
        self.assertEqual(self.poll(), "think")  # no one-shot while she speaks
        self.s["voicing"] = False
        self.assertEqual((self.poll(), self.registry.mood), ("react", "happy"))
        self.assertEqual(self.poll(), "think")  # no chooser plays a clip for it: it shows for one poll

    def first_yawn(self, hour, energy=None, polls=1080):
        """Seconds to her first yawn over polls 10 s apart, None for none."""
        self.make(hour, energy)
        shown = [self.poll(10.0) for _ in range(polls)]
        return 10 * (shown.index("yawn") + 1) if "yawn" in shown else None

    def test_a_yawn_comes_from_her_energy_and_the_hour(self):
        self.assertIsNone(self.first_yawn(15), "a lively afternoon has no yawn")
        tired, very = self.first_yawn(15, energy=0.3), self.first_yawn(15, energy=0.1)
        self.assertIsNotNone(tired, "tired in the afternoon she yawns")
        self.assertLess(very, tired, "the more tired, the sooner")
        self.assertIsNotNone(self.first_yawn(23), "late at night she yawns")
        self.make(23)
        shown = [self.poll(10.0) for _ in range(1080)]
        self.assertGreater(shown.count("yawn"), 1)
        self.assertNotIn("yawn", shown[:6], "drowsiness builds up before the first one")

    def test_a_fidget_comes_as_her_comfort_falls_while_she_stands_and_none_while_she_sits(self):
        self.make()
        shown = [self.poll() for _ in range(1800)]
        first = shown.index("fidget")
        self.assertGreater(first, 300, "standing lowers her comfort over minutes")
        self.assertEqual(set(shown), {"relax", "fidget"})
        self.assertGreater(shown.count("fidget"), 1, "each fidget eases her comfort only a little")
        self.make()
        sit = spatial._spec("sit", None, "tick", "routine:tea", 0, director.POSTURE, ("user_drag",), 0.3, 3600.0)
        self.assertEqual(self.sp.offer(sit), (True, None))
        self.assertNotIn("fidget", [self.poll() for _ in range(1800)])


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

    def user_now(self, sp, **over):
        """sp's Director gets the server's situation() as facts(**over) and a Behavior to publish to."""
        sp.director.facts = lambda: facts(**over)
        sp.director.behavior = Behavior(self.registry.set_activity, clock=lambda: self.now)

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

    def test_after_a_climb_she_climbs_again_only_once_her_boredom_rose_again(self):
        quiet = Quiet()
        sp = self.spatial(random.Random(3), quiet)
        sp.capabilities = {"climb_window_top": None}
        sp.body_state.update(body_state())
        quiet.needs["boredom"] = 0.5
        climbs, boredom, seen = [], [], set()
        for second in range(1800):
            self.now += 1
            boredom.append(quiet.needs["boredom"])
            sp.window_climb({"window_id": 202, "generation": 1})  # she stands behind it all along
            sp.poll()
            for b in sp.running():
                if b["type"] == "climb_window_top" and b["behavior_id"] not in seen:
                    seen.add(b["behavior_id"])
                    climbs.append(second)
        self.assertGreaterEqual(len(climbs), 2)
        first, again = climbs[:2]
        self.assertGreater(again - first, 300, "each climb lasts 90 s; boredom takes longer to come back")
        # boredom[i] is read before poll i, which first adds the second since poll i - 1
        self.assertLess(boredom[again], routine.NEED_FLOOR, "not while boredom was still down")
        self.assertGreaterEqual(2 * boredom[again] - boredom[again - 1], routine.NEED_FLOOR, "as soon as it was up")

    def test_her_routine_sits_on_the_dock_as_on_a_window_top(self):
        """The Dock or taskbar seat the body_state lists her sit as reaching is one more place her routine's sits take, as
        the focus window's top; one she does not reach, or without a body_state, is none."""
        dock = director.DOCK_WINDOW_ID
        for sit in (True, False, None):
            with self.subTest(sit=sit):
                sp = self.spatial(random.Random(3))
                self.s.update(window_id=None)
                if sit is not None:
                    state = body_state()
                    state["places"]["window_tops"] = [{"window_id": dock, "generation": 1, "sit": sit, "climb": False,
                                                       "why": "out_of_reach" if sit else "no_headroom"}]
                    sp.body_state.update(state)
                seats = set()
                for _ in range(1440):
                    self.now += 5.0
                    sp.poll()
                    seats |= {b["target"] and b["target"]["window_id"] for b in sp.running() if b["type"] == "sit"}
                self.assertEqual(dock in seats, bool(sit), seats)
                self.assertIn(None, seats, "and on the floor")

    def test_after_the_user_drops_her_she_sits_on_the_dock_only_once_she_stood_a_while(self):
        dock = director.DOCK_WINDOW_ID
        sp = self.spatial(random.Random(3))
        self.s.update(window_id=None)
        state = body_state()
        state["places"]["window_tops"] = [{"window_id": dock, "generation": 1, "sit": True, "climb": False, "why": None}]
        for rev, holder in enumerate(("drag", None), 2):
            sp.body_report({**state, "rev": rev, "at_ms": rev, "holder": holder})
        dropped, first = self.now, None
        for _ in range(1440):
            self.now += 5.0
            sp.poll()
            if first is None and any(b["type"] in director.SEATED for b in sp.running()):
                first = self.now
            if any(b["type"] == "sit" and b["target"] and b["target"]["window_id"] == dock for b in sp.running()):
                break
        else:
            self.fail("she never sat on the dock")
        self.assertGreaterEqual(first - dropped, director.AFTER_DROP_STAND)

    def test_without_a_body_state_a_cover_climb_goes_and_is_her_own(self):
        sp = self.spatial(random.Random(3), Quiet())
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
        for over, banned in (({"fullscreen": True}, set(KINDS) - {"idle"}), ({"meeting": True}, set(KINDS)),
                             ({"activity": "switching"}, set(KINDS)),
                             ({"typing": True}, {"short_walk", "climb_window_top"})):
            with self.subTest(over=over):
                sp = self.spatial(random.Random(3))
                if "meeting" in over:  # user_now's meeting comes with the server's situation()
                    self.user_now(sp, meeting=True)
                else:
                    self.s.update(over)
                for _ in range(720):
                    self.now += 5.0
                    sp.poll()
                    self.assertFalse({b["type"] for b in sp.running() if b["trigger"]["source"] == "tick"} & banned)

    def test_she_may_sit_down_where_she_is_while_the_user_types(self):
        sp = self.spatial(random.Random(3))
        self.s.update(typing=True)
        sits = set()
        for _ in range(720):
            self.now += 5.0
            sp.poll()
            sits |= {b["behavior_id"] for b in sp.running() if b["type"] == "sit" and b["trigger"]["source"] == "tick"}
        self.assertTrue(sits)

    def test_night_absence_is_a_rest_and_no_routine(self):
        sp = self.spatial(random.Random(3))
        self.user_now(sp, presence="afk", presence_s=200.0)
        self.now = local(23, 30)
        self.s.update(activity="away", idle_s=200.0)
        for _ in range(120):
            self.now += 5.0
            sp.poll()
        self.assertEqual([(b["type"], b["trigger"]["event"]) for b in sp.running()], [("sit", "rest")])


if __name__ == "__main__":
    unittest.main()
