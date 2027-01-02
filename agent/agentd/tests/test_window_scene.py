"""Desktop-window play decided in agentd (observation/window_scene.py, POST /behavior/window_scene): depth from her own
walk past a window side, the turn back short of deep and the full-cover give-way by the renderer's answer, each on a
fake clock."""
import random
import unittest

import support  # noqa: F401  (puts agentd on sys.path)

from character.routine import Routine  # noqa: E402
from observation import spatial  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402

BODY = {"x": 150, "y": 350, "w": 100, "h": 300}  # y up: her feet at 350
DAY = 86400.0


SITUATION = {"sensed": True, "fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
             "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
             "activity": "coding", "failed": False, "idle_s": 1.0}


def window(wid, x, y, w, h, order=0, vx=0):
    edges = [{"side": "top", "segments": [[x, x + w]]}, {"side": "left", "segments": [[y, y + h]]},
             {"side": "right", "segments": [[y, y + h]]}]
    return {"window_id": wid, "generation": 1, "display_id": 1, "order": order,
            "frame": {"x": x, "y": y, "w": w, "h": h}, "edges": edges, "vx": vx}


def scene(windows, body=BODY):
    return {"display_id": 1, "y_down": False, "main_height": 900, "screens": [{"display_id": 1, "frame": {"x": 0, "y": 0, "w": 1440, "h": 900}}],
            "body": dict(body), "visual": dict(body), "her": "free",
            "attached_visible": None, "window_drag": False, "front": None, "windows": windows, "pointed": []}


def foreground(w, fraction):
    front = {k: w[k] for k in ("window_id", "generation", "frame")}
    return {**scene([w]), "front": {**front, "fraction": fraction}}


COVER = window(640, 100, 0, 200, 800)  # over all of her, no side within her reach, its left side 1.66 widths' walk away
REAR = window(500, 240, 0, 600, 800, order=1)  # its left side 10 pt into her at BODY
REAR_UNDER = {**REAR, "edges": [e for e in REAR["edges"] if e["side"] != "left"]}  # its left side under a window over her


def at(middle):
    """BODY with her middle line at x `middle`."""
    return {**BODY, "x": middle - BODY["w"] / 2}


class WindowSceneCase(unittest.TestCase):
    def setUp(self):
        self.now = 0.0
        self.registry = Registry(epoch=7)
        rng = random.Random(3)
        # The wall clock a day ahead of the fake one: the routine reads its local hour, and Windows' localtime refuses a negative time.
        self.sp = Spatial(lambda: dict(SITUATION), self.registry.publish_event, lambda: 1, 7, clock=lambda: DAY + self.now,
                          monotonic=lambda: self.now, rng=rng,
                          routine=Routine(rng=rng))
        self.seq = 0

    def switches(self, **over):
        self.sp.set_switches({**spatial.DEFAULT_SWITCHES, **over})

    def post(self, at, s):
        self.now, self.seq = at, self.seq + 1
        reply = self.sp.window_scene.post(self.seq, s, "companion")
        self.assertEqual(reply["seq"], self.seq)
        return reply

    def walk_in(self, start=0.0):
        """She walks toward REAR's left side: out of its reach at start - 0.2, within it at start - 0.1, at BODY at
        `start`; the three replies."""
        return [self.post(start - 0.2, scene([REAR], body=at(140))), self.post(start - 0.1, scene([REAR], body=at(180))),
                self.post(start, scene([REAR]))]

    def cover(self):
        """She walks a short way behind REAR, then COVER is raised over all of her: the replies every 0.1 s."""
        self.walk_in(-1)
        return [self.post(n * 0.1, scene([COVER, REAR_UNDER])) for n in range(4)]

    def answer(self, phase, at=0.35, window_id=640, kind="give_way"):
        """The renderer reports a body action at `at`."""
        self.now = at
        self.sp.body_action({"kind": kind, "phase": phase, "window_id": window_id, "at_ms": int(1000 * at)})


class FullCoverTest(WindowSceneCase):
    def test_full_cover_respects_peeking_while_staying_in_place(self):
        self.walk_in()
        self.switches(stay_in_place=True, lean_on_edges=False)
        covered = scene([window(500, 145, 0, 600, 800)])
        self.assertEqual(self.post(0.1, covered)["why"], "full_cover_wait")
        reply = self.post(0.45, covered)
        self.assertEqual((reply["pose"]["peek"], reply["why"]), (0, "full_cover_front"))

    def test_a_window_that_appears_over_her_does_not_take_her_behind_it(self):
        self.post(-1, scene([]))
        replies = [self.post(n * 0.1, scene([COVER])) for n in range(12)]
        self.assertEqual([(r["why"], r["mask"], r["covered"]) for r in replies], [("rest", [], None)] * 12)

    def test_a_started_give_way_keeps_her_behind_until_she_is_visible(self):
        replies = self.cover()
        self.assertEqual(replies[3]["covered"]["window_id"], 640)
        self.answer("started")
        for at_s in (0.5, 1.0, 2.0, 4.0):
            reply = self.post(at_s, scene([COVER, REAR]))
            self.assertEqual((reply["why"], reply["mask"], reply["covered"]["window_id"]),
                             ("full_cover_give_way", [640, 500], 640), at_s)
            self.assertIsNotNone(reply["recheck_s"])
        out = self.post(4.2, scene([COVER, REAR], body=at(40)))
        self.assertEqual((out["why"], out["mask"], out["covered"]), ("rest", [], None), "walked clear of both")

    def test_a_refused_or_ended_give_way_brings_her_in_front_at_once(self):
        for phases in (["refused"], ["started", "ended"]):
            with self.subTest(phases=phases):
                self.setUp()
                self.cover()
                self.answer("refused", window_id=700)
                self.answer("refused", kind="turn")
                self.assertEqual(self.post(0.4, scene([COVER, REAR]))["why"], "full_cover_give_way",
                                 "another window's or another kind's report is no answer")
                for phase in phases:
                    self.answer(phase, at=0.45)
                reply = self.post(0.5, scene([COVER, REAR]))
                self.assertEqual((reply["why"], reply["mask"], reply["covered"]["window_id"]),
                                 ("full_cover_front", [], 640))


class SeatedCoverTest(WindowSceneCase):
    def test_a_window_over_her_floor_seat_stays_sent_while_she_stands_up(self):
        front = {**scene([COVER]), "front": {"window_id": 640, "generation": 1, "fraction": 1.0}}
        sent = lambda at_s: (self.post(at_s, front)["covered"] or {}).get("window_id")  # noqa: E731
        self.assertEqual([sent(t) for t in (0.0, 0.4)], [None, 640])
        self.answer("started", at=0.5, kind="give_way_stand")
        self.assertEqual([sent(t) for t in (3.6, 5.4)], [640, 640])
        self.answer("ended", at=5.5, kind="give_way_stand")
        self.assertEqual([sent(t) for t in (8.4, 8.6)], [640, None], "no walk came within 3 s of standing")

    def test_a_covered_manual_window_perch_sends_covered_while_a_c1_window_sit_cancels(self):
        attached = {**scene([COVER]), "her": "attached", "attached_visible": 0.0}
        self.assertEqual(self.post(0.0, attached)["why"], "full_cover_wait")
        reply = self.post(0.35, attached)
        self.assertEqual(reply["why"], "seat_covered")
        self.assertEqual((reply["covered"] or {}).get("window_id"), 640)
        # Stays sent while still attached so Electron does not clear covered before the renderer stands her down.
        self.assertEqual((self.post(0.4, attached)["covered"] or {}).get("window_id"), 640)
        # Once detached onto the floor, covered clears.
        self.assertIsNone(self.post(0.5, scene([COVER]))["covered"])

        # Two front windows splitting her body still pick a front covering window rather than a larger rear seated window.
        self.setUp()
        left_cover = window(641, 100, 350, 100, 300, order=0)
        right_cover = window(642, 200, 350, 100, 300, order=1)
        seated_win = window(500, 100, 350, 200, 200, order=2)
        split = {**scene([left_cover, right_cover, seated_win]), "her": "attached", "attached_visible": 0.0}
        self.post(0.0, split)
        self.assertEqual((self.post(0.35, split)["covered"] or {}).get("window_id"), 641)

        # With an active C1 window sit, end_window_seat cancels the behavior without sending covered.
        self.setUp()
        self.sp.active["sit-1"] = {
            "behavior": {"behavior_id": "sit-1", "type": "sit", "target": {"kind": "window", "window_id": 500}, "trace_id": "t"},
            "spec": {"type": "sit", "target": {"kind": "window", "window_id": 500}},
        }
        self.sp.records["sit-1"] = self.sp.active["sit-1"]
        self.post(0.0, attached)
        reply = self.post(0.35, attached)
        self.assertEqual((reply["why"], reply["covered"]), ("seat_covered", None))
        self.assertNotIn("sit-1", self.sp.active)


class PartialCoverTest(WindowSceneCase):
    def test_a_refusal_or_timeout_only_settles_the_position_requested(self):
        for refused in (True, False):
            with self.subTest(refused=refused):
                self.setUp()
                first = foreground(window(640, 220, 0, 800, 800), 0.3)
                self.post(0, first)
                self.assertEqual(self.post(0.4, first)["why"], "partial_give_way")
                if refused:
                    self.answer("refused", at=0.42)
                moved = foreground(COVER, 1)
                now = 0.5 if refused else 3.5
                self.assertEqual(self.post(now, moved)["why"], "partial_give_way")
                self.assertTrue(self.sp.gives_way())
                self.assertIsNotNone(self.post(now + 2, moved)["covered"])
                self.assertIsNone(self.post(now + 3.1, moved)["covered"])

    def test_a_new_foreground_window_must_enter_and_dwell_on_its_own(self):
        for wid, generation in ((500, 1), (640, 2)):
            with self.subTest(wid=wid, generation=generation):
                self.setUp()
                self.sp._seen = {**SITUATION, "typing": True}
                first = foreground(window(640, 220, 0, 800, 800), 0.3)
                self.post(0, first)
                self.assertIsNone(self.post(0.4, first)["covered"])
                self.sp._seen = SITUATION
                other = {**REAR, "window_id": wid, "generation": generation}
                self.assertIsNone(self.post(0.5, foreground(other, 0.1))["covered"])
                more = foreground({**COVER, "window_id": wid, "generation": generation}, 1)
                self.assertIsNone(self.post(0.6, more)["covered"])
                self.assertEqual(self.post(1, more)["covered"]["window_id"], wid)

    def test_a_standing_her_leaves_a_window_over_a_little_of_her_and_a_seated_one_only_one_over_most_of_her(self):
        # (share of her under the front window, sent as covered while she stands, while she sits)
        for share, standing, seated in ((0.1, False, False), (0.2, True, False), (0.3, True, False), (0.65, True, True)):
            for sits in (False, True):
                with self.subTest(share=share, sits=sits):
                    self.setUp()
                    if sits:
                        self.sp._sit = lambda: {"seat_act": None}
                    front = window(640, 250 - 100 * share, 0, 800, 800)
                    s = {**scene([front]), "front": {"window_id": 640, "generation": 1, "fraction": share}}
                    whys = {self.post(n * 0.1, s)["why"] for n in range(30)}
                    self.assertEqual("partial_give_way" in whys, seated if sits else standing)


class SeqTest(WindowSceneCase):
    def test_a_scene_reset_retires_suppressed_windows(self):
        for restart in (False, True):
            with self.subTest(restart=restart):
                self.setUp()
                for wid in range(1, 251):
                    front = foreground({**COVER, "window_id": wid}, 1)
                    self.post(wid, front)
                    self.assertIsNotNone(self.post(wid + 0.4, front)["covered"])
                    self.answer("refused", at=wid + 0.42, window_id=wid)
                    self.assertIsNone(self.post(wid + 0.5, front)["covered"])
                    self.post(wid + 0.6, scene([]))
                if restart:
                    self.sp.window_scene.post(1, scene([]), "restarted")
                else:
                    self.post(251, None)
                self.assertEqual((len(self.sp.window_scene._windows), len(self.sp.window_scene._left_alone)), (0, 0))

    def test_a_window_out_of_reach_keeps_its_refusal_until_its_generation_changes(self):
        front = foreground(COVER, 1)
        self.post(0, front)
        self.post(0.4, front)
        self.answer("refused", at=0.42)
        self.post(0.5, front)
        away = {**scene([], at(600)), "front": {**front["front"], "fraction": 0}}
        self.post(1, away)
        self.post(1.4, away)
        self.post(2, front)
        self.assertIsNone(self.post(2.4, front)["covered"])
        self.post(3, {**away, "front": {**away["front"], "generation": 2}})
        self.assertIsNone(self.sp.window_state(640)[0])

    def test_an_older_seq_is_stale_until_the_companion_restarts(self):
        post = self.sp.window_scene.post
        self.assertIsNotNone(post(10**12, None, "a"))
        self.assertIsNone(post(5, None, "a"))
        self.assertEqual(post(5, None, "b")["seq"], 5, "a restarted Companion's seq starts over")
        self.assertIsNone(post(4, None, "b"))


class DepthTest(WindowSceneCase):
    def test_closing_the_window_she_was_dropped_on_keeps_her_in_front(self):
        self.switches(stay_in_place=True)
        raised = window(640, 200, 0, 600, 800)
        self.post(0, {**scene([REAR]), "her": "dropped"})
        self.post(0.1, scene([raised, REAR]))
        self.assertEqual(self.post(0.2, scene([raised]))["mask"], [])

    def test_walking_toward_a_side_sets_the_depth_before_she_crosses_it(self):
        replies = self.walk_in()
        self.assertEqual([(r["why"], r["mask"]) for r in replies], [("rest", []), ("behind", []), ("behind", [500])],
                         "within reach of its side she is behind it before any of her overlaps it")

    def test_she_turns_back_short_of_deep_and_walking_out_clears_the_depth(self):
        self.walk_in()
        half = self.post(0.1, scene([REAR], body=at(240)))
        self.assertEqual((half["why"], half["mask"], half["covered"]), ("behind", [500], None))
        deep = self.post(0.2, scene([REAR], body=at(270)))  # 0.8 of her behind it
        self.assertEqual((deep["why"], deep["mask"], deep["covered"]["window_id"]), ("deep_give_way", [500], 500))
        back = self.post(0.3, scene([REAR], body=at(230)))
        self.assertEqual((back["why"], back["covered"]["window_id"]), ("deep_give_way", 500), "until she is out")
        beside = self.post(0.4, scene([REAR], body=at(180)))
        self.assertEqual((beside["why"], beside["mask"], beside["covered"]), ("rest", [], None), "out of it, walking away")
        out = self.post(0.5, scene([REAR], body=at(130)))
        self.assertEqual((out["why"], out["mask"]), ("rest", []))
        raised = self.post(0.6, scene([window(640, 0, 0, 260, 800), REAR], body=at(130)))
        self.assertEqual((raised["why"], raised["mask"]), ("rest", []), "in front of every window again")
        again = [self.post(0.7, scene([REAR], body=at(140))), self.post(0.8, scene([REAR], body=at(180)))]
        self.assertEqual([r["why"] for r in again], ["rest", "rest"], "not behind a window she turned back from")

    def test_in_bust_framing_no_window_keeps_her_behind_it(self):
        zoomed = lambda middle, s: {"x": middle - 50 * s, "y": 350, "w": 100 * s, "h": 300 * s}  # noqa: E731
        self.switches(bust_framing=True)
        self.post(-0.1, scene([REAR], body=at(180)))
        self.post(0.0, scene([REAR], body=at(180)))
        # 缩放 to 130% toward its left side, then a shift at that size: she does not walk in bust
        for n, (middle, s) in enumerate(((190, 1.15), (205, 1.3), (225, 1.3))):
            reply = self.post(0.1 * (n + 1), scene([REAR], body=zoomed(middle, s)))
            self.assertEqual((reply["why"], reply["mask"]), ("rest", []), (middle, s))
        self.setUp()
        self.walk_in()
        self.assertEqual(self.post(0.1, scene([REAR]))["mask"], [500], "she walked behind it in full framing")
        self.switches(bust_framing=True)
        bust = [self.post(0.2 + n * 0.1, scene([REAR])) for n in range(3)]
        self.assertEqual([(r["why"], r["mask"]) for r in bust], [("rest", [])] * 3, "she cannot walk out in bust")


class WalkTest(WindowSceneCase):
    def body_state(self, holder, rev=None, at_ms=1):
        blocks = ["body_locked:give_way"] if holder == "give_way" else []
        self.sp.body_report({"rev": self.seq + 100 if rev is None else rev, "at_ms": at_ms, "holder": holder,
                             "user_dances": False, "blocks": blocks, "places": {
            "floor_seat": True, "window_tops": [],
            "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}})

    def test_a_terminal_answer_frees_facing_and_wakes_motion_before_the_next_scene(self):
        for phase in ("refused", "ended"):
            with self.subTest(phase=phase):
                self.setUp()
                self.sp.set_capabilities("aster", {"face": True})
                self.body_state(None)
                front = foreground(COVER, 1)
                self.post(0, front)
                self.post(0.4, front)
                if phase == "ended":
                    self.answer("started", at=0.41)
                self.assertIsNone(self.sp.glance_turn(SITUATION, 30))
                self.sp._motion_wake.clear()
                self.answer(phase, at=0.42)
                self.now = 1.5
                self.assertIsNotNone(self.sp.glance_turn(SITUATION, 30))
                self.assertTrue(self.sp._motion_wake.is_set())
                self.assertIsNone(self.post(2.4, front)["covered"])

    def test_no_other_window_sends_her_away_before_the_walk_out_from_under_one_ended(self):
        self.walk_in(-1)
        under, moved = window(500, 180, 0, 2000, 800, order=1), window(500, 248, 0, 2000, 800, order=1)
        beside = window(700, 100, 600, 80, 800)
        both = lambda behind: {**foreground(beside, 0.3), "windows": [beside, behind]}  # noqa: E731
        self.post(-0.9, scene([under]))
        self.assertEqual(self.post(-0.5, both(under))["covered"]["window_id"], 500)
        self.answer("started", window_id=500, at=-0.4)
        self.body_state("give_way", 1)
        for t in (-0.3, 0, 0.3, 0.6):
            self.assertEqual(self.post(t, both(under))["covered"]["window_id"], 500)
        self.assertEqual([self.post(t, both(moved))["covered"] for t in (0.7, 0.8, 1.2)], [None] * 3)
        self.body_state(None, 2, 900)
        self.assertEqual(self.post(1.7, both(moved))["covered"]["window_id"], 700)

    def test_a_cover_too_wide_to_walk_out_of_ends_the_walk_it_came_over(self):
        self.walk_in(-1)
        under = window(500, 180, 0, 2000, 800, order=1)
        for t in (-0.9, -0.5, -0.4):
            self.post(t, scene([under]))
        self.answer("started", window_id=500, at=-0.3)
        wide = scene([window(640, -700, 0, 2000, 800), under])
        replies = [self.post(t, wide) for t in (0, 0.1, 0.2, 0.3, 0.4, 0.5)]
        ended = next(i for i, r in enumerate(replies) if r["why"] == "full_cover_front")
        self.assertEqual([r["covered"] for r in replies[ended:]], [None] * len(replies[ended:]), "and she is not sent off again")

    def test_another_body_takes_over_none_of_the_walks_and_refusals_of_the_one_before(self):
        front = foreground(COVER, 1)
        for phase in (None, "refused"):
            with self.subTest(phase=phase):
                self.setUp()
                self.post(0, front)
                self.assertIsNotNone(self.post(0.4, front)["covered"])
                if phase:
                    self.answer(phase, at=0.42)
                    self.assertIsNone(self.post(2.4, front)["covered"])
                self.sp.window_scene.reset()
                self.assertFalse(self.sp.window_scene.covering())
                self.post(3, front)
                self.assertIsNotNone(self.post(3.4, front)["covered"])

    def test_a_free_body_after_a_peek_walk_recovers_a_lost_end(self):
        self.cover()
        self.answer("started", kind="peek")
        self.body_state("give_way", 1, 400)
        self.body_state(None, 2, 900)
        self.assertEqual(self.post(1, scene([COVER, REAR]))["why"], "full_cover_front")
        self.assertFalse(self.sp.gives_way())

    def test_a_free_body_recovers_a_give_way_when_only_its_start_arrived(self):
        for reconnect in (False, True):
            with self.subTest(reconnect=reconnect):
                self.setUp()
                self.cover()
                self.body_state(None, 7, 300)
                self.answer("started")
                if reconnect:
                    self.sp.body_report(None)
                self.sp._motion_wake.clear()
                self.body_state(None, 1 if reconnect else 9, 1700)
                self.assertFalse(self.sp.gives_way())
                self.assertTrue(self.sp._motion_wake.is_set())
                self.assertEqual(self.post(2, scene([COVER, REAR]))["why"], "full_cover_front")

    def test_a_give_way_the_user_s_play_cut_is_over_once_the_play_is(self):
        self.cover()
        self.answer("started")
        for rev, holder in enumerate(("give_way", "user", "user"), 1):
            self.body_state(holder, rev, 400 + 100 * rev)
        self.assertTrue(self.sp.gives_way())
        self.body_state(None, 4, 900)
        self.assertFalse(self.sp.gives_way())

    def test_a_lost_end_needs_this_give_way_then_a_free_body(self):
        self.cover()
        self.body_state("give_way", 1, 100)
        self.answer("started")
        self.body_state(None, 2, 400)
        self.assertEqual(self.post(4, scene([COVER, REAR]))["mask"], [640, 500], "the previous walk does not count")
        self.answer("started", at=4.1)
        self.body_state("give_way", 4, 4500)
        self.body_state(None, 3, 4800)
        self.body_state(None, 5, 4200)
        self.assertEqual(self.post(8, scene([COVER, REAR]))["mask"], [640, 500], "a stale report cannot end it")
        self.body_state(None, 6, 8100)
        self.assertEqual(self.post(8.2, scene([COVER, REAR]))["mask"], [], "she came free behind the window")

    def test_a_window_she_walks_behind_never_ends_her_walk_and_she_comes_out_after_it(self):
        self.body_state("walk")
        self.walk_in()
        for n, middle in enumerate(range(200, 360, 20)):
            reply = self.post(0.4 * (n + 1), scene([REAR], body=at(middle)))
            self.assertEqual((reply["mask"], reply["covered"]), ([500], None))
        self.body_state(None)
        whys = [self.post(3.3 + 0.1 * n, scene([REAR], body=at(340)))["why"] for n in range(8)]
        self.assertTrue({"deep_give_way", "full_cover_give_way"} & set(whys), whys)
        self.assertEqual([m for m in self.registry.intents_since(0) if m.get("event") == "behavior_cancel"], [])

    def test_a_window_she_passes_as_she_gives_way_is_judged_where_her_walk_ends(self):
        """Two windows that fill two displays side by side, the front one on the right; she stands at the seam."""
        front, other = window(241, 0, 0, 1920, 1000), window(83, -1920, 0, 1861, 1000, order=1)
        width, middle, goal = 269, -40.0, -40.0
        asked, last = [], None  # (the window asked for, whether she walks then)
        self.body_state(None, at_ms=1)
        for n in range(300):
            at_s = n / 10
            if middle != goal:
                middle = max(goal, middle - 40)
                if middle == goal:
                    self.answer("ended", at=at_s, window_id=241)
                    self.body_state(None, at_ms=int(1000 * at_s))
            left = middle - width / 2
            s = scene([front, other], {"x": left, "y": 350, "w": width, "h": 600})
            share = min(max(left + width, 0), width) / width
            s["front"] = {"window_id": 241, "generation": 1, "frame": front["frame"], "fraction": share}
            covered = self.post(at_s, s)["covered"]
            wid = covered and covered["window_id"]
            if wid not in (None, last):
                asked.append((wid, middle != goal))
                if wid == 241:  # nowhere clear of both: to the screen's edge
                    goal = -1784.0
                    self.answer("started", at=at_s, window_id=241)
                    self.body_state("give_way", at_ms=int(1000 * at_s))
                else:
                    self.answer("refused", at=at_s, window_id=wid)
            last = wid
        self.assertEqual(asked, [(241, False), (83, False)])

    def stays(self, middle, start=0.4, seconds=60, holder=lambda t: None):
        """Whether she leans at each 0.1 s of a stay at `middle` beside or behind REAR."""
        leans, had = [], "unset"
        for n in range(round(seconds * 10)):
            if holder(n / 10) != had:
                had = holder(n / 10)
                self.body_state(had)
            leans.append(self.post(start + n / 10, scene([REAR], body=at(middle)))["pose"]["peek"] != 0)
        return leans

    def test_beside_a_window_she_does_not_lean(self):
        self.assertNotIn(True, self.stays(215))

    def test_only_a_started_peek_outlasts_contact(self):
        self.walk_in()
        inside, outside = scene([REAR], at(241)), scene([REAR], at(221))
        self.post(0.1, inside)
        self.assertEqual(self.post(0.4, outside)["pose"]["peek"], 0)
        self.assertEqual(self.post(0.5, inside)["pose"]["peek"], 0)
        self.assertNotEqual(self.post(0.8, inside)["pose"]["peek"], 0)
        self.assertNotEqual(self.post(1.1, outside)["pose"]["peek"], 0)

    def test_behind_a_window_she_leans_out_once_until_she_comes_out_and_goes_behind_again(self):
        for on in (True, False):
            with self.subTest(on=on):
                self.setUp()
                self.switches(lean_on_edges=on)
                for start in (0, 100):
                    self.walk_in(start)
                    leans = self.stays(250, start + 0.1)
                    self.assertEqual(sum(b and not a for a, b in zip([False] + leans, leans)), int(on))
                    self.assertTrue(20 <= sum(leans) <= 41 if on else not any(leans), sum(leans))
                    self.post(start + 70, scene([REAR], body=at(100)))

    def test_what_else_takes_her_body_ends_the_lean_for_this_stay_and_none_starts_over_it(self):
        self.walk_in()
        leans = self.stays(250, 0.1, holder=lambda t: "agent" if t < 5 or 6 <= t < 7 else None)
        self.assertNotIn(True, leans[:50], "a clip of hers plays")
        self.assertTrue(leans[59])
        self.assertNotIn(True, leans[60:])


class HitTest(WindowSceneCase):
    """BODY is 100 wide at 150..250."""

    def setUp(self):
        super().setUp()
        self.switches(window_push=True)
        self.free()

    def free(self, holder=None):
        self.seq += 1
        self.sp.body_report({"rev": self.seq, "at_ms": 1, "holder": holder, "blocks": [], "user_dances": False})

    def hit(self, at_s, x, vx, order=0, width=300, **over):
        return self.post(at_s, {**scene([window(640, x, 300, width, 400, order, vx=vx)]), **over})["hit"]

    def test_a_window_that_comes_at_her_makes_her_dodge_or_stagger_away_from_its_side(self):
        for x, vx, came, fast in ((-240, 600, "left", True), (340, -600, "right", True), (-140, 200, "left", False), (240, -200, "right", False)):
            with self.subTest(x=x, vx=vx):
                self.setUp()
                self.assertEqual(self.hit(0, x, vx), {"window_id": 640, "from": came, "fast": fast})

    def test_a_slow_one_one_that_leaves_one_not_there_yet_or_over_her_middle_and_a_covered_side_do_nothing(self):
        for name, x, vx in (("slow", -140, 80), ("leaves", -140, -600), ("not there yet", -400, 600), ("no touch yet", -170, 200),
                            ("past her middle", -60, 600)):
            with self.subTest(name):
                self.setUp()
                self.assertIsNone(self.hit(0, x, vx))
        hidden = window(640, -140, 300, 300, 400, vx=600)
        hidden["edges"] = [e for e in hidden["edges"] if e["side"] != "right"]
        self.assertIsNone(self.post(1, scene([hidden]))["hit"])
        self.assertIsNone(self.post(2, scene([window(640, -140, 900, 300, 400, vx=600)]))["hit"], "above her head")

    def test_one_reaction_in_some_seconds(self):
        self.assertIsNotNone(self.hit(0, -140, 600))
        self.assertIsNone(self.hit(3, 240, -600))
        self.assertIsNotNone(self.hit(7, 240, -600))

    def test_none_with_the_switch_off_or_while_something_else_goes_on(self):
        def seen(**facts):
            self.sp._seen = {**SITUATION, **facts}

        def stage(name):
            self.sp.stage = lambda: name

        cases = {"switch off": lambda: self.switches(window_push=False), "stays": lambda: self.switches(window_push=True, stay_in_place=True),
                 "bust": lambda: self.switches(window_push=True, bust_framing=True), "typing": lambda: seen(typing=True),
                 "full screen": lambda: seen(fullscreen=True), "she speaks": lambda: seen(speaking=True),
                 "her voice still sounds": lambda: seen(voicing=True), "the user speaks": lambda: seen(user_speaking=True),
                 "a meeting": lambda: setattr(self.sp.director, "calm", True), "hidden": lambda: stage("offstage"), "quiet": lambda: stage("quiet"),
                 "at the table": lambda: self.sp.table([]), "a clip of hers": lambda: self.free("agent"), "a dance": lambda: self.free("user"),
                 "she walks": lambda: self.free("walk"), "a program holds her": lambda: setattr(self.sp, "held", lambda: True)}
        for name, begin in cases.items():
            with self.subTest(name):
                self.setUp()
                begin()
                self.assertIsNone(self.hit(0, -140, 600))
        self.setUp()
        self.assertIsNone(self.hit(0, -140, 600, her="dragging"))

    def test_the_window_she_stands_behind_does_not_hit_her(self):
        self.post(-0.2, scene([REAR], body=at(140)))
        self.post(-0.1, scene([REAR], body=at(180)))
        self.assertEqual(self.post(0, scene([REAR]))["why"], "behind")
        self.assertIsNone(self.post(0.1, scene([{**REAR, "vx": -600}]))["hit"])
