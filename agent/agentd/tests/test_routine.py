"""Her own day: the no-interrupt zone, and what her mood does to it."""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character import routine  # noqa: E402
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
    """How tired she is follows the hour."""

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


MOODS = ("low", "down", "normal", "pleased", "happy", "delighted", "lively", "lazy")


class MoodTest(unittest.TestCase):
    def test_her_mood_leans_the_odds_and_never_takes_an_activity_away(self):
        rng, r, leant = random.Random(5), Routine(), {mood: set() for mood in MOODS}
        kinds = {act.kind for act in routine.ACTS.values()}
        for _ in range(3000):
            now = support.local(19, rng.randrange(24))
            r.needs = {need: rng.random() for need in r.needs}
            r.share = rng.random()
            r._recent.clear()
            r._recent.extend(rng.choices(list(routine.ACTS), k=rng.randrange(routine.RECENT + 1)))
            context = {"activity": rng.choice((None, "other", *routine.MATCH)),
                       **{name: rng.random() < .5 for name in ("working", "seated", "present", "watch", "failed", "guard", "music")}, "likes": {}}
            usual = r._scores(now, kinds, {**context, "mood": "normal"})
            for mood in MOODS:
                scores = r._scores(now, kinds, {**context, "mood": mood})
                self.assertEqual(set(scores), set(usual), (mood, context))
                leant[mood] |= {name for name in scores if scores[name] != usual[name]}
        self.assertEqual({mood for mood, names in leant.items() if not names}, {"normal"})

    def test_what_she_likes_joins_her_mood_within_the_same_bounds(self):
        r, now = Routine(), support.local(19, 15)
        context = {"activity": "other", **dict.fromkeys(("working", "seated", "watch", "failed", "guard", "music"), False), "present": True, "likes": {}}
        kinds = {act.kind for act in routine.ACTS.values()}
        usual = r._scores(now, kinds, {**context, "mood": "normal"})
        for mood, likes, name, factor in (("normal", {"tea": 1.2}, "tea", 1.2), ("low", {"tea": .8}, "tea", 1.35 * .8),
                                          ("low", {"tea": 1.5}, "tea", 1.45), ("lazy", {"walk": .5}, "walk", .65),
                                          ("normal", {"tea": 1.2}, "walk", 1.0)):
            with self.subTest(mood=mood, likes=likes, name=name):
                scores = r._scores(now, kinds, {**context, "mood": mood, "likes": likes})
                self.assertAlmostEqual(scores[name], usual[name] * factor)

    def test_she_takes_up_neither_book_nor_tea_while_she_watches_a_window_with_the_user(self):
        kinds = {act.kind for act in routine.ACTS.values()}
        context = {"activity": "watching", **dict.fromkeys(("working", "seated", "failed", "guard", "music"), False), "present": True,
                   "likes": {}, "mood": "normal"}
        picked = {}
        for watch in (None, {"window_id": 202}):
            r = Routine(rng=random.Random(2))
            r.needs = dict.fromkeys(r.needs, .5)
            picked[watch is not None] = set(r._scores(support.local(19, 15), kinds, {**context, "watch": watch}))
        self.assertEqual(picked[False] - picked[True], {"tea", "read"})


class DayTest(unittest.TestCase):
    def spatial(self, rng):
        self.registry, self.now = Registry(epoch=7), support.local(19, 9)
        self.s = test_spatial.situation(activity="coding", idle_s=1.0)
        return Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                       rng=rng, routine=Routine(rng=rng))

    def test_she_goes_up_on_the_window_she_has_walked_behind_before_she_takes_up_anything_else(self):
        def report(rev, holder, sit, why):
            sp.body_state.update({**test_spatial.BODY, "rev": rev, "holder": holder, "places": {
                **test_spatial.BODY["places"], "window_tops": [{"window_id": 202, "generation": 1, "sit": sit, "why": why}]}})
        for walked in ("asked", "of her own"):
            with self.subTest(walked=walked):
                sp = self.spatial(random.Random(3))
                sp.capabilities = {"sit": True, "short_walk": True, "idle": True}
                sp.director.level = "routine"
                if walked == "of her own":
                    sp.director.routine.take(self.now, "walk", "b-walk")
                    sp.director.routine.needs["boredom"] = .5
                report(1, "walk", False, "busy")
                sp.window_rim({"window_id": 202, "generation": 1})
                self.now += 2
                # Her walk has ended; what the renderer said last is from before.
                sp.director.on_loop(self.now, dict(self.s))
                report(2, None, True, None)
                sp.director.on_loop(self.now, dict(self.s))
                self.assertEqual([(m["type"], m["target"]) for m in self.registry.intents_since(0) if "behavior_id" in m],
                                 [("sit", {"kind": "window", "window_id": 202, "side": None})])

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
