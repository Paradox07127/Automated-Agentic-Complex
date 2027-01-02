"""The guide (character/guide.py): what of a turn's control snapshot she frames on screen, as feed `annotations` events."""
import json
from pathlib import Path
import math
import queue
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character.guide import Guide  # noqa: E402
from daemon import start_sessions  # noqa: E402
from infra import plugins  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.capture import CaptureManager  # noqa: E402
from tool_gateway import computer_use  # noqa: E402
import support
from support import budget_store, wait_for  # noqa: E402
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


REPLY =["[intent:explain]先看左边的列表。", "[point:#3]点这里就能取消。"]


class PlayedRelay(support.FakeRelay):
    """FakeRelay taking the renderer's playback receipts."""
    host = "local"

    def receipt(self, speech_id, state, sample, rate, reason=None):
        return True, None

    def turn_of(self, speech_id):
        return self.turns[self.clauses[speech_id][0]]

    def added_as(self, speech_id):
        return speech_id


class SeenLines(support.KernelLines):
    """KernelLines recording the trace and the look each line is prepared with."""

    def prepare(self, line_id, text, cancel, generation, source, trace, wait=None, refused=None, **options):
        self.seen = (trace, wait, refused)
        return super().prepare(line_id, text, cancel, generation, source, trace, wait, refused, **options)


class GuideTurnTest(test_server.FeedServerCase):
    request, lines_until_final = test_server.SayTest.request, test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.enterContext(patch('character.guide.revoke_session'))  # the fake client has no helper process
        FakeTimer.made = []
        self.server.character_agent = SeenLines(self.server)
        self.server.speech = PlayedRelay()
        self.server.mouth = support.FakeMouth(REPLY)
        # Its look asks for an image that never comes: a line waiting for it would wait LOOK_WAIT.
        self.server.capture = CaptureManager(self.server.feed, Blacklist(Path(self.tmp.name) / "blacklist.json"),
                                             lambda: {**test_capture.CODE, "pid": 7}, budget_store(self),
                                             vision=test_capture.FakeVision())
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

    def test_a_stop_that_lands_while_an_asked_look_is_requested_withdraws_it(self):
        server, capture, asked, stops = self.server, self.server.capture, [], []
        server._controls_target = lambda window: None
        real = capture.look

        def look(*args, **options):
            status, looked = real(*args, **options)
            stop = threading.Thread(target=server.cancel_turn, args=("stop",))
            stop.start()
            stops.append(stop)
            stop.join(0.05)  # the stop waits for the turn lock the request is made under
            asked.append(looked.get("request_id"))
            return status, looked

        with patch.object(capture, "look", look):
            self.assertEqual(self.request("POST", "/say", {"text": "这个怎么弄", "look": True})[0], 202)
            self.assertTrue(wait_for(lambda: asked, 5))
            for stop in stops:
                stop.join(5)
            self.assertTrue(wait_for(lambda: not server._live_lines, 5))
        window = capture.observation(asked[0])["window_id"]
        self.assertEqual(capture.image(asked[0], window, test_capture.png())[0], 404)

    def test_a_look_reads_the_windows_controls_into_the_turn_and_frames_a_line_when_its_clause_starts_playing(self):
        said, _ = self.look()
        trace, wait, refused = self.server.character_agent.seen
        self.assertEqual(self.client.calls, [("desktop_observe", {"target": {"pid": 7, "window_id": 2},
                                                                  "fresh": True}, 2.5)])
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

    def test_closing_a_box_takes_the_pointer_beside_it_off_the_screen(self):
        with patch.object(self.server.spatial, "dancing", return_value=True):
            self.look()
        box = self.annotations()[-1][0]
        self.assertTrue(self.server.guide.gone(box["id"], "closed"))
        self.assertEqual(self.annotations()[-1], [])

    def test_an_answer_that_is_only_written_as_she_dances_still_frames_what_the_user_asked_about(self):
        with patch.object(self.server.spatial, "dancing", return_value=True):
            self.look()
        self.assertEqual((self.clause_ids(), [[a["kind"] for a in shown] for shown in self.annotations()]), ([], [["box", "pointer"]]))

    def test_a_cancelled_turn_frames_nothing_when_its_clauses_fail_or_start_after(self):
        self.look()
        self.server.cancel_turn("client_cancel")
        for speech_id in self.clause_ids():
            self.server.on_speech_event("speech.failed", speech_id, {"reason": "timeout"})
            self.server.playback(speech_id, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])

    def test_under_do_not_disturb_the_look_reads_no_controls_and_frames_nothing(self):
        self.server.set_quiet_until(math.inf)
        self.server.capture.vision = None
        self.look()
        self.assertEqual(self.client.calls, [])
        for speech_id in self.clause_ids():
            self.server.playback(speech_id, "started", 0, 32000, None)
        self.assertEqual(self.annotations(), [])

    def test_a_look_capture_refuses_for_privacy_reads_no_controls_and_one_over_its_image_budget_still_does(self):
        capture = self.server.capture
        with patch("observation.capture.PER_DAY", 0):  # the look's image is over the daily cap
            self.look()
        self.assertEqual((self.server.character_agent.seen[0]["snapshot_id"], len(self.client.calls)), ("snap-1", 1))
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

    SPOKEN = {"window_id": 5, "pid": 7}

    def test_a_spoken_line_that_is_not_about_the_screen_reads_nothing_and_names_the_window_for_the_tool(self):
        for text in ("现在几点了", "讲个笑话", "这周有什么安排", "那你呢", "What time is it?", "Tell me a joke",
                     "what's on this week", "今何時ですか", "この前の話の続きをして"):
            with self.subTest(text):
                self.client = self.server.guide.client = FakeClient(observed(window_id=5))
                seq = self.server.feed.seq
                said, _ = self.look(text, source="voice", look_window=self.SPOKEN)
                trace, wait, refused = self.server.character_agent.seen
                self.assertEqual((said.get("command"), self.client.calls, wait, refused, trace.get("controls")),
                                 (None, [], None, None, None))
                self.assertEqual([i for i in self.server.feed.since(seq) if i["event"] == "request"], [])
                self.assertEqual(trace["window_in_front"], self.SPOKEN)

    def test_a_spoken_line_about_the_screen_reads_the_window_that_was_in_front_at_the_press(self):
        for text in ("这个按钮是干什么的", "这里怎么弄", "屏幕上写的什么", "怎么导出成 PDF", "What does this button do?",
                     "how do I export it", "read what's on my screen", "このボタンは何", "どうやって保存するの", "画面を見て"):
            with self.subTest(text):
                self.client = self.server.guide.client = FakeClient(observed(window_id=5))
                self.look(text, source="voice", look_window=self.SPOKEN)
                self.assertEqual([call[1]["target"] for call in self.client.calls], [{"pid": 7, "window_id": 5}])
                self.assertIn("button 取消", self.server.character_agent.seen[0]["controls"])

    def test_a_typed_line_with_an_attached_window_always_reads_it_and_a_refused_window_is_never_named(self):
        self.client = self.server.guide.client = FakeClient(observed(window_id=5))
        self.look("现在几点了", source="text", look_window=self.SPOKEN)
        self.assertEqual(len(self.client.calls), 1)
        self.server.capture.secure_input(True)
        self.look("现在几点了", source="voice", look_window=self.SPOKEN)
        self.assertNotIn("window_in_front", self.server.character_agent.seen[0])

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

    def test_a_press_on_an_excluded_window_agentd_never_saw_asks_for_no_picture(self):
        requests = self.press(FakeClient(observed(lines=1, window_id=5)), bundle_id=test_capture.KEYCHAIN["bundle_id"])
        self.assertTrue(wait_for(lambda: not self.server._live_lines))
        self.assertEqual((requests(), self.server.character_agent.seen[2]), ([], "blacklisted"))

    def test_hiding_her_or_pausing_observation_while_the_window_is_read_drops_its_snapshot(self):
        server = self.server
        server.capture.vision = None  # its look is refused at once: the line waits for no image

        class Interrupted(FakeClient):
            def call(self, method, params, **options):
                self.interrupt()
                return super().call(method, params, **options)
        for name, interrupt, undo in (
                ("hidden", lambda: server.set_avatar(False, "user"), lambda: server.set_avatar(True, "user")),
                ("paused", lambda: server.set_quiet_until(server.clock() + 600), lambda: server.set_quiet_until(None))):
            with self.subTest(name):
                self.client = server.guide.client = Interrupted(observed(window_id=2))
                self.client.interrupt = interrupt
                self.look()
                undo()
                self.assertIsNone(server.character_agent.seen[0].get("snapshot_id"))
                for speech_id in self.clause_ids():
                    server.playback(speech_id, "started", 0, 32000, None)
                self.assertEqual([shown for shown in self.annotations() if shown], [])

    def test_while_the_screen_intake_is_off_the_users_own_ask_of_a_window_capture_refuses_reads_nothing(self):
        server, capture = self.server, self.server.capture
        capture.text(test_capture.text(test_capture.KEYCHAIN, "x"))  # known as blacklisted from before the pause
        for name, pause, undo in (
                ("quiet", lambda: server.set_quiet_until(server.clock() + 600), lambda: server.set_quiet_until(None)),
                ("hidden", lambda: server.set_avatar(False, "user"), lambda: server.set_avatar(True, "user"))):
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


class GuideSwitchTest(unittest.TestCase):
    def test_turning_screen_reading_off_removes_marks_and_stops_a_wait_before_it_reads_again(self):
        shown = []
        guide = Guide(lambda event, data: shown.append(data["annotations"]), timer=FakeTimer)
        server = SimpleNamespace(guide=guide, sessions=None, signals=None, on_switch={})
        self.enterContext(patch.dict(plugins.resolved, screen_reading=True, computer_use=True, personal_agent=False, coding_sessions=False))
        start_sessions.start(server, SimpleNamespace(computer_control_socket="in-memory"), None, "hook")
        client = guide.client
        with patch.object(client, "_exchange", return_value=dict(observed(), expires_in_s=60)):
            guide.observe({"pid": 7})
        guide.show("snap-1", "2")
        self.assertEqual([a["kind"] for a in shown[-1]], ["box", "pointer"])

        connection = Mock()
        changed = dict(observed(snapshot_id="snap-2"), tree="2 button private", expires_in_s=60)
        connection.recv.side_effect = lambda size: json.dumps({"id": json.loads(connection.send.call_args.args[0])["id"],
                                                               "result": changed}).encode() + b"\n"

        def connect(address, deadline):
            plugins.resolved["screen_reading"] = False
            server.on_switch["screen_reading"](False)
            self.assertTrue(wait_for(lambda: release.called))
            return connection

        with patch("character.guide.revoke_session") as release, patch.object(computer_use, "private_ipc_endpoint", return_value=True), \
                patch.object(computer_use, "connect_ipc_until", connect), patch.object(computer_use, "POLL", 0):
            result = computer_use.wait_user(client, {"snapshot_id": "snap-1", "element_id": "2"}, queue.Queue(), is_current=lambda: True)
        self.assertEqual(result, {"outcome": "stopped"})
        connection.send.assert_not_called()
        self.assertEqual(shown[-1], [])
        guide.show("snap-1", "3")
        self.assertEqual(shown[-1], [])


class MarkTest(unittest.TestCase):
    def test_only_a_window_local_mark_names_a_window(self):
        events = []
        guide = Guide(lambda event, data: events.append(data["annotations"]))
        rect = {"x": 30, "y": 40, "width": 80, "height": 20}
        guide.mark(self, "outside", "box", None, rect)
        guide.mark(self, "inside", "ring", 42, rect)
        outside, inside = events[-1]
        self.assertNotIn("window_id", outside)
        self.assertEqual(inside["window_id"], 42)


class ActTest(unittest.TestCase):
    """What an act frames, and what it waits for."""

    def setUp(self):
        FakeTimer.made, self.log = [], []
        self.guide = Guide(lambda event, data: self.log.append([a["window_id"] for a in data["annotations"]]),
                           timer=FakeTimer)
        self.guide.client = FakeClient(observed())
        self.guide.client.call("desktop_observe", {})
        self.told = []
        self.guide.on_change(self.told.append)

    def test_an_act_is_framed_and_waits_for_neither_the_drawing_nor_her(self):
        start = time.monotonic()
        self.guide.before_act("snap-1", "3")
        self.assertLess(time.monotonic() - start, 0.2)
        self.assertEqual(self.log, [[42, 42]])
        self.assertEqual((self.told[-1]["window_id"], self.told[-1]["act"]), (42, "press"))

    def test_with_the_mouse_pointer_she_looks_at_an_act_and_neither_draws_nor_sends_her_unit(self):
        self.guide.before_act("snap-1", "3")
        self.assertNotIn("gesture", self.told[-1])
        self.guide.clear("user_spoke")
        self.guide.dress(lambda: {"stroke": "cursor"})
        self.guide.before_act("snap-1", "3")
        self.assertEqual((self.told[-1]["act"], self.told[-1]["gesture"]), ("press", "look"))

    def test_the_marks_of_a_request_wait_for_its_press_and_not_for_a_countdown(self):
        owner, rect, waits = object(), dict(x=1, y=1, width=14, height=14), []
        for acts in ((("hold", "hover"), ("press", "press")), (("hold", "hover"),)):
            for name, act in acts:
                self.guide.mark(owner, ("action", name), "ring", 42, rect, target={"window_id": 42}, act=act, gesture="live")
            self.guide.fade_actions(owner)
            waits.append(FakeTimer.made[-1].seconds)
            FakeTimer.made[-1].fn()
        self.assertEqual(waits, [2.6, 1.65])

    def test_her_place_outlasts_its_box_while_she_is_on_her_way_and_a_clear_ends_it_at_once(self):
        self.guide.before_act("snap-1", "3")
        self.guide.arrived(self.told[-1], on_way=True)
        self.guide.after_act()
        FakeTimer.made[-1].fn()
        self.assertEqual((self.log[-1], self.told[-1]["window_id"]), ([], 42))
        self.guide.clear("user_spoke")
        self.assertIsNone(self.told[-1])

    def test_the_place_of_an_act_that_did_not_run_goes_at_once(self):
        self.guide.before_act("snap-1", "3")
        self.guide.after_act(ran=False)
        self.assertIsNone(self.told[-1])
