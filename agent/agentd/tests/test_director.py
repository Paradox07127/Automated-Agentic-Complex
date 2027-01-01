"""The Director: what an asked perform waits for while she is seated, how she gets to the place of an act, and when she glances at computer use."""
import collections
import functools
import itertools
import json
from pathlib import Path
import random
import shutil
import sqlite3
import tempfile
import unittest
import unittest.mock

import support  # noqa: F401

from character import director  # noqa: E402
from character.behavior import Behavior  # noqa: E402
from character.guide import LINGER, Guide  # noqa: E402
from character.interactions import PRESETS  # noqa: E402
from character.mood import Mood, Temper  # noqa: E402
from character.routine import Routine  # noqa: E402
from live.commands import Command  # noqa: E402
from live.reactor import Reactor  # noqa: E402
from live_support import Timers  # noqa: E402
from motion.chooser import MotionChooser  # noqa: E402
from observation import spatial  # noqa: E402
from test_guide import FakeClient, FakeTimer, observed  # noqa: E402
from test_motion_chooser import acting_pack, edit, families_pack  # noqa: E402
from test_spatial import BODY, PACK, Prefer, ROUND, SpatialCase, perform, situation  # noqa: E402


class DirectedCase(SpatialCase):
    def setUp(self):
        super().setUp()
        self.spatial.stage = lambda: "normal"

    def directed(self):
        """The Director's activity layer on, its Behavior publishing to the registry."""
        facts = {"focus_state": "idle", "busy_since": None, "tool_since": None, "pending": 0,
                 "presence": "active", "presence_s": 30.0, "focus": False, "own_job": False, "doing": "other",
                 "meeting": False, "fullscreen": False, "typing": False}
        self.spatial.director.facts = lambda: dict(facts)
        self.mood = Mood(lambda: "demo", lambda *_: None, clock=lambda: self.now, rng=random.Random(1))
        self.spatial.director.behavior = Behavior(
            self.registry.set_activity, lambda *_: None, clock=lambda: self.now, routine=self.routine, mood=self.mood)

    def scene(self, scene, seq=1):
        """The shell's window scene, her body its visual too."""
        self.spatial.window_scene.post(seq, {"visual": dict(scene["body"]), "her": "free",
                                             "attached_visible": None, "window_drag": False, "front": None,
                                             "pointed": [], "main_height": 900,
                                             "screens": [{"display_id": 1, "frame": {"x": 0, "y": 0, "w": 1600, "h": 900}}], **scene}, "shell")

    def seat(self):
        """Her routine sits her down on the floor with rising_pack's chooser, and her seat's enter plays."""
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.wear(MotionChooser(rising_pack(root)))
        self.spatial._enter = False  # no entrance
        self.flush()
        self.use(Prefer())
        self.do("quiet_sit")
        [sit] = [m for m in self.sent if m["type"] == "sit"]
        self.assertIsNone(sit["target"])
        self.run_clock(2)
        self.step(0)
        self.assertEqual(self.spatial.posture(), "sit")
        return sit["behavior_id"]


def body(holder=None, rev=1):
    """A renderer's body_state: she can sit on the floor and walks on 1000 points of her screen."""
    return {"rev": rev, "at_ms": rev, "holder": holder, "user_dances": False, "blocks": [],
            "places": {"floor_seat": True, "window_tops": [],
                       "walk": {"left_pt": 0, "right_pt": 1000, "free_left": 100, "free_right": 100}}}


class SeatOffTest(DirectedCase):
    """The user turned off what she does in a seat, which only the renderer knows."""

    def test_a_seat_turned_off_is_asked_for_once_until_the_user_changes_what_she_may_do(self):
        self.wear(MotionChooser(PACK))
        self.routine.choose = functools.partial(Routine.choose, self.routine)
        self.sits_off = True
        for _ in range(40):
            self.step(ROUND)
        asked = collections.Counter((m["trigger"]["event"], json.dumps(m["target"])) for m in self.sent if m["type"] == "sit")
        self.assertGreater(len(asked), 1)
        self.assertEqual(set(asked.values()), {1}, asked)
        clip = min(self.spatial.chooser.pack.rules.keys() - self.spatial.chooser.pack.fixed_clips)
        self.assertEqual(self.spatial.set_action_switches({clip: False}), [])
        self.sits_off, before = False, len(self.sent)
        for _ in range(40):
            self.step(ROUND)
        self.assertIn("sit", [m["type"] for m in self.sent[before:]])


class ComputerUseGlanceTest(DirectedCase):
    """She glances at the window a computer-use call acts on only where she is shown and may read the screen."""

    def setUp(self):
        super().setUp()
        support.enable_plugins(self, "screen_reading")
        frame = {"x": 100, "y": 100, "w": 300, "h": 400}
        windows = [{"window_id": w, "generation": 1, "display_id": d, "order": i, "frame": dict(frame), "edges": []}
                   for i, (w, d) in enumerate(((101, 1), (202, 1), (303, 2)))]
        box = {"x": 380, "y": 600, "w": 60, "h": 160}
        self.scene({"display_id": 1, "y_down": True, "body": box, "windows": windows})

    def test_none_while_hidden_with_screen_reading_off_or_off_her_screen(self):
        def hidden():
            self.spatial.avatar_visible = lambda: False

        def reading_off():
            self.enterContext(unittest.mock.patch.dict("infra.plugins.resolved", screen_reading=False))

        for case, arrange, window_id in (("shown", lambda: None, 202), ("hidden", hidden, 202),
                                         ("reading_off", reading_off, 202),
                                         ("other_display", lambda: None, 303), ("unlisted", lambda: None, 404),
                                         ("not_in_front", lambda: None, None)):
            with self.subTest(case=case):
                self.setUp()
                arrange()
                self.spatial.computer_use("com.apple.Notes", window_id)
                self.flush()
                self.assertEqual([m["type"] for m in self.sent], ["observe"] if case == "shown" else [])


class FocusGlanceTest(DirectedCase):
    def test_more_remarks_leave_idle_needs_and_focus_walks_unchanged(self):
        motions = {}
        for name in ("balanced", "active"):
            self.setUp()
            self.spatial.set_interaction(PRESETS[name])
            self.use(Prefer(fraction=.6))
            for window in (101, 202):
                self.step(window_id=window)
                self.step(director.FOCUS_SETTLE)
            motions[name] = self.routine.needs, [m["type"] for m in self.sent]
        self.assertEqual(motions["active"], motions["balanced"])

    def test_a_new_front_window_far_from_her_gets_one_look_and_a_near_one_none(self):
        body = {"x": 380, "y": 600, "w": 60, "h": 160}
        near = {"window_id": 101, "generation": 1, "display_id": 1, "order": 0, "edges": [],
                "frame": {"x": 300, "y": 500, "w": 300, "h": 400}}
        wide = {**near, "window_id": 202, "frame": {"x": 400, "y": 0, "w": 1200, "h": 900}}
        for case, windows, front, looks in (("near", [near], 101, []), ("wide", [near, wide], 202, [202]),
                                            ("out of reach", [near], 303, [303]), ("offstage", [near, wide], 202, [])):
            with self.subTest(case=case):
                self.setUp()
                if case == "offstage":
                    self.spatial.stage = lambda: "offstage"
                for seq, window_id in enumerate((100, front, front), 1):
                    self.scene({"display_id": 1, "y_down": True, "body": body, "windows": windows,
                                "front": {"window_id": window_id, "generation": 1, "frame": body, "fraction": 0.0}}, seq)
                    self.flush()
                self.assertEqual([m["target"]["window_id"] for m in self.sent if m["type"] == "observe"], looks)
                self.assertEqual(self.spatial.diag()["refused"], {})
                self.step(0.2, window_id=front)
                self.assertEqual(self.cancels(), [], "the attention beat that names it next does not end the look")
                if looks:
                    self.assertValid()


class WatchingTest(DirectedCase):
    """While the user watches a video her eyes stay on its window, below every other look, and leave it with the video."""

    def looks(self):
        return [(m["target"]["window_id"], m["trigger"]["event"]) for m in self.sent if m["type"] == "observe"]

    def test_her_eyes_are_on_the_video_until_it_ends_or_she_speaks(self):
        self.step(1, activity="watching", window_id=101)
        self.step(1, activity="watching", window_id=101)
        self.assertEqual(self.looks(), [(101, "watching")])
        [look] = [m for m in self.sent if m["type"] == "observe"]
        self.assertEqual((look["priority"], look["channels"]), (0, ["eyes", "head"]))
        self.step(1, activity="watching", window_id=101, speaking=True, line_id="l-1")
        self.assertNotIn(look["behavior_id"], self.spatial.active, "her turn has her eyes")
        for _ in range(2):
            self.step(1, activity="watching", window_id=101, speaking=False)
        self.assertEqual(len(self.looks()), 2)
        self.step(1, activity="other", window_id=101)
        self.assertEqual(self.cancels()[-1][:2], (self.sent[-1]["behavior_id"], "expired"))
        self.step(1, activity="other", window_id=101)
        self.assertEqual(len(self.looks()), 2)
        self.assertValid()

    def test_a_film_that_fills_the_screen_has_her_eyes_too(self):
        self.step(1, activity="watching", window_id=101, fullscreen=True)
        self.assertEqual(self.looks(), [(101, "watching")])

    def test_a_video_in_the_same_window_gets_her_eyes_as_soon_as_typing_stops(self):
        self.step(typing=True, window_id=101)
        [typing] = [m for m in self.sent if m["type"] == "accompany"]
        self.step(typing=False, activity="watching", window_id=101)
        self.assertEqual(self.looks(), [(101, "watching")])
        self.assertNotIn(typing["behavior_id"], self.unity)

    def test_the_window_picked_for_both_has_her_eyes_and_the_user_a_look_now_and_then(self):
        picked = {"window_id": 202, "front": False}
        self.step(1, watch=picked, window_id=101)
        self.step(1, watch=picked, window_id=303)
        self.assertEqual(self.looks(), [(202, "watching")], "another front window does not end it")
        self.assertEqual([m["type"] for m in self.sent if "full_body" in m["channels"]], [])
        self.step(director.TOGETHER_LOOK - 1, watch=picked)
        self.assertEqual(self.unity_looks(), [], "her eyes are back on the user")
        self.step(director.LOOK_BACK, watch=picked)
        self.assertEqual(self.unity_looks(), [202])
        self.step(1, watch=None)
        self.assertEqual(self.unity_looks(), [])
        self.assertValid()

    def test_keys_pressed_in_the_window_picked_for_both_play_the_game_in_it(self):
        self.step(1, watch={"window_id": 202, "front": True}, typing=True)
        self.assertEqual(self.unity_looks(), [202])
        self.spatial.director.typing({**situation(window_id=202), "watch": {"window_id": 202, "front": True}}, self.now)
        self.flush()
        self.assertEqual([m["trigger"]["event"] for m in self.sent if m["type"] == "observe"], ["watching"], "no glance at the keys either")
        self.step(5, watch={"window_id": 202, "front": True}, typing=True)
        self.assertEqual(self.routine.needs["nod"], 0.0)
        self.step(1, watch={"window_id": 202, "front": False}, typing=True)
        self.assertEqual(self.unity_looks(), [])

    def test_the_video_she_watches_picked_for_both_has_her_eyes_for_as_long_as_one_picked_alone(self):
        self.step(1, activity="watching", window_id=202)
        self.step(1, activity="watching", window_id=202, watch={"window_id": 202, "front": True})
        [look] = [r["behavior"] for r in self.spatial.active.values() if r["behavior"]["type"] == "observe"]
        self.assertLessEqual(look["expires_at_ms"], (self.now + director.TOGETHER_LOOK) * 1000)

    def test_she_puts_her_book_away_to_watch_with_the_user(self):
        self.use(Prefer())
        self.do("read")
        sit = self.sent[-1]
        self.assertEqual((sit["type"], sit["trigger"]["event"]), ("sit", "routine:read"))
        self.step(1, watch={"window_id": 202, "front": True})
        self.assertIn((sit["behavior_id"], "expired", None), self.cancels())

    def test_she_puts_her_book_away_to_watch_while_she_is_to_be_quiet_too(self):
        self.use(Prefer())
        self.do("read")
        sit = self.sent[-1]
        self.spatial.posture, self.spatial.stage = lambda: "sit", lambda: "quiet"
        self.step(1)
        self.assertEqual(self.cancels(), [])
        self.step(1, watch={"window_id": 202, "front": True})
        self.assertIn(sit["behavior_id"], [cancelled[0] for cancelled in self.cancels()])

    def unity_looks(self):
        return [r["behavior"]["target"]["window_id"] for r in self.spatial.active.values() if r["behavior"]["type"] == "observe"]


class DrowsyTest(DirectedCase):
    def test_a_drowsy_character_makes_the_motions_her_package_has_for_being_sleepy(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "drowsy"
        shutil.copytree(PACK, pack)
        path = pack / "animation/intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"]["yawn"] = {"sleepy": ["wave"]}
        path.write_text(json.dumps(table), encoding="utf-8")
        self.connect("drowsy", {"perform": True})
        self.wear(MotionChooser(pack))
        self.spatial._enter = False  # no entrance
        self.directed()
        self.run_clock(5)
        self.routine.needs["drowsy"] = 1.0
        self.step()
        self.run_clock(5)
        self.assertIn("wave", [m["clip"]["id"] for m in self.performs()])


def rising_pack(root):
    """The demo pack in root with an exit on its seat use: sit_exit, which starts seated and ends standing."""
    pack = Path(root) / "rising"
    shutil.copytree(PACK, pack)

    def edit(name, change):
        path = pack / name
        doc = json.loads(path.read_text(encoding="utf-8"))
        change(doc)
        path.write_text(json.dumps(doc), encoding="utf-8")
    edit("actor/manifest.json", lambda d: d["clips"].append({"name": "sit_exit", "length": 1.5, "loop": False}))
    edit("animation/palette-contract.json", lambda d: d["clips"].append({"name": "sit_exit", "loop": False}))
    edit("interaction/motion-metadata.json",
         lambda d: d["clips"].update(sit_exit={"stance_start": "sit", "stance_end": "stand"}))
    edit("interaction/affordance-uses.json", lambda d: d["uses"][0].update(exit="sit_exit"))
    return pack


class GuideUnitTest(DirectedCase):
    def setUp(self):
        super().setUp()
        self.connect("demo", {"dispatch_unit": True})
        self.wear(MotionChooser(PACK))
        self.spatial.chooser.pack.unit = True
        self.window = {"window_id": 101, "generation": 1, "display_id": 1, "order": 0, "edges": [],
                       "frame": {"x": 500, "y": 100, "w": 400, "h": 300}}
        self.screen = {"display_id": 1, "y_down": True, "body": {"x": 20, "y": 500, "w": 60, "h": 160}}
        self.scene({**self.screen, "windows": [self.window]})
        self.target = {"window_id": 101, "bounds": {"x": 500, "y": 100, "width": 400, "height": 300}}
        self.guide = Guide(lambda event, data: None)
        self.guide.on_change(self.spatial.director.guided)
        self.guide.mark(self, "target", "box", 101, {"x": 100, "y": 40, "width": 40, "height": 20}, target=self.target, gesture="live")

    def test_the_unit_follows_a_window_that_came_to_rest_and_renews_at_the_new_place(self):
        self.step()
        moved = {**self.window, "frame": {**self.window["frame"], "x": 600}}
        self.scene({**self.screen, "windows": [moved]}, 2)
        self.step(0.5)
        sent = lambda: [m["target"]["x"] for m in self.sent if m["type"] == "dispatch_unit"]  # noqa: E731
        self.assertEqual(sent(), [600])  # the window may still be on its way
        self.step(0.5)
        self.step(25)
        self.assertEqual(sent(), [600, 700, 700])
        self.assertValid()

    def test_the_unit_hovers_through_a_countdown_and_presses_there_only_when_the_act_follows(self):
        self.guide.unmark(self, "target")
        reactor = Reactor(None, self.guide, *[None] * 8)
        bounds = {"x": 500, "y": 100, "width": 400, "height": 300}
        frame = {"window_id": 101, "pid": 1, "focus": bounds, "screens": [bounds],
                 "views": [{"x": 0, "y": 0, "width": 800, "height": 600}]}
        orders = lambda: [(m["act"], m["returns"], m["target"]) for m in self.sent if m["type"] == "dispatch_unit"]  # noqa: E731
        for told in (False, True):  # whether the renderer tells of the hover's end before the act
            with self.subTest(told=told):
                self.sent.clear()
                reactor.hold(frame, 400, 300, 5)
                self.step()
                self.step(4)
                [(act, returns, place)] = orders()
                self.assertEqual((act, returns), ("hover", False))
                reactor.unmark(("action", "hold"))
                if told:
                    self.receipt(next(m for m in self.sent if m["type"] == "dispatch_unit")["behavior_id"], "expired")
                reactor.press(frame, 400, 300)
                self.step(.1)
                self.assertEqual(orders()[1:], [("press", True, place)])
                reactor.unmark(("action", "press"))
                self.step()
        self.sent.clear()
        reactor.hold(frame, 400, 300, 5)
        self.step()
        reactor.unmark(("action", "hold"))
        self.step()
        self.assertEqual([act for act, *_ in orders()], ["hover"])
        self.assertFalse(any(r["behavior"]["type"] == "dispatch_unit" for r in self.spatial.active.values()))
        self.assertValid()

    def windows_at(self, seq, y_down, box=(500, 100, 400, 300), display=1, screens=((1, (0, 0, 1600, 900)),)):
        """The scene with her window at box, which runs y down as the screens do."""
        def placed(x, y, w, h):
            return {"x": x, "y": y if y_down else 900 - y - h, "w": w, "h": h}
        self.scene({**self.screen, "y_down": y_down, "windows": [{**self.window, "display_id": display, "frame": placed(*box)}],
                    "screens": [{"display_id": n, "frame": placed(*frame)} for n, frame in screens]}, seq)

    def went(self, y_down):
        """The middles, y down, and displays of the places her eyes and her unit were sent to since the last call."""
        self.step()
        sent = [(m["type"], m["target"]) for m in self.sent if m["type"] in ("observe", "dispatch_unit")]
        self.assertNotIn("short_walk", [m["type"] for m in self.sent])
        self.sent.clear()
        self.assertValid()
        return [(kind, t["x"] + t.get("w", 0) / 2, abs((0 if y_down else 900) - t["y"] - t.get("h", 0) / 2), t["display_id"]) for kind, t in sent]

    @staticmethod
    def shared(window=(500, 100, 400, 300), screens=((0, 0, 1600, 900),)):
        """A reactor's frame of screens side by side, its pixels the points of the first one."""
        box = functools.partial(zip, ("x", "y", "width", "height"))
        return {"pid": window and 1, "window_id": window and 101, "focus": window and dict(box(window)),
                "screens": [dict(box(s)) for s in screens], "views": [dict(box(s)) for s in screens]}

    def reactor(self):
        return Reactor(lambda: None, self.guide, lambda *_: None, "en", None, lambda: 0, False, None, lambda: False, None)

    def test_her_eyes_and_her_unit_go_to_a_place_outside_the_front_window_and_back_into_it(self):
        places = {"the Dock": (800, 880), "a menu that hangs out of the window": (895, 250), "in the window": (700, 250)}
        for y_down in (True, False):
            with self.subTest(y_down=y_down):
                self.setUp()
                self.windows_at(2, y_down)
                reactor = self.reactor()
                for name, (x, y) in places.items():
                    with self.subTest(name):
                        reactor.press(self.shared(), x, y)
                        self.assertEqual(self.went(y_down), [("observe", x, y, 1), ("dispatch_unit", x, y, 1)])
                reactor.press(self.shared(window=None), 300, 800)  # the desktop, no window in front
                self.assertEqual(self.went(y_down), [("observe", 300, 800, 1), ("dispatch_unit", 300, 800, 1)])
                reactor.unmark_all()
                self.guide.unmark(self)
                self.assertFalse(self.spatial.director.pointing())
                self.step()
                self.assertFalse([r for r in self.spatial.active.values() if r["behavior"]["type"] in ("observe", "dispatch_unit") and not r.get("exiting")])

    def test_asked_to_walk_to_a_place_outside_the_front_window_she_looks_and_sends_her_unit(self):
        self.spatial.body_state.update(body())
        reactor = self.reactor()
        reactor.draw(Command("walk", (800, 880)), self.shared())
        self.assertEqual(self.went(True), [("observe", 800, 880, 1), ("dispatch_unit", 800, 880, 1)])

    def test_she_only_looks_at_a_place_on_another_display_and_sends_her_unit_to_one_on_hers_wherever_the_window_is(self):
        screens = (1, (0, 0, 1600, 900)), (2, (1600, 0, 1200, 900))
        for y_down in (True, False):
            with self.subTest(y_down=y_down):
                self.setUp()
                self.windows_at(2, y_down, screens=screens)
                reactor, frame = self.reactor(), self.shared(screens=[s for _, s in screens])
                reactor.press(frame, 2000, 300)
                self.assertEqual(self.went(y_down), [("observe", 2000, 300, 2)])
                # Most of the window goes to the other display, the title bar is let go of on hers.
                reactor.drag(frame, 560, 110, 1500, 110)
                self.assertEqual(self.went(y_down), [("observe", 560, 110, 1), ("dispatch_unit", 560, 110, 1)])
                self.windows_at(3, y_down, (1440, 100, 400, 300), 2, screens)
                reactor.drag(frame, 560, 110, 1500, 110, landed=True)
                self.assertEqual(self.went(y_down), [("observe", 1500, 110, 1), ("dispatch_unit", 1500, 110, 1)])
                # The window in front is on the other display.
                reactor.drag(self.shared((1700, 100, 400, 300), [s for _, s in screens]), 300, 700, 400, 800)
                self.assertEqual(self.went(y_down), [("observe", 300, 700, 1), ("dispatch_unit", 300, 700, 1)])

    def test_her_eyes_and_her_unit_go_to_where_a_drag_starts_and_then_to_where_it_lands(self):
        window = (500, 100, 400, 300)
        cases = {"by the title bar, the window comes along": ((560, 110), (800, 260), (740, 250, 400, 300)),
                 "by its left edge": ((502, 250), (600, 250), (598, 100, 302, 300)),
                 "inside a window that stays": ((600, 200), (700, 300), window),
                 "out of its window": ((600, 200), (1000, 450), window)}
        for (name, (start, end, after)), y_down in itertools.product(cases.items(), (True, False)):
            with self.subTest(name, y_down=y_down):
                self.setUp()
                reactor = self.reactor()
                self.windows_at(2, y_down)
                reactor.drag(self.shared(), *start, *end)
                went = self.went(y_down)
                self.windows_at(3, y_down, after)
                reactor.drag(self.shared(), *start, *end, landed=True)
                self.assertEqual(went + self.went(y_down), [(kind, *at, 1) for at in (start, end) for kind in ("observe", "dispatch_unit")])

    def eyes(self):
        """What her eyes are on, as (type, x and y or the kind of its target)."""
        return [(b["type"], (t["x"], t["y"]) if t["kind"] == "point" else t["kind"]) for r in self.spatial.active.values()
                if not r.get("exiting") and (b := r["behavior"])["type"] in ("observe", "listen") and (t := b["target"])]

    def units(self):
        return [r["behavior"]["act"] for r in self.spatial.active.values() if r["behavior"]["type"] == "dispatch_unit" and not r.get("exiting")]

    def staged(self, stage, reactor, frame):
        reactor.stage(stage, frame)
        self.step(.1)
        return self.eyes(), self.units()

    def test_her_eyes_and_her_unit_follow_what_a_request_is_at(self):
        self.guide.unmark(self)
        reactor, frame = self.reactor(), self.shared()
        window, place, user = ("observe", (700, 250)), ("observe", (600, 200)), ("listen", "user")
        for stage in ("think", "search", "think", "act", "view", "look"):  # she types or presses keys before she clicked anywhere
            with self.subTest("no place yet", stage=stage):
                self.assertEqual(self.staged(stage, reactor, frame), ([window], []))
        reactor.press(frame, 600, 200)
        for stage in ("act", "think", "act", "view", "look", "think", "reconnect"):
            with self.subTest("clicked", stage=stage):
                self.assertEqual(self.staged(stage, reactor, frame), ([place], ["press"]))
        self.assertEqual([m["type"] for m in self.sent].count("observe"), 2, "one look a place")
        self.assertEqual(self.staged("user", reactor, frame), ([user], []))
        for stage in ("view", "look", "act"):
            with self.subTest("after the user's hands", stage=stage):
                self.assertEqual(self.staged(stage, reactor, frame), ([place], []))
        reactor.close()
        self.step(.1)
        self.assertEqual((self.eyes(), self.units()), ([], []))
        self.assertValid()

    def test_after_a_countdown_she_still_looks_at_its_place_and_her_unit_is_back(self):
        self.guide.unmark(self)
        reactor, frame = self.reactor(), self.shared()
        self.staged("count", reactor, frame)
        reactor.hold(frame, 600, 200, 5)
        self.step(.1)
        self.assertEqual((self.eyes(), self.units()), ([("observe", (600, 200))], ["hover"]))
        reactor.unmark(("action", "hold"))
        self.assertEqual(self.staged("think", reactor, frame), ([("observe", (600, 200))], []))
        reactor.press(frame, 600, 200)
        self.assertEqual(self.staged("act", reactor, frame), ([("observe", (600, 200))], ["press"]))

    def test_in_a_fullscreen_app_her_eyes_leave_the_work_for_the_users_hands(self):
        self.guide.unmark(self)
        self.s.update(fullscreen=True)
        reactor, frame = self.reactor(), self.shared()
        self.assertEqual(self.staged("think", reactor, frame), ([], []))
        reactor.press(frame, 600, 200)
        self.assertEqual(self.staged("act", reactor, frame), ([("observe", (600, 200))], ["press"]))
        self.assertEqual(self.staged("user", reactor, frame), ([], []))


class ThinkingTest(DirectedCase):
    """What her package has for thinking shows while she works out the first step, and only once that takes a moment."""

    def thinks(self, seconds, activities=True):
        """The clips of her thinking chain that began while she thought for `seconds`, and then while she acted."""
        self.setUp()
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/intent-motion-map.json", lambda d: d.update(activities={"think": {"*": ["doze_start"]}} if activities else {}))
        self.connect("demo", {"perform": True})
        self.wear(MotionChooser(pack))
        self.spatial._enter = False  # no entrance
        self.directed()
        self.scene({"display_id": 1, "y_down": True, "body": {"x": 20, "y": 500, "w": 60, "h": 160}, "windows": []})
        self.run_clock(3)
        self.step(0)
        guide = Guide(lambda event, data: None)
        guide.on_change(self.spatial.director.guided)
        reactor = Reactor(lambda: None, guide, lambda *_: None, "en", None, lambda: 0, False, None, lambda: False, None)
        frame = GuideUnitTest.shared()
        self.sent.clear()
        reactor.stage("think", frame)
        self.step(0)
        self.run_clock(seconds)
        self.step(0)
        self.run_clock(.1)
        thought = [m["clip"]["id"] for m in self.performs() if "doze" in m["clip"]["id"]]
        self.assertNotEqual(self.registry.activity, "think", "a collaboration is no run of hers")
        reactor.press(frame, 600, 200)
        reactor.stage("act", frame)
        self.sent.clear()
        for _ in range(8):
            self.step(0)
            self.run_clock(1)
        self.assertNotIn("doze", self.spatial.chooser.clip, "she still thinks while she acts")
        self.assertValid()
        return thought, [m["clip"]["id"] for m in self.performs() if "doze" in m["clip"]["id"]]

    def test_her_thinking_motion_waits_for_a_stage_that_lasts_and_ends_with_it(self):
        self.assertEqual(self.thinks(1), (["doze_start"], []))
        self.assertEqual(self.thinks(.3), ([], []))
        self.assertEqual(self.thinks(1, activities=False), ([], []))


class InkTest(DirectedCase):
    def start(self, **units):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/intent-motion-map.json", lambda d: d.update(ink_clip="doze_start"))
        self.connect("demo", {"perform": True, **units})
        self.wear(MotionChooser(pack))
        self.spatial.chooser.pack.unit = bool(units)
        self.spatial._enter = False  # no entrance
        self.directed()
        self.scene({"display_id": 1, "y_down": True, "body": {"x": 560, "y": 200, "w": 60, "h": 160}, "windows": [
            {"window_id": 101, "generation": 1, "display_id": 1, "order": 0, "edges": [], "frame": {"x": 500, "y": 100, "w": 400, "h": 300}}]})
        drawn, time = [], Timers()
        guide = Guide(lambda event, data: drawn.append(data["annotations"]), timer=time)
        guide.on_change(self.spatial.director.guided)
        reactor = Reactor(lambda: None, guide, lambda *_: None, "en", None, lambda: 0, False, None, lambda: False, None)
        self.run_clock(3)
        return reactor, drawn, time

    def test_her_drawing_motion_closes_a_while_after_her_explanation_and_the_strokes_stay(self):
        reactor, drawn, time = self.start()
        reactor.draw(Command("note", ("a", 600, 200, 80, 40, "June")), GuideUnitTest.shared())
        reactor.ended("answer")
        for _ in range(4):
            self.step(1)
        [ink] = self.inks()
        self.assertEqual(self.cancels(), [])
        time.go(LINGER + 1)
        self.step(1)
        self.assertEqual(([c for c in self.cancels() if c[0] == ink], [a["kind"] for a in drawn[-1]]),
                         ([(ink, "exit", "request_end")], ["note"]))
        self.assertValid()

    def inks(self):
        return [m["behavior_id"] for m in self.performs() if m["clip"]["id"] == "doze_start"]

    def test_a_click_far_or_near_gets_no_drawing_motion_as_that_holds_her_head(self):
        reactor, _, _ = self.start(dispatch_unit=True)
        for x in (880, 600):
            reactor.press(GuideUnitTest.shared(), x, 200)
            for _ in range(3):
                self.step(1)
            self.assertEqual((len([m for m in self.sent if m["type"] == "dispatch_unit"]), self.inks()), (1, []), x)
        self.assertValid()

    def test_a_click_or_the_next_request_after_she_drew_ends_her_drawing_motion(self):
        frame = GuideUnitTest.shared()
        for name, then in (("click", lambda r: r.press(frame, 640, 260)), ("request", lambda r: r.listen(frame, lambda: True))):
            with self.subTest(name):
                self.setUp()
                reactor, _, _ = self.start()
                reactor.draw(Command("note", ("a", 600, 200, 80, 40, "June")), frame)
                self.step(1)
                [ink] = self.inks()
                then(reactor)
                self.step(1)
                self.assertEqual([c for c in self.cancels() if c[0] == ink], [(ink, "exit", "request_end")])
                self.assertValid()


class WindowTopTest(DirectedCase):
    def test_from_behind_a_window_she_goes_up_as_soon_as_the_renderer_tells_that_her_walk_there_is_over(self):
        def tops(rev, sit, why):
            self.spatial.body_state.update({**body(rev=rev), "places": {**body()["places"], "window_tops": [
                {"window_id": 202, "generation": 1, "sit": sit, "why": why}]}})
        self.wear(MotionChooser(PACK))
        self.run_clock(2)
        tops(2, False, "busy")
        self.spatial.capabilities = {"sit": True}
        self.routine.needs["boredom"] = .5
        self.step()
        self.spatial.window_rim({"window_id": 202, "generation": 1})
        self.now += director.RIM_SETTLE
        self.do("quiet_sit", 0)
        # Only her standing motions so far: they keep her neither from waiting nor from going up.
        self.assertEqual({m["type"] for m in self.sent}, {"perform"})
        tops(3, True, None)
        self.step(.25)
        self.assertEqual([m["target"] for m in self.sent if m["type"] == "sit"], [{"kind": "window", "window_id": 202, "side": None}])


WALK_S = 2.0  # seconds her guide walk takes in GuideRiseTest's act


class GuideRiseTest(DirectedCase):
    """Seated on the floor, a place she would walk to stands her up first; she walks once she stands and points there."""

    def setUp(self):
        super().setUp()
        self.spatial.body_state.update(body())
        box = {"x": 480, "y": 600, "w": 60, "h": 160}
        self.scene({"display_id": 1, "y_down": True, "body": box, "windows": [
            {"window_id": 101, "generation": 1, "display_id": 1, "order": 0,
             "frame": {"x": 100, "y": 100, "w": 300, "h": 400}, "edges": []}]})
        self.directed()

    def guided(self):
        return [m for m in self.sent if m["trigger"] == {"source": "user", "event": "guide"}]

    def pass_time(self, seconds):
        """The motion clock's wakes and a poll each second or wake run meanwhile, and the renderer ends her guide walk once it
        walked WALK_S."""
        end = self.now + seconds
        while self.now < end - 1e-9:
            self.now = round(min(self.now + 0.05, end), 3)
            self.spatial.motion_step()
            self.flush()
            if self.now - self.polled >= 1.0 - 1e-9 or self.spatial._wake.is_set():
                self.spatial._wake.clear()
                self.polled = self.now
                self.step(0)
            walk = next((m for m in self.guided() if m["type"] == "short_walk"), None)
            if walk is not None and walk["behavior_id"] in self.unity:
                self.walked = self.walked if self.walked is not None else self.now
                if self.now - self.walked >= WALK_S:
                    self.receipt(walk["behavior_id"], "completed")

    def act(self):
        """Guide's act on window 101's control 3, wired to her Director as agentd wires it: seconds it waited."""
        FakeTimer.made = []
        guide = self.guide = Guide(lambda event, data: None, timer=FakeTimer, clock=lambda: self.now)
        guide.client = FakeClient(observed(window_id=101))
        guide.observe({"pid": 4, "window_id": 101})
        guide.on_change(self.spatial.director.guided)
        self.spatial.director.arrived = guide.arrived
        self.polled, self.walked, start = self.now, None, self.now
        guide.before_act("snap-1", "3")
        return self.now - start

    def test_an_act_does_not_wait_for_her_and_she_still_gets_to_its_place_after_it(self):
        self.seat()
        with unittest.mock.patch.object(director, "POINTS", ("absent", "point")):
            self.assertLess(self.act(), 0.5)
            self.guide.after_act()
            self.pass_time(0.6)
            FakeTimer.made[-1].fn()  # the act's place is taken down while she stands up
            self.pass_time(6)
            self.assertEqual([m["type"] for m in self.guided()], ["observe", "short_walk", "perform"])
            self.assertIsNotNone(self.spatial.director._asked)
            FakeTimer.made[-1].fn()  # a moment after she got there
            self.assertIsNone(self.spatial.director._asked)
        self.setUp()
        self.seat()
        self.spatial.body_state.update(body("seat", rev=2))  # the renderer never stands her up
        self.assertLess(self.act(), 0.5)


class AskedRiseTest(DirectedCase):
    """Seated where she can leave, a perform the user asked for stands her up first and goes out once she stands."""

    def setUp(self):
        super().setUp()
        self.spatial.body_report(body())
        self.heard = []

    def asked(self):
        return {**perform(self.generation), "asked": True, "expires_at_ms": int((self.now + 8) * 1000),
                "receipt": lambda phase, reason: self.heard.append((phase, reason))}

    def rising(self):
        """Her sit, which the renderer still stands her up from for an asked perform."""
        sit = self.seat()
        del self.unity[sit]
        self.spatial.body_report(body("seat", rev=2))
        self.s.update(speaking=True, line_id="l-1")
        self.assertTrue(self.spatial.can_rise())
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.flush()
        self.assertEqual([c[1] for c in self.cancels() if c[0] == sit], ["expired"])
        return sit

    def performs(self):
        return [m for m in self.sent if "action" in m]

    def test_she_stands_up_first_and_it_goes_out_once(self):
        sit = self.rising()
        self.s.update(speaking=False)
        self.do(("quiet_sit", "walk"))
        self.assertEqual([m["type"] for m in self.sent].count("sit"), 1, "she does not sit down again meanwhile")
        self.assertEqual([m for m in self.sent if m["type"] == "short_walk"], [])
        self.receipt(sit, "cancelled")
        self.run_clock(0.5)
        self.step(0)
        self.assertEqual(self.performs(), [], "the renderer still has her in the seat")
        self.spatial.body_report(body(rev=3))
        self.routine.wanted = None
        self.run_clock(0.5)
        for _ in range(3):
            self.step()
        [sent] = self.performs()
        self.assertNotIn("asked", sent)
        self.assertEqual(self.heard, [("running", None)])
        self.assertValid()

    def outside(self, behavior_id):
        self.told = []
        return self.spatial.offer_outside({**perform(self.generation), "behavior_id": behavior_id}, lambda *phase: self.told.append(phase))

    def test_what_a_program_asks_never_takes_the_place_of_what_the_user_asked(self):
        self.rising()
        self.assertEqual(self.outside("b-out"), (False, "busy"))
        self.assertFalse(self.spatial.stop_outside())
        self.assertEqual(self.heard, [], "the user's still waits")

    def test_stop_ends_what_a_program_had_her_do(self):
        self.assertEqual(self.outside("b-out"), (True, None))
        self.flush()
        self.assertTrue(self.spatial.stop_outside())
        self.flush()
        self.assertIn(("b-out", "expired"), [c[:2] for c in self.cancels()])
        self.assertFalse(self.spatial.stop_outside())
        self.receipt("b-out", "cancelled")
        self.assertEqual(self.told[-1], ("b-out", "cancelled", None))

    def test_what_a_program_asks_is_refused_while_she_does_what_the_user_asked(self):
        library = {**{k: v for k, v in perform(self.generation).items() if k != "action"}, "trigger": {"source": "user", "event": None},
                   "motion": {"id": "gm-0123456789abcdef", "package": "demo@1", "length_s": 2.0}}
        for name, users in (("asked", self.asked()), ("from their library", library)):
            with self.subTest(name):
                self.setUp()
                self.assertEqual(self.spatial.offer(users), (True, None))
                self.flush()
                self.assertEqual(self.outside("b-out"), (False, "busy"))
                self.assertEqual(self.cancels(), [])

    def walk(self, behavior_id):
        return {**{k: v for k, v in perform(self.generation).items() if k != "action"}, "type": "short_walk",
                "target": {"kind": "stage", "across": -0.6}, "exit": ["user_drag"], "behavior_id": behavior_id}

    def test_what_the_user_asks_takes_her_from_a_program_s_motion_at_once_and_from_its_walk_once_she_stopped(self):
        chain = {**{k: v for k, v in perform(self.generation).items() if k != "action"}, "clip": {"id": "wave", "chain": ["cheer"]},
                 "layer": "base", "behavior_id": "b-out"}
        self.assertEqual(self.spatial.offer_outside(chain, lambda *phase: None), (True, None))
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.flush()
        self.assertEqual([m["replaces"] for m in self.performs()], ["b-out"])
        self.setUp()
        self.connect("demo", {"short_walk@stage": True, "perform": True})
        self.step(0)
        told = []
        self.assertEqual(self.spatial.offer_outside(self.walk("b-out"), lambda *phase: told.append(phase)), (True, None))
        self.flush()
        self.spatial.body_report(body("walk", rev=2))
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.flush()
        self.assertEqual((self.cancels(), told[-1][:2]), ([("b-out", "replaced", None)], ("b-out", "cancelled")))
        self.assertEqual(self.performs(), [], "she takes her last step")
        self.spatial.body_report(body(rev=3))
        self.flush()
        self.assertEqual(len(self.performs()), 1)
        self.assertValid()

    def test_a_program_s_motion_that_waited_is_not_done_once_she_talks_with_the_user_or_does_what_they_asked(self):
        for name in ("talks", "does"):
            with self.subTest(name):
                self.setUp()
                sit, told, talks = self.seat(), [], []
                del self.unity[sit]
                self.spatial.body_report(body("seat", rev=2))
                self.assertEqual(self.spatial.offer_outside({**perform(self.generation), "behavior_id": "b-out"},
                                                            lambda *phase: told.append(phase), lambda: "busy" if talks else None), (True, None))
                if name == "talks":
                    talks.append(True)
                else:
                    self.spatial.asked_acting = lambda: True
                self.receipt(sit, "cancelled")
                self.run_clock(0.5)
                self.spatial.body_report(body(rev=3))
                self.run_clock(0.5)
                for _ in range(3):
                    self.step()
                self.assertEqual((self.performs(), told), ([], [("b-out", "rejected", "busy")]))

    def test_the_user_s_request_takes_the_place_of_a_program_s_that_waits_until_she_stands(self):
        sit = self.seat()
        del self.unity[sit]
        self.connect("demo", {"short_walk@stage": True, "perform": True})
        self.spatial.body_report(body("seat", rev=2))
        told = []
        self.assertEqual(self.spatial.offer_outside(self.walk("b-out"), lambda *phase: told.append(phase)), (True, None))
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.assertEqual(told, [("b-out", "rejected", "replaced")])
        self.assertFalse(self.spatial.stop_outside())
        self.step(0.2)
        self.assertEqual(self.heard, [])

    def test_a_program_s_motion_still_waits_after_it_has_her_say_something(self):
        sit = self.seat()
        del self.unity[sit]
        self.spatial.body_report(body("seat", rev=2))
        self.assertEqual(self.outside("b-out"), (True, None))
        self.generation += 1  # a line begins
        self.step(0.2)
        self.assertEqual(self.told, [])

    def test_only_what_the_user_asked_counts_as_asked_by_the_user(self):
        self.assertFalse(self.spatial.user_asked())
        self.assertEqual(self.outside("b-out"), (True, None))
        self.assertFalse(self.spatial.user_asked())
        self.setUp()
        self.rising()
        self.assertTrue(self.spatial.user_asked(), "she still gets up for it")
        self.setUp()
        self.assertEqual(self.spatial.offer(self.asked()), (True, None))
        self.assertTrue(self.spatial.user_asked(), "she does it")

    def test_what_the_user_asks_as_a_program_does_keeps_its_place(self):
        observe = self.spatial.observe

        def meanwhile():
            self.spatial.observe = observe
            self.rising()
            return observe()
        self.spatial.observe = meanwhile
        self.assertEqual(self.outside("b-out"), (False, "busy"))
        self.assertEqual(self.heard, [])

    def held(self, begin):
        """What she sends by begin while a program holds her, and while none does."""
        def sent(held):
            self.setUp()
            self.spatial.held = lambda: held
            begin()
            self.flush()
            return [m["trigger"]["event"] for m in self.sent if m["trigger"]["event"] not in ("base loop", "rest loop")]
        return sent(True), sent(False)

    def test_while_a_program_holds_her_she_neither_sits_nor_welcomes_nor_plays_a_favourite(self):
        def rim():
            self.connect("demo", {"sit@window": True, "sit": True})
            self.use(Prefer())
            for _ in range(12):
                self.spatial.window_rim({"window_id": 101, "generation": 1})
                self.step(1)

        def sleep():
            self.directed()
            facts = self.spatial.director.facts()
            self.spatial.director.facts = lambda: {**facts, "presence": "afk", "presence_s": 7200.0}
            for _ in range(10):
                self.step(1)

        def welcome():
            self.standing()
            self.spatial.perform_return({"row": "welcome", "away_s": 4000, "ended": [], "why": None})
            self.run_clock(5)

        def favourite():
            self.standing()
            self.directed()
            self.spatial.director.favourite = lambda offer: offer({**perform(self.generation), "trigger": {"source": "tick", "event": "motion"},
                                                                   "expires_at_ms": int((self.now + 8) * 1000)})[0]
            for _ in range(5):
                self.routine.needs["comfort"] = 0.0
                self.step(1)
        for name, begin, event in (("rim", rim, "window_rim"), ("sleep", sleep, "rest"), ("welcome", welcome, "user.greet"),
                                   ("favourite", favourite, "motion")):
            with self.subTest(name):
                held, free = self.held(begin)
                self.assertEqual((event in held, event in free), (False, True))

    def test_while_a_program_holds_her_no_meeting_video_or_typing_moves_her_or_her_eyes(self):
        def meeting():
            self.spatial.stage = lambda: "quiet"
            self.spatial.stage_event("stage.quiet")
            self.step(1)

        def types():
            self.spatial.user_typing()
            self.flush()
            self.step(1, typing=True)
        look = lambda: self.spatial.director.computer_use(self.s, self.now, "notes", 101)  # noqa: E731
        for name, begin, event in (("meeting", meeting, "stage_quiet"), ("typing", types, "typing"),
                                   ("video", lambda: self.step(1, activity="watching"), "watching"),
                                   ("window", lambda: self.spatial.user_focus(202), "focus_change"), ("computer use", look, "computer_use")):
            with self.subTest(name):
                held, free = self.held(begin)
                self.assertEqual((event in held, event in free), (False, True))
        self.setUp()
        self.spatial.held = lambda: True
        meeting()
        self.assertEqual(self.sent, [])
        self.spatial.held = lambda: False
        self.step(1)
        self.assertEqual([m["target"] for m in self.sent], [{"kind": "edge", "side": "nearest"}], "it waited for the end of the hold")

    def standing(self):
        self.connect("demo", {"perform": True, "face": True})
        self.wear(MotionChooser(PACK))
        self.spatial._enter = False
        self.run_clock(3)

    def test_her_entrance_plays_only_where_she_may_be_seen_and_is_never_made_up_for(self):
        for stage, fullscreen, plays in (("normal", False, 1), ("normal", True, 0), ("quiet", False, 0), ("offstage", False, 0)):
            with self.subTest(stage=stage, fullscreen=fullscreen):
                self.setUp()
                self.connect("demo", {"perform": True, "face": True})
                chooser = MotionChooser(PACK)
                entered, send = [], chooser.send
                chooser.send = lambda item, now: (entered.append(item) if item.get("key") == "character.enter" else None, send(item, now))[1]
                self.spatial.stage = lambda: stage
                self.s.update(fullscreen=fullscreen)
                self.wear(chooser)
                self.run_clock(3)
                self.spatial.stage = lambda: "normal"
                self.s.update(fullscreen=False)
                self.run_clock(3)
                self.assertEqual(len(entered), plays)

    def test_her_entrance_waits_until_what_the_user_does_is_known_and_for_the_renderer_only_while_it_may_play(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = acting_pack(root)
        edit(pack, "animation/intent-motion-map.json",
             lambda d: d["events"].update({"character.enter": {"pool": [{"clip": "wave"}], "interrupt": "mid"}}))

        def entrances(sensed=False, performs=True, stage="normal", fullscreen=False):
            self.setUp()
            self.s.update(sensed=sensed)
            self.connect("demo", {"perform": performs, "face": True})
            self.wear(MotionChooser(pack))
            self.run_clock(0.2)
            self.assertEqual(len(self.waves()), sensed and performs)
            self.spatial.stage = lambda: stage
            self.step(1, sensed=True, fullscreen=fullscreen)
            self.run_clock(2)
            self.spatial.stage = lambda: "normal"
            self.connect("demo", {"perform": True, "face": True})
            self.step(1, fullscreen=False)
            self.run_clock(3)
            return len(self.waves())
        for late in (dict(sensed=False), dict(sensed=True, performs=False)):
            with self.subTest(**late):
                self.assertEqual([entrances(**late), entrances(stage="quiet", **late), entrances(fullscreen=True, **late)], [1, 0, 0])

    def test_the_first_meeting_plays_once_and_waits_for_a_time_she_may_show_it(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack, met = acting_pack(root), set()
        edit(pack, "animation/intent-motion-map.json", lambda d: d["events"].update(
            {"character.enter": {"pool": [{"clip": "wave"}], "interrupt": "mid"}, "character.debut": {"pool": [{"clip": "cheer"}], "interrupt": "mid"}}))

        def comes(performs=True, stage="normal", fullscreen=False, visible=True, off=(), meet=met.add):
            self.setUp()
            self.spatial.met, self.spatial.meet = met.__contains__, meet
            self.spatial.stage = lambda: stage
            self.s.update(fullscreen=fullscreen)
            self.connect("demo", {"perform": performs, "face": True})
            chooser = MotionChooser(pack)
            chooser.set_unplayable(set(off))
            self.wear(chooser)
            if not visible:
                self.spatial.miss_entrance()  # what the motion loop does while she is hidden
            self.run_clock(3)
            return [m["clip"]["id"] for m in self.sent if (m.get("clip") or {}).get("id") in ("wave", "cheer")]
        for missed in (dict(stage="quiet"), dict(fullscreen=True), dict(visible=False), dict(performs=False)):
            with self.subTest(**missed):
                self.assertEqual((comes(**missed), met), ([], set()))
        self.assertEqual((comes(off=["cheer"]), met), (["wave"], set()))
        def full(character):
            raise sqlite3.OperationalError("database or disk is full")
        with self.assertLogs("observation.spatial", "ERROR"):
            self.assertEqual((comes(meet=full), met), (["cheer"], set()))
        self.assertEqual((comes(), met), (["cheer"], {"demo"}))
        self.assertEqual(comes(), ["wave"])

    def waves(self):
        return [m for m in self.sent if (m.get("clip") or {}).get("id") == "wave"]

    def test_what_she_says_while_a_program_holds_her_still_has_its_gestures(self):
        def speak():
            chooser = MotionChooser(PACK)
            chooser.pack.contexts["speech.gesture"], chooser.pack.gesture_interval_s = ["wave", "cheer"], [5, 5]
            self.connect("demo", {"perform": True})
            self.wear(chooser)
            self.spatial._enter = False
            self.run_clock(3)
            self.s.update(voicing=True)
            self.spatial.motion({"kind": "voice", "on": True})
            self.step(0.5)
            self.run_clock(20)
        held, _ = self.held(speak)
        self.assertIn("speech.gesture", held)

    def test_while_a_program_holds_her_she_starts_nothing_of_her_routine(self):
        self.use(Prefer())
        self.spatial.held = lambda: True
        self.do("quiet_sit")
        self.assertEqual([m for m in self.sent if m["type"] == "sit"], [])
        self.spatial.held = lambda: False
        self.do("quiet_sit")
        self.assertEqual(len([m for m in self.sent if m["type"] == "sit"]), 1)


class AskedLeaveTest(DirectedCase):
    """On a window's top she went to by herself, what the user asked for brings her down first."""

    def report(self, holder, *blocks):
        self.rev = getattr(self, "rev", 1) + 1
        self.spatial.body_report({**BODY, "rev": self.rev, "holder": holder, "blocks": list(blocks)})

    def acts(self):
        walk = {"type": "short_walk", "target": {"kind": "stage", "across": -0.6}, "exit": ["user_drag"], "behavior_id": "b-mv-0123456789abcdef"}
        asked = {**perform(self.generation), "asked": True}
        return {"walk": {**{k: v for k, v in asked.items() if k != "action"}, **walk}, "motion": asked}

    def moves(self):
        return [m["behavior_id"] for m in self.sent if m["type"] in ("sit", "short_walk", "perform")]

    def test_she_leaves_the_place_of_her_routine_and_then_does_what_was_asked(self):
        for name in ("walk", "motion"):
            with self.subTest(act=name):
                self.setUp()
                self.connect("demo", {"short_walk@stage": True})
                self.do("window_top")
                [held] = self.moves()
                self.report("window_seat")
                del self.unity[held]
                self.s.update(speaking=True, line_id="l-1")
                self.assertEqual((self.spatial.can_rise(), self.spatial.offer(self.acts()[name])), (True, (True, None)))
                self.flush()
                self.assertEqual([c[1] for c in self.cancels() if c[0] == held], ["expired"])
                for report in ("drag", "local"):  # the fall and the landing
                    self.report(report)
                    self.do(("window_top", "walk"))
                self.receipt(held, "cancelled")
                self.do(("window_top", "walk"))
                self.assertEqual(self.moves(), [held], "the renderer still has her on the way")
                self.report(None)
                self.step()
                self.assertEqual(self.moves(), [held, self.acts()[name]["behavior_id"]])
                self.assertValid()

    def test_the_user_s_drag_as_she_comes_down_drops_it(self):
        self.connect("demo", {"short_walk@stage": True})
        self.do("window_top")
        self.report("window_seat")
        del self.unity[self.sent[-1]["behavior_id"]]
        self.assertEqual(self.spatial.offer(self.acts()["walk"]), (True, None))
        self.report("drag", "dragging")
        self.assertEqual(self.spatial._deferred, [])

    def test_a_walk_that_waits_for_a_pose_is_dropped_when_the_user_drags_her_meanwhile(self):
        for dragged in (False, True):
            with self.subTest(dragged=dragged):
                self.setUp()
                self.connect("demo", {"short_walk@stage": True})
                self.report("pose", "user_plays")
                walk = self.acts()["walk"]
                self.assertEqual(self.spatial.offer(walk), (True, None))
                if dragged:
                    self.report("drag", "dragging")
                self.report(None)
                self.step()
                self.assertEqual(walk["behavior_id"] in self.moves(), not dragged)

    def test_a_window_the_user_put_her_on_keeps_her(self):
        self.connect("demo", {"short_walk@stage": True})
        self.report("window_seat")  # a seat of the renderer's own, with no behavior
        self.s.update(speaking=True, line_id="l-1")
        self.assertFalse(self.spatial.can_rise())
        for name, act in self.acts().items():
            with self.subTest(name):
                self.assertEqual(self.spatial.offer(act), (False, "posture"))
        self.flush()
        self.assertEqual((self.sent, self.cancels()), ([], []))


class CalmTest(DirectedCase):
    def test_she_does_less_of_her_own_while_the_user_must_not_be_disturbed(self):
        acts = {}
        for name in ("free", "typing", "fullscreen", "meeting", "quiet"):
            self.setUp()
            self.wear(MotionChooser(PACK))
            self.spatial._enter = False  # no entrance
            self.directed()
            facts = self.spatial.director.facts()
            self.spatial.director.facts = lambda facts=facts, name=name: {**facts, "meeting": name == "meeting"}
            self.spatial.stage = lambda name=name: "quiet" if name == "quiet" else "normal"
            self.s.update({name: True} if name in ("typing", "fullscreen") else {})
            for _ in range(1800):
                self.step(0.5)
                self.run_clock(0.5)
            acts[name] = sum(m["clip"]["id"] in ("nod", "shrug", "stretch") for m in self.performs())
        self.assertGreater(acts["free"], 20)
        self.assertTrue(all(5 <= n < acts["free"] / 2 for name, n in acts.items() if name != "free"), acts)


class LeavingSeatTest(DirectedCase):
    def test_a_seat_the_renderer_is_leaving_gets_no_more_gestures_and_the_next_one_does(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        self.wear(MotionChooser(families_pack(root)))
        self.use(Prefer())

        def sit():
            self.do("quiet_sit")
            sat = next(m["behavior_id"] for m in reversed(self.sent) if m["type"] == "sit")
            for _ in range(1000):
                self.run_clock(0.1)
                if self.sent[-1].get("within") == sat:
                    return sat
            self.fail("no gesture in this seat")

        first = sit()
        gestures = [m["behavior_id"] for m in self.sent if m.get("within") == first]
        self.undresses(gestures[-1])
        self.assertEqual(self.receipt(gestures[-1], "rejected", "target_gone"), (True, None))
        self.run_clock(30)
        self.assertEqual([m["behavior_id"] for m in self.sent if m.get("within") == first], gestures)
        self.receipt(first, "completed")
        self.run_clock(5)
        second = sit()
        gestures = [m["behavior_id"] for m in self.sent if m.get("within") == second]
        self.undresses(gestures[-1])
        self.receipt(gestures[-1], "completed")
        self.spatial.body_action({"kind": "give_way_stand", "phase": "started", "window_id": None, "reason": None})
        self.run_clock(30)
        self.assertEqual([m["behavior_id"] for m in self.sent if m.get("within") == second], gestures)


class MoodChangeTest(DirectedCase):
    def test_a_change_of_her_mood_reaches_her_face_and_leaves_her_motions_as_they_were(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack, shown = Path(root) / "nods", {}
        shutil.copytree(PACK, pack)
        path = pack / "animation/intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"]["relax"] = {"*": ["nod"]}
        path.write_text(json.dumps(table), encoding="utf-8")
        for case, events in (("usual", ()), ("sad", ("failed", "failed"))):
            self.setUp()
            self.registry.consumed, self.registry.on_intent = self.spatial.consumed, self.spatial.motion_intent
            self.wear(MotionChooser(pack))
            self.directed()
            self.run_clock(3)
            self.step(0)
            self.run_clock(4)
            for event in events:
                self.mood.felt(event)
            for _ in range(20):
                self.step(0)
                self.run_clock(1)
            shown[case] = [(m["type"], m["clip"]["id"], m["expires_at_ms"]) for m in self.sent if "clip" in m]
            self.assertEqual(self.registry.current_intent["mood"], "low" if events else "normal")
            self.run_clock(60)
            self.step(0)
            self.assertEqual((self.registry.mood, self.registry.current_intent["mood"]), ("low" if events else "normal", "normal"))
        self.assertIn("nod", [clip for _, clip, _ in shown["usual"]])
        self.assertEqual(shown["sad"], shown["usual"])

    def test_a_failure_puts_the_face_her_nature_names_first_and_plays_its_motion_or_else_the_sad_one(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "reacts"
        shutil.copytree(PACK, pack)
        path = pack / "animation/intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"]["react"] = {"*": ["tap"], "sad": ["nod"], "angry": ["wave"]}
        path.write_text(json.dumps(table), encoding="utf-8")
        for named, clip, mood in ((None, "nod", "sad"), ("serious", "nod", "down"), ("angry", "wave", "down")):
            with self.subTest(named=named):
                self.setUp()
                self.wear(MotionChooser(pack))
                self.spatial._enter = False  # no entrance
                self.directed()
                faces = []
                self.spatial.director.behavior.first_face = faces.append
                self.mood.take_temper("demo", Temper(reactions={"failed": named}))
                self.run_clock(5)
                self.step()
                sent, shown = len(self.sent), set()
                self.spatial.director.behavior.event("job_failed", "j")
                self.assertEqual(faces, [named] if named else [], "at once: the motion waits while a failed session needs the user")
                for _ in range(4):
                    self.step(0)
                    shown.add((self.registry.activity, self.registry.mood))
                    self.run_clock(1)
                self.assertIn(("react", mood), shown)
                self.assertIn(clip, [m["clip"]["id"] for m in self.sent[sent:] if "clip" in m])
                self.assertEqual(len(faces), bool(named))

    def test_a_fidget_keeps_the_mood_she_is_in_and_is_drawn_as_in_any(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        pack = Path(root) / "fidgets"
        shutil.copytree(PACK, pack)
        path = pack / "animation/intent-motion-map.json"
        table = json.loads(path.read_text(encoding="utf-8"))
        table["activities"]["fidget"] = {"*": ["wave"], "low": ["nod"]}
        path.write_text(json.dumps(table), encoding="utf-8")
        self.wear(MotionChooser(pack))
        self.spatial._enter = False  # no entrance
        self.directed()
        for _ in range(2):
            self.mood.felt("failed")
        self.run_clock(5)
        self.step()
        self.routine.needs["comfort"] = 0.0
        shown = set()
        for _ in range(8):
            self.step()
            self.run_clock(1)
            shown.add((self.registry.activity, self.registry.mood))
        self.assertIn(("fidget", "low"), shown)
        self.assertEqual({mood for _, mood in shown}, {"low"})
        clips = [m["clip"]["id"] for m in self.performs()]
        self.assertIn("wave", clips)
        self.assertNotIn("nod", clips)

    def test_her_routine_is_told_the_mood_she_is_in(self):
        self.directed()
        for _ in range(2):
            self.mood.felt("failed")
        with unittest.mock.patch.object(self.routine, "choose", return_value=None) as choose:
            self.step()
        self.assertEqual(choose.call_args.args[2]["mood"], "low")


class FullscreenTest(DirectedCase):
    def test_a_fullscreen_video_keeps_her_at_the_edge_but_not_frozen_in_one_pose(self):
        self.wear(MotionChooser(PACK))
        self.directed()
        self.do("walk")
        self.spatial.stage = lambda: "quiet"
        self.spatial.stage_event("stage.quiet")
        sent = len(self.sent)
        for second in range(600):
            self.run_clock(1)
            self.do(("walk", "window_top", "quiet_sit"), 0, fullscreen=True)
            walk = next((m for m in self.sent if m["behavior_id"] in self.unity and m["type"] == "short_walk"), None)
            if walk is not None and second > 10:
                self.receipt(walk["behavior_id"], "completed")
        shown = self.sent[sent:]
        self.assertEqual([m["target"] for m in shown if m["type"] not in ("idle", "perform")], [director.EDGE])
        self.assertGreater(len({m["clip"]["id"] for m in shown if m.get("layer") == "base"}), 1)
        self.assertFalse(self.spatial._face(self.s, 0.0, "", 10, "user", "user_return", {})["accepted"])
        self.spatial.stage = lambda: "normal"
        self.spatial.stage_event("stage.normal")
        self.step(fullscreen=False)
        self.run_clock(30)
        self.do("walk")
        self.assertEqual(self.sent[-1]["trigger"], {"source": "tick", "event": "routine:walk"})
        self.assertValid()


class OwnWalkEndTest(DirectedCase):
    """A walk she takes for something the user does ends once that is over, and none cuts a seat she just took."""

    def walks(self):
        return [m for m in self.sent if m["type"] == "short_walk"]

    def test_her_walk_to_a_window_ends_when_the_user_leaves_it(self):
        self.use(Prefer(fraction=.4))
        for window_id in (101, 202):
            self.step(window_id=window_id)
            self.step(director.FOCUS_SETTLE)
        [walk] = self.walks()
        self.assertEqual(walk["target"]["window_id"], 202)
        self.step()
        self.assertEqual(self.cancels(), [])
        self.step(window_id=101)
        self.assertEqual(self.cancels(), [(walk["behavior_id"], "exit", "focus_change")])
        self.assertValid()

    def test_she_walks_to_a_new_window_only_once_her_seat_lasted_its_least_time(self):
        self.use(Prefer(fraction=.4))
        self.step(window_id=101)
        self.step(director.FOCUS_SETTLE)
        self.do("tea", window_id=202)
        self.assertEqual(self.sent[-1]["type"], "sit")
        least = self.routine.plan["act"].duration[0]
        self.step(director.FOCUS_SETTLE)
        self.step(least - director.FOCUS_SETTLE - 1)
        self.assertEqual(self.walks(), [])
        self.step(1)
        self.assertEqual([m["target"]["window_id"] for m in self.walks()], [202])

    def test_her_walk_to_the_edge_ends_with_the_quiet_it_was_for(self):
        self.spatial.stage = lambda: "quiet"
        self.spatial.stage_event("stage.quiet")
        self.step()
        [walk] = self.walks()
        self.assertEqual(walk["target"], director.EDGE)
        self.spatial.stage = lambda: "normal"
        self.spatial.stage_event("stage.normal")
        self.flush()
        self.assertEqual(self.cancels(), [(walk["behavior_id"], "expired", None)])
        self.assertValid()


class TypingWalkTest(DirectedCase):
    """The user is in the front window, 400 to 900 points across, and she stands at 100: free on her left only."""

    def setUp(self):
        super().setUp()
        self.spatial.body_report(body())
        front = {"window_id": 101, "generation": 1, "display_id": 1, "order": 0,
                 "frame": {"x": 400, "y": 100, "w": 500, "h": 700}, "edges": []}
        self.scene({"display_id": 1, "y_down": True, "body": {"x": 70, "y": 600, "w": 60, "h": 160}, "windows": [front],
                    "front": {"window_id": 101, "generation": 1, "frame": front["frame"], "fraction": 0.0}})

    def test_a_walk_under_way_when_the_user_starts_to_type_goes_on(self):
        self.do("walk")
        [walk] = [m["behavior_id"] for m in self.sent if m["type"] == "short_walk"]
        self.step(typing=True)
        self.step(typing=True)
        self.assertEqual([c for c in self.cancels() if c[0] == walk], [])
        self.assertIn(walk, self.unity)

    def test_while_the_user_types_she_walks_on_her_own_only_beside_the_window(self):
        for side, walks in (("left", True), ("right", False)):
            with self.subTest(side=side):
                step = {"kind": "step", "side": side, "strides": 1.0}
                own = director._spec("short_walk", step, "tick", "routine:walk", 0, ("full_body",), ("user_drag",), 60.0)
                self.assertEqual(not self.spatial.typing_bars(own, situation(typing=True)), walks)
                asked = {**own, "trigger": {"source": "agent", "event": "avatar_move"}}
                self.assertFalse(self.spatial.typing_bars(asked, situation(typing=True)), "a walk she was asked for")

    def test_on_her_own_she_walks_beside_the_front_window_or_not_at_all(self):
        shut = body(rev=2)
        shut["places"]["walk"]["free_left"] = 0
        shut["places"]["stage"] = {"width_m": 2, "z0_m": 3, "far_m": 2, "x_m": -.8, "depth_m": 0}
        for typing in (True, False):
            for name, state, walks in (("room on her left", None, ["left"]), ("only a spot across the window", shut, [])):
                with self.subTest(name, typing=typing):
                    self.setUp()
                    self.connect("demo", {"short_walk": True, "short_walk@stage": True})
                    self.spatial.body_report(state or body(rev=2))
                    self.use(Prefer("right"))
                    self.do("walk", typing=typing)
                    self.assertEqual([m["target"].get("side", "stage") for m in self.sent if m["type"] == "short_walk"], walks)

    def test_typing_leaves_her_on_a_window_top_and_starts_no_new_seat_there(self):
        self.spatial.body_report({**BODY, "rev": 2})
        self.do("window_top")
        [sit] = [m["behavior_id"] for m in self.sent if m["type"] == "sit"]
        self.step(typing=True)
        self.step(30, typing=True)
        self.assertIn(sit, self.unity)
        self.receipt(sit, "completed")
        self.do("window_top", typing=True)
        self.assertEqual([m["behavior_id"] for m in self.sent if m["type"] == "sit"], [sit])
        self.do("window_top", typing=False)
        self.assertEqual(len([m for m in self.sent if m["type"] == "sit"]), 2)


class AfterCoverTest(DirectedCase):
    def test_once_a_cover_is_gone_only_her_own_walks_wait(self):
        self.do("walk", 1.0)
        self.receipt(self.sent[-1]["behavior_id"], "completed")
        sent = len(self.sent)
        self.spatial.body_report(body("give_way", rev=2))
        self.do("walk")
        self.assertEqual(len(self.sent), sent, "covered, she starts nothing")
        self.spatial.body_report(body(rev=3))
        self.step(1.0)
        self.assertEqual(self.spatial.offer({**perform(self.generation), "asked": True}), (True, None))
        self.flush()
        for _ in range(6):
            self.do("walk")
        self.assertNotIn("short_walk", [m["type"] for m in self.sent[sent:]])
        self.receipt(next(m["behavior_id"] for m in self.sent[sent:] if m["type"] == "perform"), "completed")
        self.step(5.0)
        self.do("walk")
        self.assertIn("short_walk", [m["type"] for m in self.sent[sent:]])
