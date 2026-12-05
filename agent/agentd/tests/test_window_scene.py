"""Desktop-window play decided in agentd (observation/window_scene.py, POST /behavior/window_scene): depth, peek, push,
the full-cover give-way within FULL_LIMIT, the partial-cover give-way, the seat a window covers and the climb candidate,
each on a fake clock."""
import random
import time
import unittest

import support

import c1  # noqa: E402
from character.routine import Routine  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from observation import spatial, window_scene  # noqa: E402
from observation.spatial import Spatial  # noqa: E402
from observation.window_scene import climb_reach  # noqa: E402
from sessions.registry import Registry  # noqa: E402
from test_server import EVENTS, HOOK, UI  # noqa: E402

BODY = {"x": 150, "y": 350, "w": 100, "h": 300}  # y up: her feet at 350


def situation(**over):
    return {"fullscreen": False, "user_speaking": False, "speaking": False, "voicing": False, "line_id": None,
            "typing": False, "session": None, "state": "idle", "related": [], "window_id": 101,
            "activity": "editing_code", "idle_s": 1.0, **over}


def window(wid, x, y, w, h, order=0, changed=None, generation=1, display=1, edges=None):
    if edges is None:
        edges = [{"side": "top", "segments": [[x, x + w]]}, {"side": "left", "segments": [[y, y + h]]},
                 {"side": "right", "segments": [[y, y + h]]}]
    return {"window_id": wid, "generation": generation, "display_id": display, "order": order,
            "frame": {"x": x, "y": y, "w": w, "h": h}, "edges": edges, "changed": changed}


def scene(windows, her="free", body=BODY, front=None, window_drag=False, play=True, attached_visible=None, display=1,
          y_down=False):
    return {"display_id": display, "y_down": y_down, "play": play, "body": dict(body), "visual": dict(body), "her": her,
            "attached_visible": attached_visible, "window_drag": window_drag, "front": front, "windows": windows}


COVER = window(640, 100, 0, 200, 800)  # over all of her, no side within her reach, its left side 1.66 widths' walk away
FAR = window(640, 0, 0, 800, 800)  # over all of her, its nearest clear spot 2.66 widths' walk away
SIDE = window(640, 0, 0, 250, 800)  # over all of her, its right side at her right edge


class WindowSceneCase(unittest.TestCase):
    def setUp(self):
        self.now, self.s = 0.0, situation()
        self.registry = Registry(epoch=7)
        rng = random.Random(3)
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: self.now,
                          monotonic=lambda: self.now, rng=rng,
                          recovery_delay=0, routine=Routine(rng=rng))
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

    def cover(self, w, start=0.0, steps=11, **kw):
        """Nothing near her, then `w` new over her at `start` and the same read every 0.1 s: the replies by step."""
        self.post(start - 1, scene([], **kw))
        replies = [self.post(start, scene([{**w, "changed": "new"}], **kw))]
        for n in range(1, steps):
            replies.append(self.post(start + n * 0.1, scene([w], **kw)))
        return replies


class FullCoverTest(WindowSceneCase):
    def test_full_cover_roam_sends_covered_at_dwell_and_front_by_one_second(self):
        replies = self.cover(COVER)
        for n in (0, 1, 2):
            self.assertEqual((replies[n]["why"], replies[n]["mask"], replies[n]["covered"], replies[n]["recheck_s"]),
                             ("full_cover_wait", [640], None, window_scene.FULL_RECHECK), n)
        for n in range(3, 10):
            self.assertEqual((replies[n]["why"], replies[n]["mask"], replies[n]["covered"]["window_id"]),
                             ("full_cover_give_way", [640], 640), n)
            self.assertIsNotNone(replies[n]["recheck_s"])
        self.assertEqual((replies[10]["why"], replies[10]["mask"], replies[10]["covered"]["window_id"]),
                         ("full_cover_front", [], 640))
        later = self.post(1.5, scene([COVER]))
        self.assertEqual((later["mask"], later["covered"]["window_id"]), ([], 640),
                         "in front of it she walks on until it no longer overlaps her")
        raised = self.post(2.0, scene([{**COVER, "changed": "raised"}]))
        self.assertEqual(raised["mask"], [], "a window she came in front of keeps her in front of it")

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
        self.switches(stay_in_place=True, reduce_motion=True)
        replies = self.cover(SIDE)
        self.assertEqual((replies[3]["why"], replies[3]["mask"]), ("full_cover_front", []))

    def test_full_cover_while_typing_still_gives_way(self):
        self.typing(True)
        replies = self.cover(COVER)
        self.assertEqual((replies[3]["why"], replies[3]["covered"]["window_id"]), ("full_cover_give_way", 640))
        self.assertEqual(replies[10]["why"], "full_cover_front")

    def test_non_front_window_full_cover_gives_way(self):
        front = {"window_id": 700, "generation": 1, "fraction": 0.0}
        replies = self.cover(COVER, front=front)
        self.assertEqual(replies[3]["covered"]["window_id"], 640)

    def test_timer_pauses_during_her_drag_and_window_drag(self):
        self.post(-1, scene([]))
        self.post(0.0, scene([{**COVER, "changed": "new"}], window_drag=True))
        for at in (0.25, 0.5):
            self.assertEqual(self.post(at, scene([COVER], window_drag=True))["why"], "full_cover_wait")
        self.assertEqual(self.post(0.7, scene([COVER]))["covered"], None, "0.2 s after the window's release")
        self.assertEqual(self.post(0.85, scene([COVER]))["covered"]["window_id"], 640)
        dragged = self.post(1.0, scene([COVER], her="dragging"))
        self.assertEqual((dragged["mask"], dragged["covered"], dragged["drag_gesture"]), ([], None, True))
        dropped = self.post(3.0, scene([COVER], her="dropped"))
        self.assertEqual((dropped["mask"], dropped["covered"], dropped["why"]), ([], None, "front"))
        self.assertEqual(self.post(5.0, scene([COVER]))["mask"], [], "dropped on a window she stands in front of it")

    def test_attached_full_cover_ends_the_seat(self):
        self.sp.director.routine = Routine(rng=random.Random(3))
        self.sp.capabilities = {"climb_window_top": None}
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
        self.assertEqual([(i["behavior_id"], i["reason"]) for i in cancels], [(climb["behavior_id"], spatial.SEAT_COVERED)])
        self.assertEqual(c1.check_message(cancels[0]), [])
        self.assertFalse(self.sp.running())
        self.post(start + 0.5, scene([], her="attached", attached_visible=0.0))
        self.assertEqual(len([i for i in self.registry.intents if i["event"] == "behavior_cancel"]), 1, "once")


    def test_timers_run_on_the_monotonic_clock(self):
        wall = [5000.0]
        rng = random.Random(3)
        self.sp = Spatial(lambda: dict(self.s), self.registry.publish_event, lambda: 1, 7, clock=lambda: wall[0],
                          monotonic=lambda: self.now, rng=rng, routine=Routine(rng=rng))
        self.post(-1, scene([]))
        self.post(0.0, scene([{**COVER, "changed": "new"}]))
        wall[0] -= 3600  # the wall clock steps back mid-cover
        self.assertEqual(self.post(0.5, scene([COVER]))["why"], "full_cover_give_way")
        self.assertEqual(self.post(1.0, scene([COVER]))["why"], "full_cover_front")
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

    def test_partial_cover_waits_for_typing(self):
        self.typing(True)
        self.assertTrue(all(r["covered"] is None for r in self.partial()))

    def test_partial_cover_stays_off_in_stay_mode(self):
        self.switches(stay_in_place=True)
        self.assertTrue(all(r["covered"] is None for r in self.partial()))


class PlayTest(WindowSceneCase):
    def test_peek_after_contact(self):
        for reduce in (False, True):
            with self.subTest(reduce_motion=reduce):
                self.setUp()
                self.switches(reduce_motion=reduce)
                w = window(640, 0, 0, 200, 800)  # its right side at her middle
                self.post(-1, scene([]))
                first = self.post(0.0, scene([{**w, "changed": "new"}]))
                self.assertEqual((first["mask"], first["why"]), ([640], "behind"))
                before = self.post(0.27, scene([w]))
                self.assertEqual(before["pose"]["peek"], 0)
                if not reduce:
                    self.assertAlmostEqual(before["recheck_s"], 0.01)
                self.assertEqual(self.post(0.28, scene([w]))["pose"]["peek"], 0 if reduce else 0.5)

    def test_a_window_that_does_not_reach_her_middle_line_brings_no_peek(self):
        for right, peek in ((170, 0), (230, 0.73)):  # her middle line is x 200
            with self.subTest(right=right):
                self.setUp()
                w = window(640, 0, 0, right, 800)
                self.post(-1, scene([]))
                self.post(0.0, scene([{**w, "changed": "new"}]))
                self.assertEqual(self.post(0.5, scene([w]))["pose"]["peek"], peek)

    def peeks(self, frames, start=0.0, step=0.1):
        """Nothing near her, then each of `frames` (window, or None for none) in turn every `step` s: the peek values."""
        self.post(start - 1, scene([]))
        out = []
        for n, w in enumerate(frames):
            windows = [] if w is None else [{**w, "changed": "new"} if n == 0 else w]
            out.append(self.post(start + n * step, scene(windows))["pose"]["peek"])
        return out

    def test_the_peek_leans_by_how_far_the_window_reaches_past_her_middle_line(self):
        for right, lean in ((200, 0.5), (232.5, 0.75), (245, 0.85)):  # her middle line is x 200, her width 100
            with self.subTest(right=right):
                self.setUp()
                self.assertEqual(self.peeks([window(640, 0, 0, right, 800)] * 4)[-1], lean)

    def test_a_peek_holds_through_a_short_loss_and_a_small_step_back(self):
        past, shy, off = window(640, 0, 0, 205, 800), window(640, 0, 0, 195, 800), window(640, 0, 0, 185, 800)
        values = self.peeks([past] * 4 + [shy] * 3 + [off] * 4 + [off] * 3 + [past] * 4 + [None] * 2)
        self.assertEqual([bool(v) for v in values[:7]], [False] * 3 + [True] * 4,
                         "her middle line 5 pt past the edge keeps a started peek")
        self.assertEqual([bool(v) for v in values[7:14]], [True] * 4 + [False] * 3, "a lost contact keeps it PEEK_KEEP")
        self.assertEqual([bool(v) for v in values[14:]], [False] * 3 + [True] + [False] * 2,
                         "a new contact waits PEEK_AFTER; no window, no peek")

    def test_a_peek_rests_and_comes_again(self):
        w = window(640, 0, 0, 220, 800)
        values = self.peeks([w] * 200)
        on = [n for n in range(1, 200) if values[n] and not values[n - 1]]
        off = [n for n in range(1, 200) if not values[n] and values[n - 1]]
        self.assertEqual(on[0], 3)
        self.assertTrue(on[0] + 20 <= off[0] <= on[0] + 41, (on, off))
        self.assertTrue(off[0] + 30 <= on[1] <= off[0] + 61, (on, off))

    def test_no_peek_while_she_gives_way(self):
        w = window(640, 0, 0, 220, 800)
        front = {"window_id": 640, "generation": 1, "fraction": 0.7}
        self.post(-1, scene([]))
        replies = [self.post(n * 0.1, scene([{**w, "changed": "new"} if n == 0 else w], front=front)) for n in range(8)]
        first = next(n for n, r in enumerate(replies) if r["covered"] is not None)
        self.assertEqual([r["pose"]["peek"] for r in replies[first:]], [0] * (len(replies) - first),
                         "nor after the one covered of a partial give-way, from the window she gives way to")

    def test_each_change_of_why_is_traced_once(self):
        written = []
        self.sp.lane.emit = lambda kind, trace_id, causation_id=None, attrs=None: written.append((kind, attrs)) or "e"
        self.peeks([window(640, 0, 0, 220, 800)] * 5)
        decided = [a for k, a in written if k == "window.decided"]
        self.assertEqual([a["why"] for a in decided], ["rest", "behind", "peek"])
        self.assertEqual(decided[-1], {"why": "peek", "peek": 0.65, "push": 0, "covered": None, "mask": [640]})

    def test_a_drop_beside_a_window_short_of_her_middle_line_still_braces(self):
        self.switches(window_push=True)
        w = window(640, 0, 0, 180, 800)  # its right side 20 pt left of her middle line
        self.post(-1, scene([w]))
        dropped = self.post(0.0, scene([w], her="dropped"))
        self.assertEqual(dropped["push"]["direction"], -1)
        self.assertEqual(self.post(0.2, scene([w]))["why"], "brace")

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
                admitted = push and not stay and not reduce and not typing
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
        surface = lambda wid, x, order, changed=None: window(wid, x, 50, 300, 400, order, changed, display=2, edges=edges)  # noqa: E731
        rear, first = surface(1, -950, 2), surface(2, -400, 0)
        on = lambda ws, **kw: scene(ws, body=body, display=2, **kw)  # noqa: E731
        # within FULL_DWELL: each of these windows covers all of her
        self.assertEqual(self.post(0, on([first, rear]))["mask"], [])
        self.assertEqual(self.post(0.1, on([surface(2, -1100, 0, "moved"), rear]))["mask"], [2])
        reordered = [surface(3, -940, 0, "new"), surface(2, -1100, 1), rear]
        self.assertEqual(self.post(0.2, on(reordered))["mask"], [3, 2])
        self.post(0.3, on(reordered, her="dragging"))
        self.post(0.4, on(reordered, her="dropped"))
        self.assertEqual(self.post(0.5, on([{**w, "changed": None} for w in reordered]))["mask"], [])
        self.assertEqual(self.post(0.6, on([]))["mask"], [])


class ClimbTest(WindowSceneCase):
    def test_climb_reach_conjunction(self):
        up = {"x": 160, "y": 100, "w": 80, "h": 200}  # feet at 100, centre 200
        down = {"x": 160, "y": 400, "w": 80, "h": 200}  # feet at 600

        def rim(x, y, w, h, side=None, crest=None):
            return window(9, x, y, w, h, edges=[{"side": "top", "segments": crest or [[x, x + w]]},
                                                {"side": "left", "segments": side or [[y, y + h]]}])
        cases = [  # (body, window, y_down, display, admitted)
            (up, rim(200, 0, 600, 400), False, 1, True),
            (up, rim(200, 0, 600, 600), False, 1, True),  # rise 2.5 h
            (up, rim(200, 0, 600, 601), False, 1, False),
            ({**up, "x": 260}, rim(200, 0, 600, 400), False, 1, True),  # centre 0.5 h from the rim
            ({**up, "x": 261}, rim(200, 0, 600, 400), False, 1, False),
            (up, rim(200, 180, 600, 320), False, 1, True),  # feet 0.4 h below its bottom
            (up, rim(200, 190, 600, 310), False, 1, False),  # the old Electron gate admitted this; the core refused it
            (up, rim(200, 0, 600, 400), False, 2, False),
            (up, rim(200, 0, 600, 400, crest=[[700, 800]]), False, 1, False),
            (up, rim(200, 0, 600, 400, side=[[300, 400]]), False, 1, False),
            (down, rim(200, 300, 600, 400), True, 1, True),
            (down, rim(200, 300, 600, 220), True, 1, True),  # feet 0.4 h below its bottom, y down
            (down, rim(200, 300, 600, 210), True, 1, False),
            (down, rim(200, 100, 600, 600), True, 1, True),  # rise 2.5 h
            (down, rim(200, 99, 600, 601), True, 1, False),
        ]
        for n, (body, w, y_down, display, admitted) in enumerate(cases):
            with self.subTest(case=n):
                self.assertEqual(climb_reach(body, w, y_down, display), admitted)

    def test_give_way_suppresses_climb_on_that_window_for_ten_minutes(self):
        body = {"x": 160, "y": 100, "w": 80, "h": 200}
        reach = window(640, 200, 0, 600, 400)
        over = window(640, 100, 0, 200, 400)
        self.post(1, scene([], body=body))
        self.post(2, scene([{**over, "changed": "new"}], body=body))
        self.assertEqual(self.post(2.31, scene([over], body=body))["why"], "full_cover_give_way")
        self.post(2.4, scene([{**reach, "changed": "moved"}], body=body))
        self.assertIsNone(self.sp.director._window_climb)
        self.post(2.4 + window_scene.NO_CLIMB_AFTER_GIVE_WAY, scene([reach], body=body))
        self.assertEqual(self.sp.director._window_climb[0], (640, 1))

    def test_a_reachable_window_she_stands_behind_is_the_climb_hint(self):
        body = {"x": 160, "y": 100, "w": 80, "h": 200}
        reach = window(640, 200, 0, 600, 400)
        self.post(1, scene([], body=body))
        self.post(2, scene([{**reach, "changed": "new"}], body=body))
        self.assertEqual(self.sp.director._window_climb[0], (640, 1))
        self.switches(stay_in_place=True)
        self.post(3, scene([reach], body=body))
        self.assertIsNone(self.sp.director._window_climb)
        self.switches()
        self.post(4, scene([reach], body=body, window_drag=True))
        self.assertIsNone(self.sp.director._window_climb)
        self.post(5, None)
        self.assertIsNone(self.sp.director._window_climb)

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
        bad_window = lambda **over: {**good, "windows": [{**good["windows"][0], **over}]}  # noqa: E731
        posted = lambda **over: {"session": "a", "seq": 7, **over}  # noqa: E731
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
               posted(scene=bad_window(changed="closed")),
               posted(scene=bad_window(edges=[{"side": "bottom", "segments": []}])),
               posted(scene=bad_window(edges=[{"side": "top", "segments": [[0, 1]] * 9}]))]
        for body in bad:
            with self.subTest(body=body):
                self.assertEqual(self.request("POST", "/behavior/window_scene", body), (400, {"error": "invalid_scene"}))
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "a", "seq": 5, "scene": None}),
                         (409, {"error": "stale_seq"}))
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "b", "seq": 5, "scene": None})[0], 200)
        self.assertEqual(self.request("POST", "/behavior/window_scene", {"session": "b", "seq": 8, "scene": None},
                                      token=None)[0], 401)
        self.assertEqual(self.request("POST", "/behavior/window_climb", {"target": None})[0], 404)


if __name__ == "__main__":
    unittest.main()
