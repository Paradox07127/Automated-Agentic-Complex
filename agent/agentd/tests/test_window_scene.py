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


if __name__ == "__main__":
    unittest.main()
