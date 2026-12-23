"""The guide (character/guide.py): what of a turn's control snapshot she frames on screen, as feed `annotations` events."""
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401

from character.guide import Guide  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from support import deny_blacklist, wait_for  # noqa: E402
import test_capture  # noqa: E402
import test_server  # noqa: E402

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

    def call(self, method, params, *, timeout=None, wait_for_permission=None, internal=False):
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

    def test_the_last_place_keeps_its_box_and_the_one_pointer_moves_to_the_new_one(self):
        self.guide.show("snap-1", "2")
        self.guide.show("snap-1", "4")
        listed = self.shown()
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in listed], [("box", 60), ("box", 120), ("pointer", 120)])
        self.assertEqual(len({a["id"] for a in listed}), 3)

    def test_an_annotation_the_shell_reports_gone_is_not_in_the_next_list(self):
        self.guide.show("snap-1", "2")
        first_box = self.shown()[0]["id"]
        self.assertTrue(self.guide.gone(first_box, "user"))
        self.assertFalse(self.guide.gone(first_box, "user"))
        self.guide.show("snap-1", "4")
        self.assertNotIn(first_box, [a["id"] for a in self.shown()])
        self.assertEqual([a["kind"] for a in self.shown()], ["box", "pointer"])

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

    def test_an_act_that_did_not_run_calls_her_unit_back_at_once(self):
        self.guide.show("snap-1", "2", "先看这里")
        self.guide.before_act("snap-1", "4")
        self.guide.after_act(ran=False)
        self.assertIsNone(self.changes[-1], "the pointing ends now, which calls her unit back")
        self.assertEqual(len(self.events[-1]), 3, "the boxes stay as after an act that ran")
        FakeTimer.made[-1].fn()
        self.assertEqual([(a["kind"], a["rect"]["y"]) for a in self.events[-1]], [("box", 60)])

    def test_a_turn_that_ends_while_she_goes_ends_the_wait_at_once(self):
        self.guide.attend(lambda: True)
        current = [True]
        self.hooks.append(lambda: current.__setitem__(0, False))
        self.assertTrue(self.guide.before_act("snap-1", "3", is_current=lambda: current[0]))
        self.assertLess(self.now[0], 0.1)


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

    def test_a_look_with_screenshots_on_asks_for_no_picture_when_the_windows_controls_read(self):
        # A picture asked for at once often reached the model and the daily cap before the controls came back.
        seq = self.server.feed.seq
        for body in ({"look": True}, {"look": True, "look_window": {"window_id": 2, "pid": 7, "app": "Code"}}):
            self.client = self.server.guide.client = FakeClient(observed(window_id=2))
            self.look(**body)
            self.assertEqual(self.server.character_agent.seen[0]["snapshot_id"], "snap-1")
        self.assertEqual([i["data"] for i in self.server.feed.since(seq) if i["event"] == "request"], [])
        self.assertEqual(list(self.server.capture.budget.times), [])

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

    def press(self, client, **window):
        """屏幕识读's one press while screen awareness is off: agentd knows no focus window, the shell names the one in front."""
        capture = self.server.capture
        capture.focus = lambda: None
        self.client = self.server.guide.client = client
        seq = self.server.feed.seq
        status, said = self.request("POST", "/say", {"text": "请查看当前窗口", "look": True, "look_window": {
            "window_id": 5, "pid": 7, "app": "Sketch", "bundle_id": "com.example.sketch", "title": "logo", **window}})
        self.assertEqual((status, said.get("command")), (202, "look"))
        return lambda: [i["data"] for i in self.server.feed.since(seq) if i["event"] == "request"]

    def test_a_press_without_screen_awareness_gives_a_turn_that_holds_the_named_windows_controls(self):
        self.press(FakeClient(observed(window_id=5)))
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        trace, _, refused = self.server.character_agent.seen
        self.assertEqual((self.client.calls[0][1]["target"], trace["snapshot_id"], refused),
                         ({"pid": 7, "window_id": 5}, "snap-1", None))
        self.assertEqual(trace["look_window"], {"window_id": 5, "pid": 7}, "a trace keeps no title")

    def test_a_press_on_a_window_without_controls_shows_her_its_picture_when_screenshots_are_on(self):
        requests = self.press(FakeClient(observed(lines=1, window_id=5)))
        self.assertTrue(wait_for(requests))
        [asked] = requests()
        self.assertEqual((asked["window_id"], asked["mode"]), (5, "image"))
        self.server.capture.image(asked["request_id"], 5, test_capture.png())
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        _, wait, refused = self.server.character_agent.seen
        self.assertEqual((self.server.capture.observation(wait)["text"], refused), ("用户在看代码", None))

    def test_a_stop_as_the_picture_is_asked_for_lets_no_picture_be_used_and_without_one_it_is(self):
        capture, vision = self.server.capture, self.server.capture.vision
        real_look = capture.look
        for stopped in (False, True):
            with self.subTest(stopped=stopped):
                asked, stops = [], []

                def look(*args, **kwargs):
                    status, looked = real_look(*args, **kwargs)
                    if stopped:  # the user's stop lands on another thread as the request is made
                        stop = threading.Thread(target=self.server.cancel_turn, args=("client_cancel",))
                        stop.start()
                        stops.append(stop)
                        self.server._line_cancel.wait(1.0)
                    asked.append(looked.get("request_id"))
                    return status, looked
                self.client = self.server.guide.client = FakeClient(observed(lines=1, window_id=2))
                seq = self.server.feed.seq
                with patch.object(capture, "look", look):
                    self.assertEqual(self.request("POST", "/say", {"text": "这个怎么弄", "look": True})[0], 202)
                    self.assertTrue(wait_for(lambda: asked))
                for stop in stops:
                    stop.join(5)
                [request_id] = asked
                self.assertEqual(capture.image(request_id, 2, test_capture.png())[0], 404 if stopped else 202)
                self.assertTrue(wait_for(lambda: not self.server._live_lines))
                self.assertEqual(len(vision.images), 1, "only the look nobody stopped")
                if stopped:
                    self.assertEqual(capture.result(request_id), "cancelled")
                self.assertEqual(len([i for i in self.server.feed.since(seq) if i["event"] == "request"]), 1)

    def test_a_press_on_an_excluded_window_agentd_never_saw_asks_for_no_picture(self):
        requests = self.press(FakeClient(observed(lines=1, window_id=5)), bundle_id=test_capture.KEYCHAIN["bundle_id"])
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual((requests(), self.server.character_agent.seen[2]), ([], "blacklisted"))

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


if __name__ == "__main__":
    unittest.main()
