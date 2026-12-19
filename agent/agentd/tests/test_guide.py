"""The guide (character/guide.py): what of a turn's control snapshot she frames on screen, as feed `annotations` events."""
import math
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401

from character.guide import Guide  # noqa: E402
from character_agent.services.semantic import MARKER  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from support import deny_blacklist, wait_for  # noqa: E402
import test_capture  # noqa: E402
import test_server  # noqa: E402
from tool_gateway.computer_use import ComputerUseError  # noqa: E402

TREE = "1 window 设置\n\t2 button 保存\n\t3 button 取消\n\t4 textfield 名称\n\t5 checkbox 自动保存"


def observed(lines=5, snapshot_id="snap-1", window_id=42):
    """A desktop_observe result of a window with a control per tree line, each 30 points below the last."""
    return {"snapshot_id": snapshot_id, "target": {"bundle_id": "com.example.app", "pid": 7, "window_id": window_id},
            "tree": "\n".join(TREE.split("\n")[:lines]), "mode": "full", "lines": lines, "truncated": False,
            "elements": [{"element_id": str(n), "role": "button", "native_role": "AXButton", "enabled": True,
                          "actions": ["press"], "bounds": {"x": 10, "y": 30 * n, "width": 80, "height": 24}}
                         for n in range(1, lines + 1)],
            "focused": None, "selected_text": None, "pointer": None}


class FakeClient:
    """ComputerControlClient's calls and snapshot table, from canned observe results."""
    config, session_id = None, "guide"  # no endpoint: a release of its session goes nowhere

    def __init__(self, *results):
        from tool_gateway.computer_use import snapshot_elements
        self.results, self.calls, self.snapshots, self._elements = list(results), [], {}, snapshot_elements

    def call(self, method, params, *, timeout=None, wait_for_permission=None):
        self.calls.append((method, params, timeout))
        result = self.results.pop(0)
        if isinstance(result, Exception):
            raise result
        self.snapshots[result["snapshot_id"]] = {"target": result["target"], "elements": self._elements(result["elements"])}
        return result

    def element_rect(self, snapshot_id, element_id):
        snapshot = self.snapshots.get(snapshot_id)
        place = snapshot["elements"].get(element_id, {}).get("bounds") if snapshot else None
        return (dict(place), snapshot["target"]) if place else None

    def snapshot(self, snapshot_id):
        return self.snapshots.get(snapshot_id)


class FakeTimer:
    def __init__(self, seconds, fn):
        self.seconds, self.fn, self.cancelled, self.daemon = seconds, fn, False, False
        FakeTimer.made.append(self)

    def start(self):
        pass

    def cancel(self):
        self.cancelled = True

    made = []


def shell_accepts(body):
    """annotations.ts parseAnnotations: (kept annotations, invalid, extra) by its field rules."""
    finite = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
    kept, invalid, extra = [], 0, 0
    for a in body.get("annotations", []):
        r, text = a.get("rect"), a.get("text")
        ok = isinstance(a.get("id"), str) and 0 < len(a["id"]) <= 64 \
            and a.get("kind") in ("box", "ring", "arrow", "label", "pointer") \
            and isinstance(r, dict) and all(finite(r.get(k)) for k in ("x", "y", "width", "height")) \
            and r["width"] > 0 and r["height"] > 0 \
            and (a["kind"] != "arrow" or isinstance(a.get("from"), dict)) \
            and ("from" not in a or all(finite(a["from"].get(k)) for k in ("x", "y"))) \
            and (text is None and a["kind"] != "label" or isinstance(text, str) and 0 < len(text) <= 80) \
            and (a.get("window_id") is None or type(a["window_id"]) is int and a["window_id"] > 0) \
            and (a.get("draw_ms") is None or finite(a["draw_ms"]) and 0 <= a["draw_ms"] <= 2000)
        if not ok or any(b["id"] == a["id"] for b in kept):
            invalid += 1
        elif len(kept) == 8:
            extra += 1
        else:
            kept.append(a)
    return kept, invalid, extra


class GuideTest(unittest.TestCase):
    def setUp(self):
        FakeTimer.made = []
        self.events = []
        self.client = FakeClient(observed())
        self.guide = Guide(lambda event, data: self.events.append((event, data)), timer=FakeTimer)
        self.guide.client = self.client
        self.changes = []
        self.guide.on_change(self.changes.append)
        self.snapshot = self.guide.observe({"pid": 7, "window_id": 42})

    def shown(self, n=-1):
        event, data = self.events[n]
        self.assertEqual(event, "annotations")
        return data["annotations"]

    def test_observe_asks_for_the_windows_text_without_an_image_and_gives_the_model_its_numbered_tree(self):
        (snapshot_id, text), about = self.snapshot
        self.assertEqual((snapshot_id, about), ("snap-1", {"lines": 5}))
        self.assertEqual(self.client.calls, [("desktop_observe", {"target": {"pid": 7, "window_id": 42},
                                                                  "include_text": True, "fresh": True}, 2.5)])
        self.assertTrue(text.startswith("app com.example.app | window 42 | snapshot snap-1"))
        self.assertIn("\t3 button 取消", text)

    def test_each_way_to_no_snapshot_logs_one_line_and_names_its_reason(self):
        nameless = {**observed(), "snapshot_id": None}
        cases = ((observed(lines=2), {"reason": "too_few_lines", "lines": 2}, "guide snapshot none: 2 lines, under 3"),
                 (ComputerUseError("permission_required", "no"), {"reason": "refused", "code": "permission_required"},
                  "guide snapshot refused: permission_required"),
                 (ComputerUseError("bridge_timeout", "late"), {"reason": "timeout"},
                  "guide snapshot none: no answer in 2.5 s"),
                 (nameless, {"reason": "no_snapshot"}, "guide snapshot none: no snapshot_id"),
                 (None, {"reason": "no_client"}, "guide snapshot none: no control client"))
        for result, about, line in cases:
            with self.subTest(about=about):
                self.guide.client = None if result is None else FakeClient(result)
                with self.assertLogs("character.guide", "INFO") as logged:
                    self.assertEqual(self.guide.observe({"pid": 7, "window_id": 42}), (None, about))
                self.assertEqual(logged.output, [f"INFO:character.guide:{line}"])

    def test_a_shown_line_is_a_box_and_the_pointer_on_its_window_in_a_form_the_shell_takes(self):
        self.assertTrue(self.guide.show("snap-1", "3"))
        kept, invalid, extra = shell_accepts(self.events[-1][1])
        self.assertEqual((len(kept), invalid, extra), (2, 0, 0))
        rect = {"x": 10, "y": 90, "width": 80, "height": 24}
        self.assertEqual([(a["kind"], a["rect"], a["window_id"], a["draw_ms"]) for a in kept],
                         [("box", rect, 42, 350), ("pointer", rect, 42, 350)])
        self.assertNotIn("from", kept[1])  # the shell starts it at her body
        self.assertEqual(self.changes, [{"window_id": 42, "rect": rect,
                                         "target": {"bundle_id": "com.example.app", "pid": 7, "window_id": 42}}])

    def test_the_last_place_keeps_its_box_and_the_one_pointer_moves_to_the_new_one(self):
        self.guide.show("snap-1", "2")
        self.guide.show("snap-1", "4")
        listed = self.shown()
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in listed], [("box", 60), ("box", 120), ("pointer", 120)])
        self.assertEqual(len({a["id"] for a in listed}), 3)

    def test_past_six_places_the_oldest_goes(self):
        self.client.snapshots["snap-1"]["elements"].update(
            {str(n): {"bounds": {"x": 10, "y": 30 * n, "width": 80, "height": 24}} for n in range(6, 9)})
        for n in range(1, 9):
            self.guide.show("snap-1", str(n))
        listed = self.shown()
        self.assertEqual([a["rect"]["y"] for a in listed if a["kind"] == "box"], [30 * n for n in range(3, 9)])
        self.assertEqual(shell_accepts(self.events[-1][1])[1:], (0, 0))

    def test_her_places_and_a_live_session_s_marks_fit_the_shell_s_list_with_the_newest_mark(self):
        self.guide.show("snap-1", "2")
        self.guide.show("snap-1", "4")
        for n in range(8):
            self.guide.mark(self, f"ring-{n}", "ring", 42, {"x": 10 * n, "y": 5, "width": 8, "height": 8})
        kept, invalid, extra = shell_accepts(self.events[-1][1])
        self.assertEqual((len(kept), invalid, extra), (8, 0, 0))
        self.assertEqual([a["kind"] for a in kept[:3]], ["box", "box", "pointer"])
        self.assertEqual(kept[-1]["rect"]["x"], 70)  # the newest mark

    def test_a_caption_after_a_pointed_box_and_its_pointer_leaves_the_place_on_the_box_s_target(self):
        rect = {"x": 10, "y": 90, "width": 80, "height": 24}
        box = {"pid": 7, "window_id": 42, "bounds": {"x": 0, "y": 0, "width": 400, "height": 300}}
        self.guide.mark(self, ("action", "target"), "box", 42, rect, target=box, gesture="live")
        self.guide.mark(self, ("action", "pointer"), "pointer", 42, rect, duration=140)
        self.guide.mark(self, "memo", "note", 42, {**rect, "y": 200}, "复核两笔", target={**box, "window_id": 43})
        self.assertEqual(self.changes[-1]["target"], box)

    def test_an_annotation_the_shell_reports_gone_is_not_in_the_next_list(self):
        self.guide.show("snap-1", "2")
        first_box = self.shown()[0]["id"]
        self.assertTrue(self.guide.gone(first_box, "user"))
        self.assertFalse(self.guide.gone(first_box, "user"))
        self.guide.show("snap-1", "4")
        self.assertNotIn(first_box, [a["id"] for a in self.shown()])
        self.assertEqual([a["kind"] for a in self.shown()], ["box", "pointer"])

    def test_a_list_carries_the_style_dress_gives_at_its_sending_and_no_style_key_without_one(self):
        self.guide.show("snap-1", "2")
        self.assertNotIn("style", self.events[-1][1])
        ink = {"stroke": "ink", "color": "#1c1a17"}
        worn = [ink]
        self.guide.dress(lambda: worn[0])
        self.guide.show("snap-1", "3")
        self.assertEqual(self.events[-1][1]["style"], ink)
        self.assertEqual(shell_accepts(self.events[-1][1])[1:], (0, 0))
        worn[0] = None  # the next character declares none
        self.guide.show("snap-1", "4")
        self.assertNotIn("style", self.events[-1][1])

    def test_the_pointed_places_box_or_pointer_going_ends_the_current_target(self):
        self.guide.show("snap-1", "2")
        pointer = self.shown()[-1]["id"]
        self.guide.gone(pointer, "window_gone")
        self.assertEqual(self.changes[-1], None)

    def test_a_line_without_a_place_or_a_snapshot_gone_shows_nothing(self):
        self.client.snapshots["snap-1"]["elements"]["5"]["bounds"] = None
        self.assertFalse(self.guide.show("snap-1", "5"))
        self.assertFalse(self.guide.show("snap-1", "99"))
        self.assertFalse(self.guide.show("snap-gone", "2"))
        self.assertEqual((self.events, self.changes), ([], []))

    def test_clear_takes_all_down_once(self):
        self.guide.show("snap-1", "2")
        self.guide.clear("user_spoke")
        self.assertEqual((self.shown(), self.changes[-1]), ([], None))
        count = len(self.events)
        self.guide.clear("user_spoke")
        self.assertEqual(len(self.events), count)

    def test_a_cued_clause_shows_its_lines_in_order_when_it_starts_playing_and_only_once(self):
        self.guide.cue("s2", "snap-1", ["2", "4"])
        self.assertEqual(self.events, [])
        self.guide.reached("s1")
        self.assertEqual(self.events, [])
        self.guide.reached("s2")
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in self.shown()], [("box", 60), ("box", 120), ("pointer", 120)])
        count = len(self.events)
        self.guide.reached("s2")
        self.assertEqual(len(self.events), count)

    def test_clear_drops_the_cues_still_to_play(self):
        self.guide.cue("s2", "snap-1", ["2"])
        self.guide.clear("user_spoke")
        self.guide.reached("s2")
        self.assertEqual(self.events, [])

    def test_a_press_in_one_of_her_boxes_reaches_whoever_listens_until_they_stop(self):
        self.guide.show("snap-1", "3")
        box, pointer = (a["id"] for a in self.shown())
        heard = []
        stop = self.guide.listen(heard.append)
        self.assertTrue(self.guide.pressed(box))
        self.assertEqual(heard, [{"window_id": 42, "snapshot_id": "snap-1", "element_id": "3"}])
        self.assertFalse(self.guide.pressed(pointer))
        self.assertFalse(self.guide.pressed("g99-box"))
        stop()
        self.assertFalse(self.guide.pressed(box))
        self.assertEqual(len(heard), 1)

    def test_a_press_before_anyone_listens_is_kept_for_the_next_listener_of_that_box(self):
        self.guide.show("snap-1", "3")
        box = self.shown()[0]["id"]
        self.assertFalse(self.guide.pressed(box))
        heard, later = [], []
        self.guide.listen(heard.append)
        self.assertEqual(heard, [{"window_id": 42, "snapshot_id": "snap-1", "element_id": "3"}])
        self.guide.listen(later.append)
        self.assertEqual(later, [])

    def test_after_the_turn_ends_all_goes_six_seconds_after_the_last_place_shown(self):
        self.guide.show("snap-1", "2")
        self.guide.settle()
        self.assertEqual(FakeTimer.made[-1].seconds, 6.0)
        self.guide.show("snap-1", "4")  # a clause that started playing after the line's text ended
        self.assertTrue(FakeTimer.made[0].cancelled)
        FakeTimer.made[0].fn()
        self.assertEqual(len(self.shown()), 3)
        FakeTimer.made[-1].fn()
        self.assertEqual(self.shown(), [])

    def test_a_linger_that_fires_as_the_next_place_goes_up_leaves_that_place_up(self):
        self.guide.show("snap-1", "2")
        self.guide.settle()
        old = FakeTimer.made[-1]
        clear = self.guide.clear

        def late_clear(*args, **kwargs):  # the next place goes up once the old timer let go of the lock
            self.guide.show("snap-1", "4")
            return clear(*args, **kwargs)
        self.guide.clear = late_clear
        old.fn()
        del self.guide.clear
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in self.shown()], [("box", 60), ("box", 120), ("pointer", 120)])
        FakeTimer.made[-1].fn()
        self.assertEqual(self.shown(), [])

    def test_a_turn_that_never_ends_takes_its_places_and_cues_down_after_the_longest_wait_for_the_user_and_a_linger(self):
        self.guide.show("snap-1", "2")
        self.guide.cue("s1", "snap-1", ["4"])
        live = [t for t in FakeTimer.made if not t.cancelled]
        self.assertEqual([t.seconds for t in live], [126.0])
        live[0].fn()
        self.assertEqual((self.shown(), self.changes[-1]), ([], None))
        self.guide.reached("s1")
        self.assertEqual(self.shown(), [])

    def test_a_turn_that_no_longer_owns_the_guide_neither_cues_settles_nor_clears(self):
        old, new = object(), object()
        self.guide.own(old)
        self.guide.cue("s1", "snap-1", ["2"], old)
        self.guide.own(new)
        self.guide.reached("s1")
        self.assertEqual(self.events, [], "the old turn's cue is not shown")
        self.guide.show("snap-1", "3")
        self.guide.cue("s2", "snap-1", ["4"], old)
        self.guide.settle(old)
        self.guide.clear("cancelled", old)
        self.guide.reached("s2")
        self.assertEqual(([a["rect"]["y"] for a in self.shown()], [t.seconds for t in FakeTimer.made]), ([90, 90], [126.0]))
        self.guide.settle(new)
        self.assertEqual(FakeTimer.made[-1].seconds, 6.0)
        self.guide.clear("cancelled", new)
        self.assertEqual(self.shown(), [])

    def test_the_guide_gives_its_session_back_once_its_places_go_or_its_read_found_nothing(self):
        from unittest.mock import patch
        released = []
        with patch("tool_gateway.desktop.ComputerControlClient") as made:
            made.return_value.call.side_effect = lambda method, params: released.append(method)
            self.guide.show("snap-1", "2")
            self.guide.settle()
            FakeTimer.made[-1].fn()  # its linger ends
            self.assertTrue(wait_for(lambda: released == ["desktop_release"]))
            self.assertEqual(made.call_args.args[:2], (None, "guide"))
            self.guide.clear("user_spoke")
            self.guide.client = FakeClient(ComputerUseError("stopped", "the user stopped computer control"))
            self.assertEqual(self.guide.observe({"pid": 7, "window_id": 42})[0], None)
            self.assertTrue(wait_for(lambda: released == ["desktop_release"] * 2), "a stopped session is released at once")

    def test_a_clear_while_a_shown_place_is_still_being_told_leaves_its_listeners_on_no_place(self):
        told, entered, go = [], threading.Event(), threading.Event()

        def slow(target):  # the first place it hears holds its teller up
            if target is not None and not entered.is_set():
                entered.set()
                go.wait(5)
            told.append(target)
        self.guide.on_change(slow)
        show = threading.Thread(target=self.guide.show, args=("snap-1", "2"))
        show.start()
        self.assertTrue(entered.wait(5))
        clear = threading.Thread(target=self.guide.clear, args=("user_spoke",))
        clear.start()
        self.assertTrue(wait_for(lambda: self.events[-1] == ("annotations", {"annotations": []})))
        clear.join(0.2)
        go.set()
        show.join(5)
        clear.join(5)
        self.assertEqual(told[-1], None)

    def test_a_clear_between_two_lines_of_a_playing_clause_takes_the_rest_down_too(self):
        rect = self.client.element_rect

        def element_rect(snapshot_id, element_id):
            if element_id == "4":
                self.guide.clear("user_spoke")  # the user spoke while the clause's first line went up
            return rect(snapshot_id, element_id)
        self.client.element_rect = element_rect
        self.guide.cue("s1", "snap-1", ["2", "4"])
        self.guide.reached("s1")
        self.assertEqual((self.shown(), self.changes[-1]), ([], None))

    def test_a_read_waits_for_the_release_of_the_last_one_still_on_its_way(self):
        from unittest.mock import patch
        order, gate = [], threading.Event()

        def release(method, params):
            gate.wait(5)
            order.append(method)
        client = FakeClient(observed(snapshot_id="snap-2"))
        observe = client.call
        client.call = lambda method, params, **kwargs: order.append(method) or observe(method, params, **kwargs)
        with patch("tool_gateway.desktop.ComputerControlClient") as made:
            made.return_value.call.side_effect = release
            self.guide.clear("user_spoke")  # the last turn's read goes back to the shell
            self.guide.client = client
            reading = threading.Thread(target=self.guide.observe, args=({"pid": 7, "window_id": 42},))
            reading.start()
            reading.join(0.3)
            gate.set()
            reading.join(5)
            self.assertTrue(wait_for(lambda: len(order) == 2))
        self.assertEqual(order, ["desktop_release", "desktop_observe"])

    def test_after_the_turn_ends_the_clauses_still_to_play_show_and_all_goes_six_seconds_after_the_last(self):
        self.guide.cue("s1", "snap-1", ["2"])
        self.guide.cue("s2", "snap-1", ["4"])
        self.guide.reached("s1")
        self.guide.settle()  # the reply's text ended while its first clause plays
        for timer in [t for t in FakeTimer.made if not t.cancelled]:
            timer.fn()
        self.guide.reached("s2")
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in self.shown()], [("box", 60), ("box", 120), ("pointer", 120)])
        live = [t for t in FakeTimer.made if not t.cancelled]
        self.assertEqual([t.seconds for t in live], [6.0])
        live[0].fn()
        self.assertEqual(self.shown(), [])


class OnWayTest(unittest.TestCase):
    """A place she set out for and has not got to outlasts LINGER: it lingers from her arrival, or goes ON_WAY_HOLD
    seconds after she set out. A fake clock and timers fired by hand."""

    def setUp(self):
        FakeTimer.made = []
        self.events, self.now = [], [0.0]
        self.guide = Guide(lambda event, data: self.events.append(data["annotations"]), timer=FakeTimer,
                           clock=lambda: self.now[0])
        self.guide.client = FakeClient(observed())
        self.changes = []
        self.guide.on_change(self.changes.append)
        self.guide.observe({"pid": 7, "window_id": 42})
        self.guide.show("snap-1", "3")

    def fire(self, at):
        self.now[0] = at
        live = [t for t in FakeTimer.made if not t.cancelled]
        self.assertEqual(len(live), 1)
        live[0].cancelled = True
        live[0].fn()

    def test_a_place_she_is_on_her_way_to_lingers_from_her_arrival(self):
        self.now[0] = 1.0
        self.guide.arrived(self.changes[-1], on_way=True)
        self.now[0] = 2.0
        self.guide.settle()
        self.fire(8.0)
        self.assertEqual([a["kind"] for a in self.events[-1]], ["box", "pointer"])
        self.now[0] = 10.0
        self.guide.arrived(self.changes[-1])
        self.assertEqual(FakeTimer.made[-1].seconds, 6.0)
        self.fire(16.0)
        self.assertEqual(self.events[-1], [])

    def test_a_place_she_never_gets_to_goes_fifteen_seconds_after_she_set_out(self):
        self.guide.arrived(self.changes[-1], on_way=True)
        self.guide.settle()
        self.fire(6.0)
        self.assertEqual(len(self.events[-1]), 2)
        self.assertEqual(FakeTimer.made[-1].seconds, 9.0)
        self.fire(15.0)
        self.assertEqual(self.events[-1], [])

    def test_a_place_the_user_closes_while_she_is_on_her_way_goes_at_once(self):
        self.guide.arrived(self.changes[-1], on_way=True)
        self.guide.settle()
        box = self.events[-1][0]["id"]
        self.assertTrue(self.guide.gone(box, "user"))
        self.assertIsNone(self.changes[-1])
        self.assertFalse(self.guide.gone(box, "user"))
        self.fire(6.0)
        self.assertEqual([t for t in FakeTimer.made if not t.cancelled], [], "nothing is held for it")


class ActTest(unittest.TestCase):
    """before_act / after_act: the place of an act framed before it runs, held until she gets there or the wait ends,
    and taken down shortly after it ran. A fake clock: waits advance it and never sleep."""

    def setUp(self):
        FakeTimer.made = []
        self.events, self.now, self.waits, self.hooks = [], [0.0], [], []
        self.guide = Guide(lambda event, data: self.events.append(data["annotations"]), timer=FakeTimer,
                           clock=lambda: self.now[0], wait=self.wait)
        self.guide.client = FakeClient(observed())
        self.changes = []
        self.guide.on_change(self.changes.append)
        self.guide.observe({"pid": 7, "window_id": 42})

    def wait(self, event, seconds):
        self.waits.append(seconds)
        if self.hooks:
            self.hooks.pop(0)()
        if event.is_set():
            return True
        self.now[0] += seconds
        return False

    def arrive(self):
        self.hooks.append(lambda: self.guide.arrived(self.changes[-1]))

    def test_an_acts_control_or_spot_is_framed_without_text_and_the_pointer_flies_to_it(self):
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        rect = {"x": 10, "y": 90, "width": 80, "height": 24}
        self.assertEqual([(a["kind"], a["rect"], a["window_id"], a.get("text")) for a in self.events[-1]],
                         [("box", rect, 42, None), ("pointer", rect, 42, None)])
        self.assertEqual(self.changes[-1]["rect"], rect)
        self.guide.after_act()
        self.assertTrue(self.guide.before_act("snap-1", point=(50, 100)))
        spot = {"x": 38, "y": 88, "width": 24, "height": 24}
        self.assertEqual([(a["kind"], a["rect"]) for a in self.events[-1]][-2:], [("box", spot), ("pointer", spot)])
        self.assertEqual(shell_accepts({"annotations": self.events[-1]})[1:], (0, 0))

    def test_a_snapshot_the_shell_no_longer_takes_frames_neither_an_acts_place_nor_a_cue(self):
        from tool_gateway.computer_use import ComputerControlClient, snapshot_elements
        client = self.guide.client = ComputerControlClient(None, "guide")
        result = observed()
        client.snapshots["snap-1"] = {"target": result["target"], "elements": snapshot_elements(result["elements"]),
                                      "expires": time.monotonic() - 1}  # expired, or replaced by a later read
        self.assertFalse(self.guide.before_act("snap-1", point=(50, 100)))
        self.assertFalse(self.guide.before_act("snap-1", "3"))
        self.guide.cue("s1", "snap-1", ["3"])
        self.guide.reached("s1")
        self.assertEqual((self.events, self.changes), ([], []))

    def test_her_arrival_ends_the_wait_at_once(self):
        self.guide.attend(lambda: True)
        self.arrive()
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertEqual((self.now[0], len(self.waits)), (0.0, 1))

    def test_without_her_arrival_the_act_waits_one_and_a_half_seconds(self):
        self.guide.attend(lambda: True)
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertAlmostEqual(self.now[0], 1.5)

    def test_once_she_sets_out_for_its_place_the_act_waits_up_to_six_seconds(self):
        self.guide.attend(lambda: True)
        self.hooks.append(lambda: self.guide.arrived(self.changes[-1], on_way=True))
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertAlmostEqual(self.now[0], 6.0)

    def test_her_arrival_after_she_set_out_ends_the_wait_then(self):
        self.guide.attend(lambda: True)
        self.hooks += [lambda: self.guide.arrived(self.changes[-1], on_way=True)] + [lambda: None] * 59 \
            + [lambda: self.guide.arrived(self.changes[-1])]
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertAlmostEqual(self.now[0], 3.0)

    def test_an_act_on_a_place_she_set_out_for_before_it_waits_up_to_six_seconds_too(self):
        self.guide.attend(lambda: True)
        self.guide.show("snap-1", "3")
        self.guide.arrived(self.changes[-1], on_way=True)
        self.guide.before_act("snap-1", "3")
        self.assertAlmostEqual(self.now[0], 6.0)
        self.guide.after_act()
        self.guide.clear("guide_end")
        self.now[0] = 0.0
        self.guide.before_act("snap-1", "3")
        self.assertAlmostEqual(self.now[0], 1.5, msg="a new pointing waits as long as before she set out")

    def test_an_acts_place_tells_the_director_it_is_an_act(self):
        self.guide.show("snap-1", "3")
        self.assertNotIn("act", self.changes[-1])
        self.guide.before_act("snap-1", "3")
        self.assertEqual({**self.changes[-1], "act": True}, self.changes[-1])

    def test_her_units_arrival_ends_the_wait_but_she_has_not_been_to_its_window(self):
        self.guide.attend(lambda: True)
        self.hooks += [lambda: self.guide.arrived(self.changes[-1], on_way=True), lambda: None,
                       lambda: self.guide.arrived(self.changes[-1], unit=True)]
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertAlmostEqual(self.now[0], 0.1)
        self.guide.after_act()
        self.now[0] = 0.0
        self.guide.before_act("snap-1", "4")
        self.assertAlmostEqual(self.now[0], 1.5, msg="an act on that window waits for her or her unit again")

    def test_a_unit_that_will_not_get_there_ends_the_wait_and_its_reason_is_logged(self):
        self.guide.attend(lambda: True)
        self.hooks += [lambda: self.guide.arrived(self.changes[-1], on_way=True),
                       lambda: self.guide.arrived(self.changes[-1], unit=True, why="occluded")]
        with self.assertLogs("character.guide", "INFO") as logged:
            self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertAlmostEqual(self.now[0], 0.05)
        self.assertEqual(logged.output, ["INFO:character.guide:guide act: her unit does not get there: occluded"])

    def test_a_unit_called_back_from_the_place_it_got_to_is_logged_apart_from_one_that_did_not_get_there(self):
        self.guide.attend(lambda: True)
        self.hooks += [lambda: self.guide.arrived(self.changes[-1], on_way=True),
                       lambda: self.guide.arrived(self.changes[-1], unit=True)]
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        with self.assertLogs("character.guide", "INFO") as logged:
            self.guide.arrived(self.changes[-1], unit=True, why="interrupted")
        self.assertEqual(logged.output, ["INFO:character.guide:guide act: her unit is called back from there: interrupted"])

    def test_an_act_that_did_not_run_calls_her_unit_back_at_once(self):
        self.guide.show("snap-1", "2", "先看这里")
        self.guide.before_act("snap-1", "4")
        self.guide.after_act(ran=False)
        self.assertIsNone(self.changes[-1], "the pointing ends now, which calls her unit back")
        self.assertEqual(len(self.events[-1]), 3, "the boxes stay as after an act that ran")
        FakeTimer.made[-1].fn()
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in self.events[-1]], [("box", 60)])

    def test_an_arrival_that_does_not_come_in_time_is_logged_and_the_act_goes(self):
        self.guide.attend(lambda: True)
        self.hooks.append(lambda: self.guide.arrived(self.changes[-1], on_way=True))
        with self.assertLogs("character.guide", "INFO") as logged:
            self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertEqual(logged.output, ["INFO:character.guide:guide act: no arrival in 6.0 s"])

    def test_with_no_one_to_arrive_or_her_hidden_it_waits_for_the_pointers_flight_alone(self):
        self.assertTrue(self.guide.before_act("snap-1", "3"))
        self.assertAlmostEqual(self.now[0], 0.35)
        self.guide.attend(lambda: False)
        self.now[0] = 0.0
        self.assertTrue(self.guide.before_act("snap-1", "4"))
        self.assertAlmostEqual(self.now[0], 0.35)

    def test_once_she_got_to_a_window_its_next_act_waits_for_the_pointers_flight_alone(self):
        self.guide.attend(lambda: True)
        self.arrive()
        self.guide.before_act("snap-1", "3")
        self.guide.after_act()
        self.assertTrue(self.guide.before_act("snap-1", "4"))
        self.assertAlmostEqual(self.now[0], 0.35)
        self.guide.after_act()
        self.guide.clear("guide_end")
        self.now[0] = 0.0
        self.guide.before_act("snap-1", "2")
        self.assertAlmostEqual(self.now[0], 1.5, msg="a new pointing waits for her again")

    def test_a_gone_snapshot_or_a_line_without_a_place_frames_nothing_and_waits_not(self):
        self.guide.attend(lambda: True)
        self.assertFalse(self.guide.before_act("gone", "3"))
        self.assertFalse(self.guide.before_act("snap-1", "99"))
        self.assertFalse(self.guide.before_act("gone", point=(5, 5)))
        self.assertEqual((self.events, self.waits), ([], []))
        self.guide.after_act()
        self.assertEqual(FakeTimer.made, [])

    def test_a_turn_that_ends_while_she_goes_ends_the_wait_at_once(self):
        self.guide.attend(lambda: True)
        current = [True]
        self.hooks.append(lambda: current.__setitem__(0, False))
        self.assertTrue(self.guide.before_act("snap-1", "3", is_current=lambda: current[0]))
        self.assertLess(self.now[0], 0.1)

    def test_after_the_act_its_place_alone_goes_shortly_after(self):
        self.guide.show("snap-1", "2", "先看这里")
        self.guide.before_act("snap-1", "4")
        self.guide.after_act()
        timer = FakeTimer.made[-1]
        self.assertEqual(timer.seconds, 0.6)
        self.assertEqual(len(self.events[-1]), 3, "it stays until then")
        timer.fn()
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in self.events[-1]], [("box", 60)])
        self.assertIsNone(self.changes[-1])


REPLY =["[intent:explain]先看左边的列表。", "[point:#3]点这里就能取消。"]


class PlayedRelay(test_server.FakeRelay):
    """FakeRelay taking the renderer's playback receipts."""
    host = "local"

    def receipt(self, speech_id, state, sample, rate, reason=None):
        return True, None

    def turn_of(self, speech_id):
        return self.turns[self.clauses[speech_id][0]]


class SeenLines(test_server.KernelLines):
    """KernelLines recording the trace and the look each line is prepared with."""

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        self.seen = (trace, wait, refused)
        return super().prepare(line_id, text, cancel, generation, source, trace, wait, refused, **options)


class GuideTurnTest(test_server.FeedServerCase):
    request, lines_until_final = test_server.SayTest.request, test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        FakeTimer.made = []
        self.server.character_agent = SeenLines(self.server)
        self.server.speech = PlayedRelay()
        self.server.mouth = test_server.FakeMouth(REPLY)
        # Its look asks for an image that never comes: a line waiting for it would wait LOOK_WAIT.
        self.server.capture = CaptureManager(self.server.feed, Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json")),
                                             lambda: {**test_capture.CODE, "pid": 7}, None, vision=test_capture.FakeVision())
        self.server.guide = Guide(self.server.feed.publish, timer=FakeTimer)
        self.client = self.server.guide.client = FakeClient(observed(window_id=2))

    def look(self, text="这个怎么弄", **body):
        conn, response = self.open_feed()
        status, said = self.request("POST", "/say", {"text": text, **(body or {"look": True})})
        self.assertEqual(status, 202)
        events = self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        return said, events

    def annotations(self):
        return [i["data"]["annotations"] for i in self.server.feed.since(0) if i["event"] == "annotations"]

    def clause_ids(self):
        return sorted(self.server.speech.clauses, key=lambda s: self.server.speech.clauses[s][1])

    def test_a_look_reads_the_windows_controls_into_the_turn_and_frames_a_line_when_its_clause_starts_playing(self):
        said, _ = self.look()
        trace, wait, refused = self.server.character_agent.seen
        self.assertEqual(self.client.calls, [("desktop_observe", {"target": {"pid": 7, "window_id": 2},
                                                                  "include_text": True, "fresh": True}, 2.5)])
        self.assertEqual((trace["snapshot_id"], refused), ("snap-1", None))
        self.assertIn("\t3 button 取消", trace["controls"])
        first, second = self.clause_ids()
        self.assertEqual(self.annotations(), [])
        self.server.playback(first, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])
        self.server.playback(second, "started", 0, 32000, None)
        [shown] = self.annotations()
        rect = {"x": 10, "y": 90, "width": 80, "height": 24}
        self.assertEqual([(a["kind"], a["rect"], a["window_id"]) for a in shown], [("box", rect, 2), ("pointer", rect, 2)])
        FakeTimer.made[-1].fn()  # six seconds after
        self.assertEqual(self.annotations()[-1], [])

    def test_the_users_next_line_takes_them_down_at_once(self):
        self.look()
        self.server.playback(self.clause_ids()[1], "started", 0, 32000, None)
        self.assertEqual(len(self.annotations()), 1)
        self.server.mouth = test_server.FakeMouth(["[intent:acknowledge]好。"])
        self.assertEqual(self.request("POST", "/say", {"text": "好的"})[0], 202)
        self.assertEqual(self.annotations()[-1], [])

    def test_a_line_shown_only_as_text_frames_it_as_its_text_shows(self):
        self.assertEqual(self.request("POST", "/say", {"text": "静音"}), (200, {"command": "mute"}))
        self.look()
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])

    def test_a_clause_whose_synthesis_fails_frames_its_lines_at_once_as_its_text_is_already_shown(self):
        self.look()
        first, second = self.clause_ids()
        self.server.on_speech_event("speech.failed", first, {"reason": "engine_failed:sidecar_not_ready"})
        self.assertEqual(self.annotations(), [])
        self.server.on_speech_event("speech.failed", second, {"reason": "engine_failed:sidecar_not_ready"})
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])
        self.server.playback(second, "started", 0, 32000, None)
        self.assertEqual(len(self.annotations()), 1, "framed once")

    def test_a_clause_that_fails_before_its_cue_is_set_still_frames_its_lines(self):
        server = self.server

        class FailingRelay(PlayedRelay):
            def add_clause(self, utterance_id, text, text_language=None, *, emotion=None):
                speech_id = super().add_clause(utterance_id, text, text_language, emotion=emotion)
                server.on_speech_event("speech.failed", speech_id, {"reason": "timeout"})
                return speech_id
        self.server.speech = FailingRelay()
        self.look()
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])

    def test_a_clause_whose_playback_fails_frames_its_lines_and_one_that_started_is_not_framed_again(self):
        self.look()
        first, second = self.clause_ids()
        self.server.playback(second, "failed", 0, 32000, "no_output_device")
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])
        self.server.playback(second, "started", 0, 32000, None)
        self.server.on_speech_event("speech.failed", second, {"reason": "timeout"})
        self.assertEqual(len(self.annotations()), 1)

    def test_a_cancelled_turn_frames_nothing_when_its_clauses_fail_or_start_after(self):
        self.look()
        self.server.cancel_turn("client_cancel")
        for speech_id in self.clause_ids():
            self.server.on_speech_event("speech.failed", speech_id, {"reason": "timeout"})
            self.server.playback(speech_id, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])

    def test_in_a_meeting_or_quiet_the_look_reads_no_controls_and_frames_nothing(self):
        self.server.set_meeting(True)
        self.server.capture.vision = None
        self.look()
        self.assertEqual(self.client.calls, [])
        for speech_id in self.clause_ids():
            self.server.playback(speech_id, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])

    def test_the_turns_context_lists_its_control_snapshot_or_why_it_has_none(self):
        self.look()
        trace = self.server.character_agent.seen[0]
        self.server._context_assembled(trace, [], [])
        [item] = self.server._assembled[1]
        self.assertEqual({k: item[k] for k in ("type", "observation_id", "lines")}, {"type": "controls",
                         "observation_id": "snap-1", "lines": 5})
        self.server.capture.vision = None
        self.server.guide.client = FakeClient(observed(lines=2, window_id=2))
        self.look()
        trace = self.server.character_agent.seen[0]
        self.server._context_assembled(trace, [], [])
        [item] = self.server._assembled[1]
        self.assertEqual({k: v for k, v in item.items() if k != "at"},
                         {"type": "controls", "observation_id": None, "reason": "too_few_lines", "lines": 2})

    def test_the_point_marker_is_neither_shown_spoken_nor_kept(self):
        rows = []
        self.server.history = SimpleNamespace(record=lambda **row: rows.append(row), conversations=SimpleNamespace(active=None))
        _, events = self.look()
        self.assertEqual("".join(e["text_delta"] for e in events), "先看左边的列表。点这里就能取消。")
        self.assertEqual([c[2] for c in self.server.speech.calls if c[0] == "speak"], ["先看左边的列表。", "点这里就能取消。"])
        self.assertEqual(rows[-1]["reply"], "先看左边的列表。点这里就能取消。")
        self.assertEqual(MARKER.sub("", "".join(REPLY)), "先看左边的列表。点这里就能取消。")

    def test_without_a_snapshot_the_turn_runs_as_before_and_frames_nothing(self):
        self.server.capture.vision = None  # its look is refused at once
        for failure in (ComputerUseError("bridge_unavailable", "no"), observed(lines=2, window_id=2)):
            self.server.guide.client = FakeClient(failure)
            self.look()
            trace, _, refused = self.server.character_agent.seen
            self.assertEqual((trace.get("snapshot_id"), refused), (None, "vision_off"))
            for speech_id in self.clause_ids():
                self.server.playback(speech_id, "started", 0, 32000, None)
            self.assertEqual(self.annotations(), [])
            self.assertEqual(self.server.mouth.calls[-1][0], "这个怎么弄")

    def test_a_look_before_the_focus_settles_reads_the_window_of_the_latest_attention_beat(self):
        self.server.capture.focus = lambda: None
        self.server.attention = SimpleNamespace(dwell=lambda: (100.0, 0.4, {"app": "Mail", "pid": 9, "window_id": 2}))
        self.look()
        self.assertEqual(self.client.calls, [("desktop_observe", {"target": {"pid": 9, "window_id": 2},
                                                                  "include_text": True, "fresh": True}, 2.5)])
        self.assertIn("\t3 button 取消", self.server.character_agent.seen[0]["controls"])

    def test_a_look_with_no_focus_and_no_attention_beat_reads_no_controls(self):
        self.server.capture.focus = lambda: None
        for attention in (None, SimpleNamespace(dwell=lambda: None),
                          SimpleNamespace(dwell=lambda: (100.0, 0.4, {"app": "<hidden>"}))):
            self.server.attention = attention
            self.look()
            self.assertEqual(self.client.calls, [])
            self.assertIsNone(self.server.character_agent.seen[0].get("controls"))

    def test_a_voice_line_about_a_window_nothing_may_be_read_of_runs_without_its_screen(self):
        self.server.capture.secure_input(True)
        self.server.guide.client = FakeClient(ComputerUseError("secure_input", "secure event input is on"))
        conn, response = self.open_feed()
        status, _ = self.request("POST", "/say", {"text": "这个怎么弄", "source": "voice",
                                                  "look_window": {"window_id": 2, "pid": 7}})
        self.assertEqual(status, 202)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        trace, wait, refused = self.server.character_agent.seen
        self.assertEqual((trace.get("snapshot_id"), wait, refused), (None, None, "secure_input"))
        self.assertEqual(self.server.mouth.calls[-1][0], "这个怎么弄")

    def test_a_look_capture_refuses_for_privacy_reads_no_controls_and_one_over_its_image_budget_still_does(self):
        capture = self.server.capture
        capture.budget.per_day = 0  # the look's image is over the daily cap
        self.look()
        self.assertEqual((self.server.character_agent.seen[0]["snapshot_id"], len(self.client.calls)), ("snap-1", 1))
        capture.budget.per_day = 1500
        self.client = self.server.guide.client = FakeClient(observed(window_id=5))
        # Window text sharing is off: capture refuses its text, and turning screen reading on let her read its controls.
        self.look(look_window={"window_id": 5, "pid": 7})
        trace, _, refused = self.server.character_agent.seen
        self.assertEqual((refused, trace.get("snapshot_id"), len(self.client.calls)), (None, "snap-1", 1))
        capture.text(test_capture.text(test_capture.CODE, "x", incognito=True))
        self.client = self.server.guide.client = FakeClient(observed(window_id=2))
        self.look()
        trace, _, refused = self.server.character_agent.seen
        self.assertEqual((refused, trace.get("snapshot_id"), self.client.calls), ("incognito", None, []))

    def test_with_screenshots_off_a_window_capture_refuses_for_privacy_still_has_no_controls_read(self):
        capture = self.server.capture
        capture.vision = None  # capture refuses the look's image with vision_off before it looks at the window
        capture.text(test_capture.text(test_capture.KEYCHAIN, "x"))
        for name, window, block, undo in (
                ("incognito", None, lambda: capture.text(test_capture.text(test_capture.CODE, "x", incognito=True)),
                 lambda: capture.text(test_capture.text(test_capture.CODE, "x"))),
                ("blacklisted", {"window_id": 9, "pid": 7}, lambda: None, lambda: None),
                ("secure_input", None, lambda: capture.secure_input(True), lambda: capture.secure_input(False))):
            with self.subTest(name):
                block()
                self.client = self.server.guide.client = FakeClient(observed(window_id=2))
                self.look(**({"look_window": window} if window else {}))
                undo()
                self.assertEqual(self.client.calls, [])
                self.assertIsNone(self.server.character_agent.seen[0].get("controls"))

    def test_a_turn_holding_the_windows_controls_does_not_say_it_could_not_see_the_window(self):
        self.server.capture.share_text = True
        for body in ({"look": True}, {"look_window": {"window_id": 2, "pid": 7}}):
            with self.subTest(body):
                self.client = self.server.guide.client = FakeClient(observed(window_id=2))
                self.look(**body)
                self.assertIn("\t3 button 取消", self.server.character_agent.seen[0]["controls"])
                self.assertNotIn("Could not see the user's window", self.server.mouth.calls[-1][1])

    def test_pausing_observation_takes_her_places_and_cues_down(self):
        self.look()
        first, second = self.clause_ids()
        self.server.playback(first, "started", 0, 32000, None)
        self.server.set_paused_until(self.server.clock() + 600)
        self.server.set_paused_until(None)
        self.server.playback(second, "started", 0, 32000, None)
        self.assertEqual([shown for shown in self.annotations() if shown], [], "a cue queued before the pause")
        self.client = self.server.guide.client = FakeClient(observed(window_id=2))
        self.look()
        self.server.playback(self.clause_ids()[-1], "started", 0, 32000, None)
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])
        self.server.set_paused_until(self.server.clock() + 600)
        self.assertEqual(self.annotations()[-1], [])

    def test_meeting_mode_takes_her_places_down(self):
        self.client = self.server.guide.client = FakeClient(observed(window_id=2))
        self.look()
        self.server.playback(self.clause_ids()[-1], "started", 0, 32000, None)
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])
        self.server.set_meeting(True)
        self.assertEqual(self.annotations()[-1], [])

    def test_meeting_mode_withdraws_the_look_a_turn_waits_for(self):
        server = self.server
        self.client = server.guide.client = FakeClient(observed(lines=2, window_id=2))  # too few lines: it waits for the image
        conn, response = self.open_feed()
        started = time.monotonic()
        self.assertEqual(self.request("POST", "/say", {"text": "这个怎么弄", "look": True})[0], 202)
        self.assertTrue(wait_for(lambda: self.client.calls))
        [request_id] = list(server.capture.observations)
        server.set_meeting(True)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not server._live_lines))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(server.capture.observation(request_id)["status"], "cancelled")

    def test_pausing_observation_withdraws_the_look_a_turn_waits_for(self):
        server = self.server
        self.client = server.guide.client = FakeClient(observed(lines=2, window_id=2))  # too few lines: it waits for the image
        conn, response = self.open_feed()
        started = time.monotonic()
        self.assertEqual(self.request("POST", "/say", {"text": "这个怎么弄", "look": True})[0], 202)
        self.assertTrue(wait_for(lambda: self.client.calls))
        [request_id] = list(server.capture.observations)
        server.set_paused_until(server.clock() + 600)
        self.lines_until_final(response)
        conn.close()
        self.assertTrue(wait_for(lambda: not server._live_lines))
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(server.capture.observation(request_id)["status"], "cancelled")

    def test_hiding_her_or_pausing_observation_while_the_window_is_read_drops_its_snapshot(self):
        server = self.server
        server.capture.vision = None  # its look is refused at once: the line waits for no image

        class Interrupted(FakeClient):
            def call(self, method, params, **options):
                self.interrupt()
                return super().call(method, params, **options)
        for name, interrupt, undo in (
                ("hidden", lambda: server.set_avatar(False, "user"), lambda: server.set_avatar(True, "user")),
                ("paused", lambda: server.set_paused_until(server.clock() + 600), lambda: server.set_paused_until(None))):
            with self.subTest(name):
                self.client = server.guide.client = Interrupted(observed(window_id=2))
                self.client.interrupt = interrupt
                self.look()
                undo()
                self.assertIsNone(server.character_agent.seen[0].get("snapshot_id"))
                for speech_id in self.clause_ids():
                    server.playback(speech_id, "started", 0, 32000, None)
                self.assertEqual([shown for shown in self.annotations() if shown], [])

    def test_pausing_observation_once_the_window_is_read_frames_none_of_its_lines(self):
        server, prepare = self.server, self.server.character_agent.prepare

        def pausing(*args, **kwargs):
            server.set_paused_until(server.clock() + 600)
            return prepare(*args, **kwargs)
        server.character_agent.prepare = pausing
        self.look()
        self.assertEqual(server.character_agent.seen[0]["snapshot_id"], "snap-1")
        for speech_id in self.clause_ids():
            server.playback(speech_id, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])

    def pauses(self):
        """(name, pause, undo) of each way the screen intake goes off: do-not-disturb, a manual pause, meeting mode, hiding her."""
        server = self.server
        return (("quiet", lambda: server.set_quiet_until(server.clock() + 600), lambda: server.set_quiet_until(None)),
                ("paused", lambda: server.set_paused_until(server.clock() + 600), lambda: server.set_paused_until(None)),
                ("meeting", lambda: server.set_meeting(True), lambda: server.set_meeting(False)),
                ("hidden", lambda: server.set_avatar(False, "user"), lambda: server.set_avatar(True, "user")))

    def test_while_the_screen_intake_is_off_the_users_own_ask_reads_and_frames_the_window_it_names(self):
        server = self.server
        for name, pause, undo in self.pauses():
            with self.subTest(name):
                pause()
                self.assertTrue(server.screen_paused())
                self.client = server.guide.client = FakeClient(observed(window_id=2))
                self.look(source="voice", look_window={"window_id": 2, "pid": 7})
                self.assertEqual(self.client.calls, [("desktop_observe", {"target": {"pid": 7, "window_id": 2},
                                                                          "include_text": True, "fresh": True}, 2.5)])
                trace, wait, refused = server.character_agent.seen
                self.assertEqual((trace["snapshot_id"], wait, refused), ("snap-1", None, None))
                self.assertIn("\t3 button 取消", trace["controls"])
                server.playback(self.clause_ids()[-1], "started", 0, 32000, None)
                self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])
                undo()

    def test_a_pause_while_the_users_own_ask_reads_its_window_keeps_that_turns_snapshot(self):
        server = self.server

        class Pausing(FakeClient):
            def call(self, method, params, **options):
                server.set_quiet_until(server.clock() + 600)
                return super().call(method, params, **options)
        self.client = server.guide.client = Pausing(observed(window_id=2))
        self.look(look_window={"window_id": 2, "pid": 7})
        self.assertEqual(server.character_agent.seen[0]["snapshot_id"], "snap-1")
        server.playback(self.clause_ids()[-1], "started", 0, 32000, None)
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])

    def test_during_do_not_disturb_a_look_that_names_no_window_and_a_proactive_line_read_nothing(self):
        server = self.server
        server.capture.vision = None  # the look's image is refused at once
        server.set_quiet_until(server.clock() + 600)
        self.look()
        self.assertEqual(self.client.calls, [])
        self.assertIsNone(server.character_agent.seen[0].get("controls"))
        server.mouth = test_server.FakeMouth(REPLY)
        server.start_line("p1", "看看这个", source="proactive")
        self.assertTrue(wait_for(lambda: not server._live_lines))
        self.assertEqual(self.client.calls, [])
        self.assertIsNone(server.character_agent.seen[0].get("controls"))
        for speech_id in self.clause_ids():
            server.playback(speech_id, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])

    def test_while_the_screen_intake_is_off_the_users_own_ask_of_a_window_capture_refuses_reads_nothing(self):
        server, capture = self.server, self.server.capture
        capture.text(test_capture.text(test_capture.KEYCHAIN, "x"))  # known as blacklisted from before the pause
        for name, pause, undo in self.pauses():
            for refused, window, block, unblock in (
                    ("blacklisted", {"window_id": 9, "pid": 7}, lambda: None, lambda: None),
                    ("secure_input", {"window_id": 2, "pid": 7}, lambda: capture.secure_input(True),
                     lambda: capture.secure_input(False))):
                with self.subTest(name=name, refused=refused):
                    block()
                    pause()
                    self.client = server.guide.client = FakeClient(observed(window_id=window["window_id"]))
                    self.look(source="voice", look_window=window)
                    undo()
                    unblock()
                    self.assertEqual(self.client.calls, [])
                    self.assertIsNone(server.character_agent.seen[0].get("controls"))

    def test_nothing_of_the_users_own_ask_while_paused_lands_in_the_observation_stores(self):
        server, capture = self.server, self.server.capture
        server.capture.vision = None
        capture.text(test_capture.text(test_capture.CODE, "旧的窗口文字"))
        windows, focus, view = dict(capture.windows), capture.focus(), capture.view()
        requests = list(capture.observations)
        server.set_quiet_until(server.clock() + 600)
        self.look(source="voice", look_window={"window_id": 5, "pid": 7})
        self.assertEqual(server.character_agent.seen[0]["snapshot_id"], "snap-1")
        self.assertEqual((capture.windows, capture.focus(), capture.view(), list(capture.observations)),
                         (windows, focus, view, requests))

    def test_an_older_turn_ending_takes_none_of_the_newer_turns_places_down(self):
        server = self.server

        class HeldMouth(test_server.FakeMouth):
            def stream(self, text, context):
                self.started.set()
                self.release.wait(5)
                yield from super().stream(text, context)
        held = server.mouth = HeldMouth(["[intent:explain]先看这里。"])
        held.started, held.release = threading.Event(), threading.Event()
        self.client.results.append(observed(snapshot_id="snap-2", window_id=2))
        prepare = server.character_agent.prepare

        def framing(line_id, text, cancel, generation, source, trace, *args, **kwargs):
            if text == "那这个呢":
                server.guide.show(trace["snapshot_id"], "4")  # as her desktop_show in this turn's run
            return prepare(line_id, text, cancel, generation, source, trace, *args, **kwargs)
        server.character_agent.prepare = framing
        self.assertEqual(self.request("POST", "/say", {"text": "这个怎么弄", "look": True})[0], 202)
        self.assertTrue(held.started.wait(5))
        server.mouth = test_server.FakeMouth(REPLY)
        self.assertEqual(self.request("POST", "/say", {"text": "那这个呢", "look": True})[0], 202)
        self.assertTrue(wait_for(lambda: self.annotations() and self.annotations()[-1]))
        held.release.set()  # the first turn, cancelled, ends now
        self.assertTrue(wait_for(lambda: not server._live_lines))
        self.assertEqual([a["kind"] for a in self.annotations()[-1]], ["box", "pointer"])

    def test_a_read_window_withdraws_the_looks_image_request_and_no_older_view_stands_beside_it(self):
        capture = self.server.capture
        capture._view = {"window_id": 2, "request_id": "old", "text": "旧页面的描述", "ts": capture.clock(),
                         "policy_epoch": capture.policy_epoch}
        self.assertIsNotNone(capture.view())
        steps, step = [], self.server._step
        self.server._step = lambda trace, kind, span, **fields: (
            steps.append((kind, fields.get("attrs"), fields.get("status"))), step(trace, kind, span, **fields))[1]
        self.look()
        [request_id] = list(capture.observations)
        self.assertEqual((capture.result(request_id), request_id in capture.open), ("cancelled", False))
        self.assertEqual([(attrs["request_id"], status) for kind, attrs, status in steps if kind == "observation.settled"],
                         [(request_id, "cancelled")])
        self.assertIn("\t3 button 取消", self.server.character_agent.seen[0]["controls"])
        self.assertNotIn("旧页面的描述", self.server.mouth.calls[-1][1])


class AnnotationGoneRouteTest(test_server.FeedServerCase):
    request = test_server.SayTest.request

    def test_a_gone_report_is_taken_and_a_malformed_one_refused(self):
        self.server.guide = Guide(self.server.feed.publish)
        for reason in ("user", "window_gone", "overlay_lost"):
            self.assertEqual(self.request("POST", "/annotations/gone", {"id": "g1-box", "reason": reason}),
                             (200, {"removed": False}))
        for body in ({"id": "g1-box"}, {"id": "", "reason": "user"}, {"id": "x" * 65, "reason": "user"},
                     {"id": 3, "reason": "user"}, {"id": "g1-box", "reason": "closed"},
                     {"id": "g1-box", "reason": "user", "more": 1}, ["g1-box"]):
            self.assertEqual(self.request("POST", "/annotations/gone", body)[0], 400, body)

    def test_a_press_report_is_taken_and_a_malformed_one_refused(self):
        guide = self.server.guide = Guide(self.server.feed.publish)
        self.assertEqual(self.request("POST", "/annotations/pressed", {"id": "g1-box"}), (200, {"waited": False}))
        guide.client = FakeClient(observed())
        guide.client.call("desktop_observe", {})
        guide.show("snap-1", "2")
        heard = []
        guide.listen(heard.append)
        self.assertEqual(self.request("POST", "/annotations/pressed", {"id": "g1-box"}), (200, {"waited": True}))
        self.assertEqual(heard, [{"window_id": 42, "snapshot_id": "snap-1", "element_id": "2"}])
        for body in ({}, {"id": ""}, {"id": "x" * 65}, {"id": 3}, {"id": "g1-box", "reason": "user"}, ["g1-box"]):
            self.assertEqual(self.request("POST", "/annotations/pressed", body)[0], 400, body)


if __name__ == "__main__":
    unittest.main()
