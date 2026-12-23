"""The guide (character/guide.py): what of a turn's control snapshot she frames on screen, as feed `annotations` events."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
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
