"""Desktop-window play decided in agentd (observation/window_scene.py, POST /behavior/window_scene): depth from her own
walk past a window side, the turn back short of deep, peek, push, the full-cover give-way by the renderer's answer, the
partial-cover give-way, the seat a window covers and the climb candidate, each on a fake clock."""
import random
import unittest

import support

from character.routine import Routine  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from observation import spatial, window_scene  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402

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

    def test_a_started_give_way_that_never_clears_her_comes_in_front_at_the_cap(self):
        self.cover(COVER, steps=4)
        self.answer("started")
        cap = 0.35 + window_scene.GIVE_WAY_WAIT
        self.assertEqual(self.post(cap - 0.05, scene([COVER, REAR]))["why"], "full_cover_give_way")
        self.assertEqual(self.post(cap, scene([COVER, REAR]))["why"], "full_cover_front")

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


class SeqTest(WindowSceneCase):
    def test_an_older_seq_is_stale_until_the_companion_restarts(self):
        post = self.sp.window_scene.post
        self.assertIsNotNone(post(10**12, None, "a"))
        self.assertIsNone(post(5, None, "a"))
        self.assertEqual(post(5, None, "b")["seq"], 5, "a restarted Companion's seq starts over")
        self.assertIsNone(post(4, None, "b"))


class DepthTest(WindowSceneCase):
    def test_walking_toward_a_side_sets_the_depth_before_she_crosses_it(self):
        replies = self.walk_in([REAR], 0.0, 240, -1)
        self.assertEqual([(r["why"], r["mask"]) for r in replies], [("rest", []), ("behind", []), ("behind", [500])],
                         "within reach of its side she is behind it before any of her overlaps it")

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


    def test_a_walk_that_crosses_a_side_between_two_samples_takes_her_behind_it(self):
        self.post(0.0, scene([REAR], body=at(165)))  # out of reach of its left side at x 240
        crossed = self.post(0.1, scene([REAR], body=at(245)))
        self.assertEqual((crossed["why"], crossed["mask"]), ("behind", [500]))

    def test_standing_beside_a_window_she_did_not_cross_leaves_her_in_front(self):
        self.post(-0.1, scene([REAR], body=at(140)))
        self.post(0.0, scene([REAR], body=at(180)))
        stood = self.post(0.1, scene([REAR], body=at(180)))
        raised = self.post(0.2, scene([window(640, 0, 0, 260, 800), REAR], body=at(180)))
        self.assertEqual([(r["why"], r["mask"]) for r in (stood, raised)], [("rest", []), ("rest", [])])

    def test_a_resize_that_moves_her_middle_line_toward_a_side_is_no_walk(self):
        scaled = lambda middle, s: {"x": middle - 50 * s, "y": 350, "w": 100 * s, "h": 300 * s}  # noqa: E731
        self.post(-0.1, scene([REAR], body=at(180)))
        self.post(0.0, scene([REAR], body=at(180)))
        grown = self.post(0.1, scene([REAR], body=scaled(195, 1.25)))  # 角色大小 125%: 15 pt toward its left side
        self.assertEqual((grown["why"], grown["mask"]), ("rest", []), "her size changed, she did not walk")
        walked = self.post(0.2, scene([REAR], body=scaled(215, 1.25)))
        self.assertEqual((walked["why"], walked["mask"]), ("behind", [500]), "a walk at her new size still counts")
        out = [self.post(0.3, scene([REAR], body=scaled(160, 1.25))), self.post(0.4, scene([REAR], body=scaled(100, 1.25)))]
        self.assertEqual([(r["why"], r["mask"]) for r in out], [("rest", []), ("rest", [])], "walking out clears it")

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
        self.walk_in([REAR], 0.0, 240, -1)
        self.assertEqual(self.post(0.1, scene([REAR]))["mask"], [500], "she walked behind it in full framing")
        self.switches(bust_framing=True)
        bust = [self.post(0.2 + n * 0.1, scene([REAR])) for n in range(3)]
        self.assertEqual([(r["why"], r["mask"]) for r in bust], [("rest", [])] * 3, "she cannot walk out in bust")


class PlayTest(WindowSceneCase):
    def test_support_y_down_and_interrupt(self):
        self.post(0, scene([REAR], y_down=True))
        d = self.post(0.4, scene([REAR], y_down=True))
        self.assertEqual(d["pose"]["rim"], {"x": 0.1333, "y": 0.68})
        self.assertNotIn("rim", self.post(0.5, scene([REAR], window_drag=True))["pose"])
        self.typing(True)
        self.post(0.6, scene([REAR]))
        self.assertEqual(self.post(1, scene([REAR]))["pose"]["push"], 0)

    def test_she_peeks_and_gestures_through_a_drag_while_the_user_types(self):
        w = upper(200)
        self.walk_in([w], 0.0, 200, 1)
        self.typing(True)
        self.assertEqual(self.post(0.28, scene([w]))["pose"]["peek"], 0.5)
        self.assertTrue(self.post(0.5, scene([w], her="dragging"))["drag_gesture"])

    def test_her_peek_turns_out_and_back_but_each_turn_traces_once_while_she_stays(self):
        w, traced = upper(200), []
        self.sp.trace_window = lambda attrs: traced.append(attrs["why"])
        self.walk_in([w], 0.0, 200, 1)
        self.assertEqual(traced[-1:], ["behind"])
        traced.clear()
        whys = [self.post(n * 0.1, scene([w]))["why"] for n in range(1, 601)]
        self.assertGreaterEqual(sum(a != b for a, b in zip(whys, whys[1:])), 10, "she leans out and back the whole minute")
        self.assertEqual(traced, ["peek"])
        self.post(60.1, scene([]))
        self.walk_in([w], 61.0, 200, 1)
        self.post(61.5, scene([w]))
        self.assertEqual(traced, ["peek", "rest", "behind", "peek"], "leaving and coming back are traced as they happen")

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

    def test_body_action_reaches_the_window_scene(self):
        got = []
        self.server.spatial.window_scene.body_action = lambda *report: got.append(report)
        action = {"at_ms": 1, "kind": "give_way", "phase": "refused", "behavior_id": None, "window_id": 640,
                  "reason": "walking", "from_x": None, "to_x": None}
        self.assertEqual(self.request("POST", "/behavior/body_action", action), (204, None))
        self.assertEqual(got, [("give_way", "refused", 640, "walking")])


if __name__ == "__main__":
    unittest.main()
