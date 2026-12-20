"""Desktop-window play decided in agentd (observation/window_scene.py, POST /behavior/window_scene): depth from her own
walk past a window side, the turn back short of deep, peek, push, the full-cover give-way by the renderer's answer, the
partial-cover give-way, the seat a window covers and the climb candidate, each on a fake clock."""
import random
import time
import unittest

import support

import c1  # noqa: E402
from character.routine import Routine  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
from observation import spatial, window_scene  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402
from test_spatial import Quiet  # noqa: E402
from test_trace_format import sample  # noqa: E402
from traces.trace_format import validate_event  # noqa: E402

BODY = {"x": 150, "y": 350, "w": 100, "h": 300}  # y up: her feet at 350
DAY = 86400.0


def situation(**over):
    return {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "needs_user": False, "related": [], "window_id": 101,
            "activity": "editing_code", "idle_s": 1.0, **over}


def window(wid, x, y, w, h, order=0, generation=1, display=1, edges=None):
    if edges is None:
        edges = [{"side": "top", "segments": [[x, x + w]]}, {"side": "left", "segments": [[y, y + h]]},
                 {"side": "right", "segments": [[y, y + h]]}]
    return {"window_id": wid, "generation": generation, "display_id": display, "order": order,
            "frame": {"x": x, "y": y, "w": w, "h": h}, "edges": edges}


def scene(windows, her="free", body=BODY, front=None, window_drag=False, play=True, attached_visible=None, display=1,
          y_down=False, pointed=()):
    return {"display_id": display, "y_down": y_down, "play": play, "body": dict(body), "visual": dict(body), "her": her,
            "attached_visible": attached_visible, "window_drag": window_drag, "front": front, "windows": windows,
            "pointed": list(pointed)}


COVER = window(640, 100, 0, 200, 800)  # over all of her, no side within her reach, its left side 1.66 widths' walk away
FAR = window(640, 0, 0, 800, 800)  # over all of her, its nearest clear spot 2.66 widths' walk away
SIDE = window(640, 0, 0, 250, 800)  # over all of her, its right side at her right edge
REAR = window(500, 240, 0, 600, 800, order=1)  # its left side 10 pt into her at BODY
REAR_UNDER = {**REAR, "edges": [e for e in REAR["edges"] if e["side"] != "left"]}  # its left side under a window over her


def at(middle):
    """BODY with her middle line at x `middle`."""
    return {**BODY, "x": middle - BODY["w"] / 2}


def upper(right):
    """A window over the upper half of her at BODY, its right side at x `right`."""
    return window(640, 0, 500, right, 300)


class WindowSceneCase(unittest.TestCase):
    def setUp(self):
        self.now, self.s = 0.0, situation()
        self.registry = Registry(epoch=7)
        rng = random.Random(3)
        # The wall clock a day ahead of the fake one: the routine reads its local hour, and Windows' localtime refuses a negative time.
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: DAY + self.now,
                          monotonic=lambda: self.now, rng=rng,
                          routine=Routine(rng=rng))
        self.sp.begin()
        self.seq = 0

    def switches(self, **over):
        self.sp.set_switches({**spatial.DEFAULT_SWITCHES, **over})

    def typing(self, on):
        self.s["typing"] = on
        self.sp.poll()

    def post(self, at, s):
        self.now, self.seq = at, self.seq + 1
        reply = self.sp.window_scene.post(self.seq, s, "companion")
        self.assertEqual(reply["seq"], self.seq)
        return reply

    def walk_in(self, windows, start, edge, sign, **kw):
        """She walks toward the window side at x `edge` from its `sign` side (1: right of it): out of its reach at
        start - 0.2, within it at start - 0.1, at BODY at `start`; the three replies."""
        return [self.post(start - 0.2, scene(windows, body=at(edge + sign * 100), **kw)),
                self.post(start - 0.1, scene(windows, body=at(edge + sign * 60), **kw)),
                self.post(start, scene(windows, **kw))]

    def over(self, w, start=0.0, steps=11, **kw):
        """`w` raised over her in front of REAR at `start` and the same read every 0.1 s: the replies by step."""
        replies = [self.post(start, scene([w, REAR_UNDER], **kw))]
        for n in range(1, steps):
            replies.append(self.post(start + n * 0.1, scene([w, REAR_UNDER], **kw)))
        return replies

    def cover(self, w, start=0.0, steps=11, **kw):
        """She walks a short way behind REAR, then `w` covers all of her: the replies by step."""
        self.walk_in([REAR], start - 1, 240, -1, **kw)
        return self.over(w, start, steps, **kw)

    def answer(self, phase, at=0.35, window_id=640, kind="give_way"):
        """The renderer reports a body action at `at`."""
        self.now = at
        self.sp.window_scene.body_action(kind, phase, window_id, None)


class FullCoverTest(WindowSceneCase):
    def test_full_cover_sends_covered_at_dwell_and_with_no_answer_front_at_full_limit(self):
        replies = self.cover(COVER)
        for n in (0, 1, 2):
            self.assertEqual((replies[n]["why"], replies[n]["mask"], replies[n]["covered"], replies[n]["recheck_s"]),
                             ("full_cover_wait", [640, 500], None, window_scene.FULL_RECHECK), n)
        for n in range(3, 10):
            self.assertEqual((replies[n]["why"], replies[n]["mask"], replies[n]["covered"]["window_id"]),
                             ("full_cover_give_way", [640, 500], 640), n)
            self.assertIsNotNone(replies[n]["recheck_s"])
        self.assertEqual((replies[10]["why"], replies[10]["mask"], replies[10]["covered"]["window_id"]),
                         ("full_cover_front", [], 640))
        later = self.post(1.5, scene([COVER, REAR]))
        self.assertEqual((later["mask"], later["covered"]["window_id"]), ([], 640),
                         "in front of it she walks on until it no longer overlaps her")
        raised = self.post(2.0, scene([COVER, REAR]))
        self.assertEqual(raised["mask"], [], "in front of every window")

    def test_a_window_that_appears_over_her_does_not_take_her_behind_it(self):
        self.post(-1, scene([]))
        replies = [self.post(n * 0.1, scene([COVER])) for n in range(12)]
        self.assertEqual([(r["why"], r["mask"], r["covered"]) for r in replies], [("rest", [], None)] * 12)

    def test_a_started_give_way_keeps_her_behind_until_she_is_visible(self):
        replies = self.cover(COVER, steps=4)
        self.assertEqual(replies[3]["covered"]["window_id"], 640)
        self.answer("started")
        for at_s in (0.5, 1.0, 1.5, 2.0):
            reply = self.post(at_s, scene([COVER, REAR]))
            self.assertEqual((reply["why"], reply["mask"], reply["covered"]["window_id"]),
                             ("full_cover_give_way", [640, 500], 640), at_s)
            self.assertIsNotNone(reply["recheck_s"])
        out = self.post(2.2, scene([COVER, REAR], body=at(40)))
        self.assertEqual((out["why"], out["mask"], out["covered"]), ("rest", [], None), "walked clear of both")

    def test_a_refused_or_ended_give_way_brings_her_in_front_at_once(self):
        for phases in (["refused"], ["started", "ended"]):
            with self.subTest(phases=phases):
                self.setUp()
                self.cover(COVER, steps=4)
                self.answer("refused", window_id=700)
                self.answer("refused", kind="turn")
                self.assertEqual(self.post(0.4, scene([COVER, REAR]))["why"], "full_cover_give_way",
                                 "another window's or another kind's report is no answer")
                for phase in phases:
                    self.answer(phase, at=0.45)
                reply = self.post(0.5, scene([COVER, REAR]))
                self.assertEqual((reply["why"], reply["mask"], reply["covered"]["window_id"]),
                                 ("full_cover_front", [], 640))

    def test_a_give_way_that_relocates_her_to_a_peek_answers_the_cover(self):
        self.cover(COVER, steps=4)
        self.answer("started", kind="peek")
        reply = self.post(1.01, scene([COVER, REAR]))
        self.assertEqual((reply["why"], reply["covered"]["window_id"]), ("full_cover_give_way", 640))

    def test_a_give_way_she_turned_back_into_stays_asked_for_while_the_window_covers_her_fully(self):
        self.walk_in([REAR], 0.0, 240, -1)
        deep = self.post(0.1, scene([REAR], body=at(270)))
        self.assertEqual((deep["why"], deep["covered"]["window_id"]), ("deep_give_way", 500))
        full = self.post(0.2, scene([REAR], body=at(345)))  # all of her behind it before her walk stops
        self.assertEqual((full["why"], full["covered"] and full["covered"]["window_id"]), ("full_cover_wait", 500))

    def test_a_turn_back_the_renderer_refuses_brings_her_in_front_and_offers_no_climb(self):
        self.walk_in([REAR], 0.0, 240, -1)
        self.post(0.1, scene([REAR], body=at(270)))  # 0.8 of her behind it
        self.answer("refused", at=0.15, window_id=500)
        for at_s in (31.0, 601.0):
            reply = self.post(at_s, scene([REAR], body=at(270)))
            self.assertEqual((reply["why"], reply["mask"]), ("full_cover_front", []) if at_s == 31.0
                             else ("rest", []), at_s)
            self.assertIsNone(self.sp.director._window_climb, at_s)

    def test_a_cover_the_window_scene_asks_the_renderer_to_give_way_to_is_the_director_s_give_way(self):
        self.assertEqual(self.cover(COVER, steps=4)[3]["covered"]["window_id"], 640)
        self.sp.poll()
        self.assertEqual(self.sp.director.level, "give_way")

    def test_a_started_give_way_that_never_clears_her_comes_in_front_at_the_cap(self):
        self.cover(COVER, steps=4)
        self.answer("started")
        cap = 0.35 + window_scene.GIVE_WAY_WAIT
        self.assertEqual(self.post(cap - 0.05, scene([COVER, REAR]))["why"], "full_cover_give_way")
        self.assertEqual(self.post(cap, scene([COVER, REAR]))["why"], "full_cover_front")

    def test_a_give_way_the_renderer_never_answers_ends_by_its_wait(self):
        self.cover(COVER)  # sent at 0.3, in front at FULL_LIMIT
        end = 0.3 + window_scene.GIVE_WAY_WAIT
        waiting = self.post(1.5, scene([COVER, REAR]))
        self.assertEqual((waiting["covered"]["window_id"], waiting["recheck_s"]), (640, round(end - 1.5, 3)))
        for at_s in (end + 0.01, 600.0):
            reply = self.post(at_s, scene([COVER, REAR]))
            self.assertEqual((reply["mask"], reply["covered"]), ([], None), at_s)
            self.sp.poll()
            self.assertFalse(self.sp.window_scene.covering(), at_s)
            self.assertNotEqual(self.sp.director.level, "give_way", at_s)

    def test_a_turn_back_the_renderer_never_answers_ends_by_its_wait(self):
        self.walk_in([REAR], 0.0, 240, -1)
        deep = self.post(0.1, scene([REAR], body=at(270)))
        self.assertEqual((deep["why"], deep["covered"]["window_id"], deep["recheck_s"]),
                         ("deep_give_way", 500, window_scene.GIVE_WAY_WAIT))
        for at_s in (0.11 + window_scene.GIVE_WAY_WAIT, 600.0):
            reply = self.post(at_s, scene([REAR], body=at(270)))
            self.assertEqual((reply["mask"], reply["covered"]), ([], None), at_s)
            self.sp.poll()
            self.assertNotEqual(self.sp.director.level, "give_way", at_s)

    def test_a_give_way_refused_while_she_is_busy_brings_her_in_front_by_the_full_limit_still_asked(self):
        for reason in ("busy", "walking"):
            with self.subTest(reason=reason):
                self.setUp()
                self.cover(COVER, steps=4)
                self.now = 0.35
                self.sp.window_scene.body_action("give_way", "refused", 640, reason)
                for at_s in (0.5, window_scene.FULL_LIMIT - 0.05):
                    reply = self.post(at_s, scene([COVER, REAR]))
                    self.assertEqual((reply["why"], reply["mask"], reply["covered"]["window_id"]),
                                     ("full_cover_give_way", [640, 500], 640), f"behind, still asked at {at_s}")
                reply = self.post(window_scene.FULL_LIMIT, scene([COVER, REAR]))
                self.assertEqual((reply["why"], reply["mask"], reply["covered"]["window_id"]),
                                 ("full_cover_front", [], 640), "in front, the give-way still asked for")
                self.answer("started", at=1.5)
                reply = self.post(1.6, scene([COVER, REAR]))
                self.assertEqual((reply["mask"], reply["covered"]["window_id"]), ([], 640))

    def test_a_give_way_refused_while_she_is_busy_that_never_starts_ends_by_its_wait(self):
        self.cover(COVER, steps=4)
        self.now = 0.35
        self.sp.window_scene.body_action("give_way", "refused", 640, "walking")
        self.assertEqual(self.post(window_scene.FULL_LIMIT, scene([COVER, REAR]))["why"], "full_cover_front")
        end = 0.35 + window_scene.GIVE_WAY_WAIT
        self.assertEqual(self.post(end - 0.05, scene([COVER, REAR]))["covered"]["window_id"], 640)
        self.assertIsNone(self.post(end, scene([COVER, REAR]))["covered"])

    def test_a_full_cover_far_from_a_clear_spot_brings_her_in_front_at_dwell(self):
        replies = self.cover(FAR)
        self.assertEqual(replies[2]["why"], "full_cover_wait")
        self.assertEqual((replies[3]["why"], replies[3]["mask"], replies[3]["covered"]), ("full_cover_front", [], None))
        self.assertTrue(all(r["covered"] is None for r in replies))

    def test_full_cover_stay_peeks_when_a_side_is_in_reach_else_front(self):
        for mode in ({"stay_in_place": True}, {"stay_in_place": True, "bust_framing": True}):
            with self.subTest(mode=mode):
                self.setUp()
                self.switches(**mode)
                replies = self.cover(SIDE)
                self.assertEqual((replies[3]["why"], replies[3]["pose"]["peek"]), ("full_cover_peek", 0.88))
                self.assertEqual((replies[10]["why"], replies[10]["mask"]), ("full_cover_front", []))
                self.assertTrue(all(r["covered"] is None for r in replies))
                self.setUp()
                self.switches(**mode)
                replies = self.cover(COVER)
                self.assertEqual((replies[3]["why"], replies[3]["mask"], replies[3]["pose"]["peek"]),
                                 ("full_cover_front", [], 0))
                self.assertTrue(all(r["covered"] is None for r in replies))

    def test_reduce_motion_skips_the_lean_in_stay(self):
        self.switches(stay_in_place=True)
        self.walk_in([REAR], -1, 240, -1)
        self.switches(stay_in_place=True, reduce_motion=True)
        replies = self.over(SIDE)
        self.assertEqual((replies[3]["why"], replies[3]["mask"]), ("full_cover_front", []))

    def test_full_cover_while_typing_still_gives_way(self):
        self.walk_in([REAR], -1, 240, -1)
        self.typing(True)
        replies = self.over(COVER)
        self.assertEqual((replies[3]["why"], replies[3]["covered"]["window_id"]), ("full_cover_give_way", 640))
        self.assertEqual(replies[10]["why"], "full_cover_front")

    def test_non_front_window_full_cover_gives_way(self):
        front = {"window_id": 700, "generation": 1, "fraction": 0.0}
        replies = self.cover(COVER, front=front)
        self.assertEqual(replies[3]["covered"]["window_id"], 640)

    def test_timer_pauses_during_her_drag_and_window_drag(self):
        self.walk_in([REAR], -1, 240, -1)
        self.post(0.0, scene([COVER, REAR], window_drag=True))
        for at_s in (0.25, 0.5):
            self.assertEqual(self.post(at_s, scene([COVER, REAR], window_drag=True))["why"], "full_cover_wait")
        self.assertEqual(self.post(0.7, scene([COVER, REAR]))["covered"], None, "0.2 s after the window's release")
        self.assertEqual(self.post(0.85, scene([COVER, REAR]))["covered"]["window_id"], 640)
        dragged = self.post(1.0, scene([COVER, REAR], her="dragging"))
        self.assertEqual((dragged["mask"], dragged["covered"], dragged["drag_gesture"]), ([], None, True))
        dropped = self.post(3.0, scene([COVER, REAR], her="dropped"))
        self.assertEqual((dropped["mask"], dropped["covered"], dropped["why"]), ([], None, "front"))
        self.assertEqual(self.post(5.0, scene([COVER, REAR]))["mask"], [], "dropped on a window she stands in front of it")

    def test_attached_full_cover_ends_the_seat(self):
        self.sp.director.routine = Quiet()  # her routine starts nothing of its own
        self.sp.capabilities = {"climb_window_top": None}
        tops = [{"window_id": 202, "generation": 1, "sit": False, "climb": True, "why": None}]
        self.sp.body_state.update({"rev": 1, "at_ms": 1, "holder": None, "blocks": [], "places": {
            "floor_seat": True, "window_tops": tops, "edges": [],
            "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}})
        self.sp.window_climb({"window_id": 202, "generation": 1})
        for _ in range(2):
            self.now += 1
            self.sp.poll()
        climb, = self.sp.running()
        self.assertEqual(climb["type"], "climb_window_top")
        start = self.now
        for n in range(3):
            reply = self.post(start + n * 0.1, scene([], her="attached", attached_visible=0.0))
            self.assertEqual(reply["why"], "full_cover_wait")
        self.assertEqual(self.post(start + 0.31, scene([], her="attached", attached_visible=0.0))["why"], "seat_covered")
        cancels = [i for i in self.registry.intents if i["event"] == "behavior_cancel"]
        self.assertEqual([(i["behavior_id"], i["reason"]) for i in cancels], [(climb["behavior_id"], "covered")])
        self.assertEqual(c1.check_message(cancels[0]), [])
        self.assertFalse(self.sp.running())
        self.post(start + 0.5, scene([], her="attached", attached_visible=0.0))
        self.assertEqual(len([i for i in self.registry.intents if i["event"] == "behavior_cancel"]), 1, "once")


    def test_timers_run_on_the_monotonic_clock(self):
        wall = [5000.0]
        rng = random.Random(3)
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: wall[0],
                          monotonic=lambda: self.now, rng=rng, routine=Routine(rng=rng))
        self.cover(COVER, steps=1)
        wall[0] -= 3600  # the wall clock steps back mid-cover
        self.assertEqual(self.post(0.5, scene([COVER, REAR]))["why"], "full_cover_give_way")
        self.assertEqual(self.post(1.0, scene([COVER, REAR]))["why"], "full_cover_front")
        self.assertIs(Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7,
                              routine=Routine()).window_scene.clock,
                      time.monotonic)


class SeqTest(WindowSceneCase):
    def test_an_older_seq_is_stale_until_the_companion_restarts(self):
        post = self.sp.window_scene.post
        self.assertIsNotNone(post(10**12, None, "a"))
        self.assertIsNone(post(5, None, "a"))
        self.assertEqual(post(5, None, "b")["seq"], 5, "a restarted Companion's seq starts over")
        self.assertIsNone(post(4, None, "b"))


class PartialCoverTest(WindowSceneCase):
    def partial(self):
        w = window(640, 0, 0, 200, 800)  # half of her
        front = {"window_id": 640, "generation": 1, "fraction": 0.5}
        return [self.post(n * 0.1, scene([w], play=False, front=front)) for n in range(6)]

    def test_partial_cover_gives_way_after_dwell(self):
        replies = self.partial()
        self.assertEqual([r["covered"] and r["covered"]["window_id"] for r in replies], [None, None, None, 640, 640, 640])
        self.assertEqual(replies[3]["why"], "partial_give_way")
        self.assertEqual(replies[0]["recheck_s"], window_scene.PARTIAL_DWELL)

    def test_a_partial_give_way_the_renderer_refused_ended_or_never_answered_is_over_until_the_window_changes(self):
        front = {"window_id": 640, "generation": 1, "fraction": 0.5}
        for phase in ("refused", "ended", None):
            with self.subTest(phase=phase):
                self.setUp()
                self.assertEqual(self.partial()[-1]["covered"]["window_id"], 640)
                if phase is not None:
                    self.answer(phase, at=0.55)
                for at_s in (0.6 if phase else 0.31 + window_scene.GIVE_WAY_WAIT, 600.0):
                    reply = self.post(at_s, scene([window(640, 0, 0, 200, 800)], play=False, front=front))
                    self.assertEqual(reply["covered"], None, at_s)
                    self.sp.poll()
                    self.assertNotEqual(self.sp.director.level, "give_way", at_s)
                moved = self.post(601.0, scene([window(640, 10, 0, 200, 800)], play=False, front=front))
                self.assertEqual(moved["covered"]["window_id"], 640, "a window that moved is asked again")

    def test_partial_cover_waits_for_typing(self):
        self.typing(True)
        self.assertTrue(all(r["covered"] is None for r in self.partial()))

    def test_partial_cover_stays_off_in_stay_mode(self):
        self.switches(stay_in_place=True)
        self.assertTrue(all(r["covered"] is None for r in self.partial()))


class DepthTest(WindowSceneCase):
    def test_walking_toward_a_side_sets_the_depth_before_she_crosses_it(self):
        replies = self.walk_in([REAR], 0.0, 240, -1)
        self.assertEqual([(r["why"], r["mask"]) for r in replies], [("rest", []), ("behind", []), ("behind", [500])],
                         "within reach of its side she is behind it before any of her overlaps it")

    def test_no_depth_from_the_front_app_a_quiet_moment_or_a_walk_away(self):
        front = {"window_id": 500, "generation": 1, "fraction": 0.0}
        for case in (None, "front", "reduce_motion", "typing", "away"):
            with self.subTest(case=case):
                self.setUp()
                self.switches(reduce_motion=case == "reduce_motion")
                self.typing(case == "typing")
                if case == "away":
                    replies = [self.post(0.0, scene([REAR])), self.post(0.1, scene([REAR], body=at(180)))]
                else:
                    replies = self.walk_in([REAR], 0.0, 240, -1, front=front if case == "front" else None)
                self.assertEqual(replies[-1]["mask"], [500] if case is None else [])

    def test_she_turns_back_short_of_deep_and_walking_out_clears_the_depth(self):
        self.walk_in([REAR], 0.0, 240, -1)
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


    def test_a_turn_back_or_a_full_cover_stops_her_walk_once(self):
        stops = []
        self.sp.end_walk_for_cover = lambda: stops.append(self.now)
        self.walk_in([REAR], 0.0, 240, -1)
        self.post(0.1, scene([REAR], body=at(270)))  # 0.8 of her behind it
        self.post(0.2, scene([REAR], body=at(260)))
        self.assertEqual([round(t, 2) for t in stops], [0.1], "the renderer starts no give-way while she walks")
        self.setUp()
        stops = []
        self.sp.end_walk_for_cover = lambda: stops.append(self.now)
        self.cover(COVER)
        self.assertEqual([round(t, 2) for t in stops], [0.3])

    def test_a_walk_that_crosses_a_side_between_two_samples_takes_her_behind_it(self):
        self.post(0.0, scene([REAR], body=at(165)))  # out of reach of its left side at x 240
        crossed = self.post(0.1, scene([REAR], body=at(245)))
        self.assertEqual((crossed["why"], crossed["mask"]), ("behind", [500]))

    def test_her_standing_sway_is_no_walk_toward_a_side(self):
        for n in range(3):
            self.post(n * 0.1, scene([REAR], body=at(185)))
        swayed = self.post(0.3, scene([REAR], body=at(187)))
        self.assertEqual((swayed["why"], swayed["mask"], swayed["push"]), ("support", [], None))
        step = self.post(0.4, scene([REAR], body=at(195)))
        self.assertEqual((step["why"], step["mask"]), ("behind", [500]), "small steps toward it add up")

    def test_a_window_she_turned_back_from_stays_held_while_she_is_out_of_its_reach(self):
        self.walk_in([REAR], 0.0, 240, -1)
        self.post(0.1, scene([REAR], body=at(270)))  # 0.8 of her behind it
        self.post(0.2, scene([REAR], body=at(130)))
        self.post(5.0, scene([], body=at(0)))  # out of reach: the scene leaves it out
        back = self.walk_in([REAR], 6.0, 240, -1)
        self.assertEqual([(r["why"], r["mask"]) for r in back], [("rest", [])] * 3)

    def test_standing_beside_a_window_she_did_not_cross_leaves_her_in_front(self):
        self.post(-0.1, scene([REAR], body=at(140)))
        self.post(0.0, scene([REAR], body=at(180)))
        stood = self.post(0.1, scene([REAR], body=at(180)))
        raised = self.post(0.2, scene([window(640, 0, 0, 260, 800), REAR], body=at(180)))
        self.assertEqual([(r["why"], r["mask"]) for r in (stood, raised)], [("rest", []), ("rest", [])])


class PlayTest(WindowSceneCase):
    def test_support_without_pushing_and_release(self):
        for sign, w in ((-1, upper(150)), (1, REAR)):
            self.switches(window_push=False, stay_in_place=True)
            self.post(0, scene([]))
            self.assertEqual(self.post(0, scene([w]))["pose"]["push"], 0)
            d = self.post(0.4, scene([w]))
            self.assertEqual((d["why"], d["pose"]["push"], d["mask"], d["push"]), ("support", sign, [], None))
            self.assertAlmostEqual(d["pose"]["rim"]["y"], 0.68)
            self.assertEqual(self.post(3, scene([w]))["pose"]["push"], 0)
            self.assertEqual(self.post(4, scene([w]))["pose"]["push"], 0)
            self.assertNotIn("rim", self.post(5, scene([]))["pose"])

    def test_support_y_down_and_interrupt(self):
        self.post(0, scene([REAR], y_down=True))
        d = self.post(0.4, scene([REAR], y_down=True))
        self.assertEqual(d["pose"]["rim"], {"x": 0.1333, "y": 0.68})
        self.assertNotIn("rim", self.post(0.5, scene([REAR], window_drag=True))["pose"])
        self.typing(True)
        self.post(0.6, scene([REAR]))
        self.assertEqual(self.post(1, scene([REAR]))["pose"]["push"], 0)

    def test_peek_after_contact(self):
        for reduce in (False, True):
            with self.subTest(reduce_motion=reduce):
                self.setUp()
                w = upper(200)  # its right side at her middle
                first = self.walk_in([w], 0.0, 200, 1)[-1]
                self.switches(reduce_motion=reduce)
                self.assertEqual((first["mask"], first["why"]), ([640], "behind"))
                before = self.post(0.27, scene([w]))
                self.assertEqual(before["pose"]["peek"], 0)
                if not reduce:
                    self.assertAlmostEqual(before["recheck_s"], 0.01)
                self.assertEqual(self.post(0.28, scene([w]))["pose"]["peek"], 0 if reduce else 0.5)

    def test_she_peeks_and_gestures_through_a_drag_while_the_user_types(self):
        w = upper(200)
        self.walk_in([w], 0.0, 200, 1)
        self.typing(True)
        self.assertEqual(self.post(0.28, scene([w]))["pose"]["peek"], 0.5)
        self.assertTrue(self.post(0.5, scene([w], her="dragging"))["drag_gesture"])

    def test_a_window_that_does_not_reach_her_middle_line_brings_no_peek(self):
        for right, peek in ((170, 0), (230, 0.73)):  # her middle line is x 200
            with self.subTest(right=right):
                self.setUp()
                w = upper(right)
                self.walk_in([w], 0.0, right, 1)
                self.assertEqual(self.post(0.5, scene([w]))["pose"]["peek"], peek)

    def peeks(self, frames, start=0.0, step=0.1):
        """She walks in past the right side of frames[0], then each of `frames` (window, or None for none) in turn every
        `step` s: the peek values."""
        first = frames[0]["frame"]
        out = [self.walk_in([frames[0]], start, first["x"] + first["w"], 1)[-1]["pose"]["peek"]]
        for n, w in enumerate(frames[1:], 1):
            out.append(self.post(start + n * step, scene([] if w is None else [w]))["pose"]["peek"])
        return out

    def test_the_peek_leans_by_how_far_the_window_reaches_past_her_middle_line(self):
        for right, lean in ((200, 0.5), (232.5, 0.75), (245, 0.85)):  # her middle line is x 200, her width 100
            with self.subTest(right=right):
                self.setUp()
                self.assertEqual(self.peeks([upper(right)] * 4)[-1], lean)

    def test_a_peek_holds_through_a_short_loss_and_a_small_step_back(self):
        past, shy, off = upper(205), upper(195), upper(185)
        values = self.peeks([past] * 4 + [shy] * 3 + [off] * 4 + [off] * 3 + [past] * 4 + [None] * 2)
        self.assertEqual([bool(v) for v in values[:7]], [False] * 3 + [True] * 4,
                         "her middle line 5 pt past the edge keeps a started peek")
        self.assertEqual([bool(v) for v in values[7:14]], [True] * 4 + [False] * 3, "a lost contact keeps it PEEK_KEEP")
        self.assertEqual([bool(v) for v in values[14:]], [False] * 3 + [True] + [False] * 2,
                         "a new contact waits PEEK_AFTER; no window, no peek")

    def test_a_peek_rests_and_comes_again(self):
        w = upper(220)
        values = self.peeks([w] * 200)
        on = [n for n in range(1, 200) if values[n] and not values[n - 1]]
        off = [n for n in range(1, 200) if not values[n] and values[n - 1]]
        self.assertEqual(on[0], 3)
        self.assertTrue(on[0] + 20 <= off[0] <= on[0] + 41, (on, off))
        self.assertTrue(off[0] + 30 <= on[1] <= off[0] + 61, (on, off))

    def test_no_peek_while_she_gives_way(self):
        w = upper(220)
        front = {"window_id": 640, "generation": 1, "fraction": 0.7}  # the user brings its app to the front
        self.walk_in([w], 0.0, 220, 1)
        replies = [self.post(n * 0.1, scene([w], front=front)) for n in range(1, 9)]
        first = next(n for n, r in enumerate(replies) if r["covered"] is not None)
        self.assertEqual([r["pose"]["peek"] for r in replies[first:]], [0] * (len(replies) - first),
                         "nor after the one covered of a partial give-way, from the window she gives way to")

    def test_each_change_of_why_is_traced_once(self):
        written = []
        self.sp.lane.emit = lambda kind, trace_id, causation_id=None, attrs=None: written.append((kind, attrs)) or "e"
        self.peeks([upper(220)] * 5)
        decided = [a for k, a in written if k == "window.decided"]
        self.assertEqual([a["why"] for a in decided], ["rest", "behind", "peek"])
        self.assertEqual(decided[-1], {"why": "peek", "peek": 0.65, "push": 0, "covered": None, "mask": [640]})

    def test_a_traced_brace_pushes_toward_either_side_as_a_valid_event(self):
        base = {k: v for k, v in sample()[16].items() if k != "text"}
        for x, direction in ((0, -1), (220, 1)):  # a window on her left, then one on her right
            with self.subTest(direction=direction):
                self.setUp()
                written = []
                self.sp.lane.emit = lambda kind, trace_id, causation_id=None, attrs=None: written.append((kind, attrs)) or "e"
                self.switches(window_push=True)
                w = window(640, x, 0, 180, 800)
                self.post(-1, scene([w]))
                self.post(0.0, scene([w], her="dropped"))
                self.post(0.2, scene([w]))
                [brace] = [a for k, a in written if k == "window.decided" and a["why"] == "brace"]
                self.assertEqual(brace["push"], direction)
                self.assertEqual(validate_event({**base, "kind": "window.decided", "attrs": brace}), [])

    def test_a_drop_beside_a_window_short_of_her_middle_line_still_braces(self):
        self.switches(window_push=True)
        w = window(640, 0, 0, 180, 800)  # its right side 20 pt left of her middle line
        self.post(-1, scene([w]))
        dropped = self.post(0.0, scene([w], her="dropped"))
        self.assertEqual(dropped["push"]["direction"], -1)
        self.assertEqual(self.post(0.2, scene([w]))["why"], "brace")

    def test_a_drop_beside_a_window_that_does_not_overlap_her_braces_for_the_whole_brace(self):
        self.switches(window_push=True)
        w = window(640, 0, 0, 145, 800)  # its right side 5 pt left of her, 55 pt from her middle line
        self.post(-1, scene([w]))
        self.assertEqual(self.post(0.0, scene([w], her="dropped"))["push"]["direction"], -1)
        self.assertEqual([self.post(t, scene([w]))["why"] for t in (0.1, 0.5)], ["brace", "brace"])

    def test_drop_push_admission(self):
        w = window(640, 0, 0, 250, 800)
        for push, stay, reduce, typing in ((True, False, False, False), (False, False, False, False),
                                           (True, True, False, False), (True, False, True, False),
                                           (True, False, False, True)):
            with self.subTest(push=push, stay=stay, reduce_motion=reduce, typing=typing):
                self.setUp()
                self.switches(window_push=push, stay_in_place=stay, reduce_motion=reduce)
                self.typing(typing)
                self.post(-1, scene([w]))
                dropped = self.post(0.0, scene([w], her="dropped"))
                admitted = push and not stay and not reduce
                self.assertEqual(dropped["push"] and (dropped["push"]["window_id"], dropped["push"]["direction"]),
                                 (640, -1) if admitted else None)
                self.assertEqual(dropped["pose"]["push"], -1 if admitted else 0)
                if admitted:
                    self.assertAlmostEqual(dropped["push"]["hand_y"], 500)
                    braced = self.post(0.2, scene([w]))
                    self.assertEqual((braced["pose"]["push"], braced["why"]), (-1, "brace"))
                    self.assertAlmostEqual(braced["recheck_s"], 0.6)
                    self.assertEqual(self.post(0.8, scene([w]))["pose"]["push"], 0)

    def test_depth_follows_identity(self):
        body = {"x": -900, "y": 100, "w": 90, "h": 220}
        edges = [{"side": "right", "segments": [[50, 450]]}]
        surface = lambda wid, x, order: window(wid, x, 50, 300, 400, order, display=2, edges=edges)  # noqa: E731
        rear, first = surface(1, -950, 2), surface(2, -1100, 0)  # rear covers all of her
        on = lambda ws, middle=-785, **kw: scene(ws, body={**body, "x": middle - 45}, display=2, **kw)  # noqa: E731
        for n, middle in enumerate((-690, -720, -750)):  # toward the right side of `first`, at -800
            self.assertEqual(self.post(n * 0.1, on([first, rear], middle))["mask"], [])
        self.assertEqual(self.post(0.3, on([first, rear]))["mask"], [2], "a third of her behind it")
        # within FULL_DWELL: the new window covers all of her
        reordered = [surface(3, -940, 0), surface(2, -1100, 1), rear]
        self.assertEqual(self.post(0.4, on(reordered))["mask"], [3, 2])
        self.post(0.5, on(reordered, her="dragging"))
        self.post(0.6, on(reordered, her="dropped"))
        self.assertEqual(self.post(0.7, on(reordered))["mask"], [])
        self.assertEqual(self.post(0.8, on([]))["mask"], [])


class ClimbTest(WindowSceneCase):
    def test_the_hint_names_the_window_she_stands_behind_whatever_its_height(self):
        body = {"x": 160, "y": 100, "w": 80, "h": 200}
        tall = window(640, 200, 0, 600, 601)  # its top over 2.5 h above her feet: the body_state's places judge it
        self.post(1.8, scene([tall], body={**body, "x": 60}))
        self.post(1.9, scene([tall], body={**body, "x": 110}))  # within reach of its left side
        self.post(2, scene([tall], body=body))
        self.assertEqual(self.sp.director._window_climb[0], (640, 1))

    def test_a_window_she_gave_way_to_is_no_climb_while_it_stays_put_and_is_one_once_it_moves_or_is_focused(self):
        body = {"x": 160, "y": 100, "w": 80, "h": 200}
        reach = window(640, 200, 0, 600, 400)
        over = window(640, 100, 0, 200, 400)
        for lift in (window(640, 100, 0, 201, 400), "focus"):
            with self.subTest(lift=lift):
                self.setUp()
                self.post(1.8, scene([reach], body={**body, "x": 60}))
                self.post(1.9, scene([reach], body={**body, "x": 110}))  # within reach of its left side
                self.post(2, scene([over], body=body))
                self.assertEqual(self.post(2.31, scene([over], body=body))["why"], "full_cover_give_way")
                self.post(2.4, scene([over], body={**body, "x": 320}))  # she walked clear of it
                for n in range(300):  # back behind its right side, where it stands for five minutes
                    self.post(2.5 + n, scene([over], body={**body, "x": 290}))
                    self.assertIsNone(self.sp.director._window_climb, n)
                if lift == "focus":
                    self.post(303, scene([over], body={**body, "x": 290},
                                         front={"window_id": 640, "generation": 1, "fraction": 0.0}))
                else:
                    self.post(303, scene([lift], body={**body, "x": 290}))
                self.assertEqual(self.sp.director._window_climb[0], (640, 1))

    def test_a_window_she_stands_behind_is_the_climb_hint(self):
        body = {"x": 160, "y": 100, "w": 80, "h": 200}
        reach = window(640, 200, 0, 600, 400)
        self.post(1.8, scene([reach], body={**body, "x": 60}))
        self.post(1.9, scene([reach], body={**body, "x": 110}))  # within reach of its left side
        self.post(2, scene([reach], body=body))
        self.assertEqual(self.sp.director._window_climb[0], (640, 1))
        self.switches(stay_in_place=True)
        self.post(3, scene([reach], body=body))
        self.assertIsNone(self.sp.director._window_climb)
        self.switches()
        self.post(4, scene([reach], body=body, window_drag=True))
        self.assertIsNone(self.sp.director._window_climb)
        self.post(5, None)
        self.assertIsNone(self.sp.director._window_climb)

    def test_a_window_s_state_changes_with_its_exposed_sides(self):
        self.post(0.0, scene([REAR_UNDER]))
        hidden = self.sp.window_scene.state(500)
        self.post(0.1, scene([REAR]))
        self.assertNotEqual(self.sp.window_scene.state(500), hidden)

    def test_switches_reduce_motion_and_window_push_pass_check_switches(self):
        good = {"stay_in_place": False, "sit_window_top": True, "hold_window_edge": True}
        self.assertEqual(c1.check_switches({**good, "reduce_motion": True, "window_push": False}), [])
        self.assertNotEqual(c1.check_switches({**good, "reduce_motion": "on"}), [])


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), HOOK, UI, events_token=EVENTS)
        self.thread = support.serve_in_thread(self.server)
        self.server.spatial.observe = lambda: situation()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)

    request = support.request

    def test_route_validates_scene(self):
        good = scene([window(640, 0, 0, 200, 800)], front={"window_id": 640, "generation": 1, "fraction": 0.5})
        status, reply = self.request("POST", "/behavior/window_scene", {"session": "a", "seq": 5, "scene": good})
        self.assertEqual(status, 200)
        self.assertEqual(set(reply), {"seq", "mask", "pose", "drag_gesture", "covered", "push", "recheck_s", "why"})
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "a", "seq": 6, "scene": None})[0], 200)
        far = [window(700 + n, 2000, 0, 200, 300, order=n + 1) for n in range(4)]
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "a", "seq": 7,
                                                                         "scene": {**good, "pointed": far}})[0], 200)
        bad_window = lambda **over: {**good, "windows": [{**good["windows"][0], **over}]}  # noqa: E731
        posted = lambda **over: {"session": "a", "seq": 8, **over}  # noqa: E731
        unpointed = {k: v for k, v in good.items() if k != "pointed"}
        keyless = {k: v for k, v in far[0].items() if k != "edges"}
        bad = [[], {"seq": 7}, {"seq": 7, "scene": None}, posted(session="", scene=None), posted(session=7, scene=None),
               posted(session="a" * 65, scene=None), posted(seq=-1, scene=None), posted(seq=7.0, scene=None),
               posted(seq=True, scene=None), posted(scene={**good, "extra": 1}), posted(scene={**good, "her": "flying"}),
               posted(scene={**good, "body": {"x": 0, "y": 0, "w": 0, "h": 10}}),
               posted(scene={**good, "visual": {"x": float("inf"), "y": 0, "w": 1, "h": 1}}),
               posted(scene={**good, "body": {"x": 200000, "y": 0, "w": 1, "h": 1}}),
               posted(scene={**good, "front": {"window_id": 640, "generation": 1, "fraction": 1.5}}),
               posted(scene={**good, "attached_visible": -0.1}),
               posted(scene={**good, "windows": [good["windows"][0]] * 17}),
               posted(scene=bad_window(window_id=0)), posted(scene=bad_window(window_id=2**31)),
               posted(scene=bad_window(edges=[{"side": "bottom", "segments": []}])),
               posted(scene=bad_window(edges=[{"side": "top", "segments": [[0, 1]] * 9}])),
               posted(scene=unpointed), posted(scene={**good, "pointed": None}),
               posted(scene={**good, "pointed": far + [window(704, 2000, 0, 200, 300)]}),
               posted(scene={**good, "pointed": [keyless]}), posted(scene={**good, "pointed": [{**far[0], "window_id": 0}]})]
        for body in bad:
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/behavior/window_scene", body), (400, {"error": "invalid_scene"}))
        records = []
        self.server.errors = ErrorLog(records.append)
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "a", "seq": 5, "scene": None}),
                         (409, {"error": "stale_seq"}))
        self.assertEqual(records, [])  # a late request the client gave up on is an expected race
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "b", "seq": 5, "scene": None})[0], 200)
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "b", "seq": 8, "scene": None},
                                      token=None)[0], 401)
        self.assertEqual(self.request("POST", "/behavior/window_climb", {"target": None})[0], 404)

    def test_body_action_reaches_the_window_scene(self):
        got = []
        self.server.spatial.window_scene.body_action = lambda *report: got.append(report)
        action = {"at_ms": 1, "kind": "give_way", "phase": "refused", "behavior_id": None, "window_id": 640,
                  "reason": "walking", "from_x": None, "to_x": None}
        self.assertEqual(self.request("POST", "/behavior/body_action", action), (204, None))
        self.assertEqual(got, [("give_way", "refused", 640, "walking")])


if __name__ == "__main__":
    unittest.main()
