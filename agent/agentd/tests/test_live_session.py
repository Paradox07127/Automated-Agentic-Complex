"""The live session (live/session.py, live/reactor.py): which frames of the user's window reach a scripted model, and
what its replies and marks become: her utterance, the bubble's line and the guide's annotations."""
from pathlib import Path
import queue
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402
from infra import plugins  # noqa: E402

from character.guide import Guide  # noqa: E402
from live import provider  # noqa: E402
from live.commands import Lines  # noqa: E402
from live.provider import Ended, Say  # noqa: E402
from live.session import IDLE_SECONDS, LiveSessions  # noqa: E402

BOUNDS = {"x": 10, "y": 20, "width": 1280, "height": 800}  # points; the frames are 640 by 400 pixels: 2 points a pixel


class ScriptedSession:
    """A provider session the test speaks for: emit hands the manager one event and returns once it was carried out."""

    def __init__(self, config):
        self.config, self.frames, self.texts, self.dismissals, self.cuts = config, [], [], [], []
        self.heard = []  # what each interrupt said the user heard of the reply it cut
        self.revision = 0  # what a provider stamps its events with, as Realtime counts it
        self.closed = threading.Event()
        self._queue = queue.Queue()

    def frame(self, seq, jpeg, width, height, window_id, captured_at, views):
        if not self.closed.is_set():
            self.frames.append(seq)

    def interrupt(self, heard=None):
        self.revision += 1
        self.heard.append(heard)

    def align(self, revision):
        self.revision = revision

    def finish(self, revision):
        pass

    def audio(self, phase, pcm, mode):
        self.mode = mode

    def invalidate(self):
        self.frames.clear()

    def feedback(self, revision, entries, resume=False):
        self.receipts = entries

    def cut(self, revision):
        self.cuts.append(revision)

    def text(self, text, mode):
        self.mode = mode
        if not self.closed.is_set():
            self.texts.append(text)

    def dismissed(self, mark_id):
        if not self.closed.is_set():
            self.dismissals.append(mark_id)

    def events(self):
        done = None
        while True:
            if done is not None:
                done.set()
            event, done = self._queue.get()
            if event is None:
                done.set()
                return
            yield event

    def emit(self, event, wait=True):
        done = threading.Event()
        self._queue.put((event, done))
        if wait:
            assert done.wait(5), f"{event} was not carried out"

    def close(self):
        self.closed.set()
        self._queue.put((None, threading.Event()))


class FakeRelay:
    """SpeechRelay's utterance calls, recorded; playing: what busy() says; cut: what cancel_utterance returns;
    heard: what heard_utterance does."""
    engine = SimpleNamespace(provider="gsv_remote")

    def __init__(self):
        self.calls, self.playing = [], False
        self.cut, self.heard = False, ""

    def begin_utterance(self, turn_id, generation=None, trace_id=None, interrupt_policy="immediate"):
        self.calls.append(("begin", turn_id))
        return "u1"

    def add_clause(self, utterance_id, text, text_language=None):
        self.calls.append(("clause", utterance_id, str(text)))
        return f"s{len(self.calls)}"

    def end_utterance(self, utterance_id):
        self.calls.append(("end", utterance_id))

    def cancel_utterance(self, utterance_id, reason="client_cancel", immediate=False):
        self.calls.append(("cancel", utterance_id, immediate))
        return self.cut

    def heard_utterance(self, utterance_id):
        return self.heard

    def busy(self):
        return self.playing


class FakeRouter:
    """Answers each route() with the next of answers once `go` is set (None when none is left); records the calls."""

    def __init__(self, *answers):
        self.answers, self.calls = list(answers), []
        self.go, self.answered = threading.Event(), threading.Event()
        self.go.set()
        self.closed = False

    def route(self, text, state, timeout):
        self.calls.append((text, state, timeout))
        answer = self.answers[len(self.calls) - 1] if len(self.calls) <= len(self.answers) else None  # by call order
        self.go.wait(5)
        self.answered.set()
        return answer

    def usage(self):
        return {"router_requests": len(self.calls), "router_input_tokens": 10 * len(self.calls)}

    def close(self):
        self.closed = True


def acting(goal):
    """An act turn in progress, as far as a newer request sees one."""
    return SimpleNamespace(mode="act", goal=goal, receipts=[], cancel=lambda reason: None)


def arm(live, event, data):
    if event == "live.notice" and data["code"] == "acting":
        return live.input(dict(session_id=data["session_id"], mode="act", phase="armed", token=data["token"]), None)


class LiveSessionTest(unittest.TestCase):
    def setUp(self):
        self.now, self.paused, self.events, self.opened = 100.0, False, [], []
        self.relay = FakeRelay()
        self.guide = Guide(lambda event, data: self.events.append((event, data)))
        registered = patch.dict(provider.PROVIDERS, {"scripted": self.open})
        registered.start()
        self.addCleanup(registered.stop)
        self.monitor = True

        def publish(event, data):
            self.events.append((event, data))
            if self.monitor:
                arm(self.live, event, data)

        self.live = LiveSessions(self.guide, publish,
                                 paused=lambda: self.paused, provider=lambda: "scripted",
                                 language=lambda: "zh-Hans", voice=lambda: self.relay, clock=lambda: self.now)
        self.assertEqual(self.live.start()[0], 200)
        self.addCleanup(self.live.stop)
        self.session = self.opened[0]

    def open(self, config):
        session = ScriptedSession(config)
        self.opened.append(session)
        return session

    def frame(self, seq, window_id=7, change=0.5):
        status, body = self.live.frame(seq, "anBlZw==", 640, 400, window_id, BOUNDS, 1765800000.0 + seq, change)
        self.assertEqual(status, 200)
        return body["reason"]

    def ask(self, text, mode="ask"):
        return self.live.input({"session_id": self.live.state()["session_id"], "phase": "text",
                                "text": text, "mode": mode}, None)

    def later(self, seconds=1.0):
        self.now += seconds

    def lines(self):
        return [data for event, data in self.events if event == "line"]

    def shown(self):
        """The annotations of the last `annotations` event."""
        return [data for event, data in self.events if event == "annotations"][-1]["annotations"]

    def draw(self, session, text, lines, revision, size=(640, 400)):
        """Ask text, then reply with the command lines and a said line, until the marks are up with its clause."""
        self.ask(text)
        before = len(self.relay.calls)
        for item in Lines(1, revision, *size).feed(lines + '["say","看这里。"]\n'):
            session.emit(item)
        session.emit(Say("", True, 1, revision))
        self.assertTrue(support.wait_for(lambda: any(c[0] == "clause" for c in self.relay.calls[before:])))
        clause = next(i for i, c in enumerate(self.relay.calls) if i >= before and c[0] == "clause")
        self.live.reached(f"s{clause + 1}")  # FakeRelay numbers a clause by its call

    def test_fatal_desktop_capture_releases_the_provider_but_a_new_front_window_recovers(self):
        self.frame(1)
        self.live.invalidate(error="capture_failed")
        self.assertTrue(self.live.state()["on"])
        self.assertFalse(self.live.state()["receiving"])
        self.frame(2, window_id=8)
        self.assertTrue(self.live.state()["receiving"])
        self.assertNotIn("capture_error", self.live.state())
        self.live.stop()
        session = self.live.start("desktop")[1]["session_id"]
        self.live.invalidate(session, 1, "capture_failed")
        self.assertTrue(self.opened[-1].closed.is_set())
        self.assertEqual((self.live.state()["on"], self.live.state()["ended"]), (False, "capture_failed"))
        self.live.start("desktop")
        self.assertFalse(self.live.invalidate(session, 2, "permission_denied"))
        self.assertTrue(self.live.state()["on"])

    def test_the_display_under_the_pointer_takes_one_screen_at_full_size_and_ends_with_its_track(self):
        self.live.stop()
        state = self.live.start("display")[1]
        session = self.opened[-1]
        self.assertEqual((state["scope"], state["frame_side"], session.config.frame_side), ("display", 2560, 2560))
        self.assertIn("display under the cursor", session.config.system_prompt)
        self.assertNotIn("previews", session.config.system_prompt)
        screen = dict(x=0, y=0, width=1920, height=1080)
        self.assertEqual(self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1, 1, pid=20)[0], 409)
        self.assertEqual(self.live.frame(2, "anBlZw==", 1920, 1080, 7, screen, 2, 1, pid=20, screens=[screen],
                                         views=[dict(screen)], focus=BOUNDS)[0], 200)
        self.assertTrue(self.live.state()["receiving"])
        self.assertEqual(self.live.state()["scope"], "display")
        self.live.invalidate(state["session_id"], 3, "capture_failed")
        self.assertEqual((self.live.state()["on"], self.live.state()["ended"]), (False, "capture_failed"))

    def test_the_panel_can_end_its_own_paused_grant_but_cannot_revive_or_close_the_next(self):
        request = dict(session_id=self.live.state()["session_id"], phase="end", mode="ask")
        self.paused = True
        self.assertEqual(self.ask("question")[0], 409)
        self.assertEqual(self.live.input(request, None)[0], 200)
        self.assertTrue(self.session.closed.is_set())
        self.paused = False
        self.live.start()
        self.assertEqual(self.live.input(request, None)[0], 409)
        self.assertTrue(self.live.state()["on"])

    def test_chat_transfer_rechecks_the_shared_view_and_never_sends_without_confirmation(self):
        text = "在增长最大的行旁边画个圈"
        # An offer can exist before any image. It is still only a proposal.
        self.assertTrue(callable(self.live.review_offer(text)))
        self.assertEqual(self.session.frames, [])
        self.assertEqual(self.session.texts, [])
        self.frame(1)
        for instruction in ("别用实时协作，帮我标注", "Don't use Realtime", "リアルタイム共有を使わないで"):
            self.assertIsNone(self.live.review_offer(instruction))
        old = self.live.review_offer(text)
        self.frame(2, window_id=8)
        self.assertIn("error", old())
        self.assertEqual(self.session.texts, [])
        request = dict(session_id=self.live.state()["session_id"], mode="auto")
        def pending():
            self.assertEqual(self.live.review_offer(text)()["effect"], "not_executed")
            self.assertIsNone(self.live.review_offer(text))
            panel = self.live.input(dict(request, phase="panel"), None)[1]
            self.assertIn(text, panel["label"])
            self.assertNotIn(text, str(self.events))
            return panel["token"]
        def decide(token, phase="confirm", **extra):
            return self.live.input(dict(request, phase=phase, token=token, **extra), None)[0]
        duplicate = self.live.review_offer(text)
        self.assertEqual(decide(pending(), "decline"), 200)
        self.assertIn("error", duplicate())
        revoked = pending()
        self.frame(3)
        self.assertEqual(decide(revoked), 409)
        token = pending()
        self.assertEqual(decide(token, text="点击发送"), 409)
        self.assertEqual(self.session.texts, [])
        self.assertEqual(decide(token), 200)
        self.assertEqual(self.session.mode, "ask")
        self.assertEqual(decide(token), 409)
        self.assertEqual(self.session.texts, [text])
        self.assertIsNone(self.live.review_offer(text))

    def test_note_and_multistroke_sketch_follow_speech_and_expire_with_the_view(self):
        self.frame(1)
        self.ask("请留一张便签，再画一幅图")
        for item in Lines(1, 1, 640, 400).feed(
                '["note","plan",110,40,55,26,"复核\\n还有三笔"]\n'
                '["sketch","trend",100,[[[10,10],[40,50]],[[200,100],[250,100]]]]\n'
                '["say","请看还有三笔待复核。"]\n'):
            self.session.emit(item)
        self.session.emit(Say("", True, 1, 1))
        self.assertTrue(support.wait_for(lambda: any(c[0] == "clause" for c in self.relay.calls)))
        self.live.reached("s2")
        note, drawing = self.shown()
        self.assertEqual(note["text"], "复核\n还有三笔")
        self.assertEqual((drawing["breaks"], drawing["draw_ms"]), ([2], 1000))
        self.ask("这里是哪一周？")
        self.assertEqual(self.shown(), [note, drawing])
        self.guide.gone(note["id"], "user")
        self.assertEqual(self.session.dismissals, ["plan"])
        self.frame(2, window_id=8)
        self.assertEqual(self.shown(), [])

    def test_dismissing_a_note_during_dictation_does_not_leave_the_mic_stuck(self):
        self.frame(1)
        self.draw(self.session, "留一张便签", '["note","memo",100,50,40,20,"复核"]\n', 1)
        req = dict(session_id=self.live.state()["session_id"], mode="auto", draft_id="take")
        self.assertEqual(self.live.input(dict(req, phase="draft_begin"), None)[0], 200)
        self.guide.gone(self.shown()[0]["id"], "user")
        self.assertEqual(self.session.dismissals, ["memo"])
        self.assertEqual(self.live.input(dict(req, phase="draft_discard"), None)[0], 200)
        self.assertEqual(self.live.state()["phase"], "sharing")
        self.assertEqual(self.ask("新问题")[0], 200)
        self.assertEqual(self.session.texts, ["留一张便签", "新问题"])

    def test_input_is_pinned_and_late_replies_never_reach_a_new_window(self):
        with self.assertRaisesRegex(provider.ProviderError, "no_live_window"):
            self.ask("保存", "act")
        self.live.frame(2, "anBlZw==", 640, 400, 7, BOUNDS, 1.0, .5, pid=42)
        self.assertEqual(self.live.input({"session_id": "old"}, None)[0], 409)
        self.ask("点击保存", "guide")
        self.assertEqual(self.session.mode, "guide")
        self.frame(3, window_id=9)
        self.session.emit(provider.Command("say", ("late",), 2, 2))
        self.assertFalse(self.lines())

    def test_desktop_marks_map_back_to_the_correct_window_or_negative_global_display(self):
        self.live.stop()
        self.live.start("desktop", 60)
        screen = self.opened[-1]
        places = []
        self.guide.on_change(places.append)
        self.live.frame(1, "anBlZw==", 1600, 540, 7, dict(x=-1280, y=0, width=3200, height=1080), 1, 1, pid=20,
                        screens=[dict(x=-1280, y=100, width=1280, height=800), dict(x=0, y=0, width=1920, height=1080)],
                        views=[dict(x=0, y=50, width=640, height=400), dict(x=640, y=0, width=960, height=540)],
                        focus=dict(x=100, y=40, width=700, height=500))
        size = (1600, 540)
        self.draw(screen, "框出它", '["box","target",700,50,20,10]\n', 1, size)
        self.assertEqual(places[-1]["rect"], dict(x=20, y=60, width=40, height=20))
        self.draw(screen, "框出那个和空隙", '["box","target",20,60,10,10]\n["box","gap",50,10,5,5]\n', 2, size)
        self.assertEqual(len(self.shown()), 1)
        self.assertEqual(self.shown()[0]["rect"], dict(x=-1240, y=120, width=20, height=20))
        self.assertIsNone(self.shown()[0].get("window_id"))

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_launch_requires_an_exact_installed_app_and_respects_privacy(self, launch):
        with patch("live.turn.applications", return_value=[("Calculator", "calculator-id", "calculator")]):
            self.ask("启动计算器", "auto")
            self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("calculator-id", website=False)
        self.live.blacklist = unittest.mock.Mock()
        self.live.blacklist.hides.return_value = True
        self.ask("访问 https://example.org/path", "auto")
        self.assertTrue(support.wait_for(lambda: any(d.get("code") == "blocked" for _, d in self.events)))
        self.assertEqual(launch.call_count, 1)
        with patch.dict(plugins.resolved, computer_use=False), self.assertRaisesRegex(provider.ProviderError, "computer_use_off"):
            self.ask("打开计算器", "auto")

    @patch.dict(plugins.resolved, computer_use=True)
    def test_browser_navigation_is_one_shot_and_document_bound(self):
        page = ("client", 5, "doc", 1, "example.org")
        self.live.browser_step(page, None, False)
        self.ask("刷新网页", "auto")
        changed = (*page[:3], 2, page[-1])
        self.assertNotIn("ticket", self.live.browser_step(changed, None, False))
        self.assertNotIn("ticket", self.live.browser_step(page, None, False))
        self.ask("浏览器后退", "auto")
        action = self.live.browser_step(page, None, False)
        self.assertEqual(action["action"], "back")
        self.assertNotIn("ticket", self.live.browser_step(page, None, False))
        self.live.browser_step(page, action["ticket"], True)
        self.assertIsNotNone(self.live._live.turn)
        next_page = ("client", 5, "next", 1, "other.example.org")
        self.live.browser_step(next_page, None, None, title="Next", loaded=True)
        self.assertTrue(support.wait_for(lambda: any(data.get("code") == "browser_verified" for _, data in self.events)))
        self.assertTrue(self.live._live.receipts[-1]["verified"])
        self.live.stop()
        self.assertFalse(self.live.browser_step(page, None, False))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_only_a_refusal_can_cross_documents_in_the_same_browser_tab(self):
        page = ("client", 5, "doc", 1, "example.org")
        new = ("client", 5, "second", 1, "other.example.org")
        self.live.browser_step(page, None, False)
        self.ask("刷新网页", "auto")
        ticket = self.live.browser_step(page, None, False)["ticket"]
        self.live.browser_step(new, ticket, True)
        self.live.browser_step(("client", 6, *new[2:]), ticket, False)
        self.live.browser_step(new, "old", False)
        self.assertIsNone(self.live._live.turn.browser_ok)
        self.live.browser_step(new, ticket, False)
        self.live.browser_step(page, ticket, True)
        self.assertTrue(support.wait_for(lambda: any(d.get("code") == "browser_failed" for _, d in self.events)))
        self.assertEqual([(r["sent"], r["verified"]) for r in self.live._live.receipts], [(False, False)])
        self.assertNotIn("ticket", self.live.browser_step(page, None, False))

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_missing_watch_and_physical_takeover_prevent_local_and_browser_routes(self, launch):
        self.monitor = False
        self.ask("打开 https://example.org/", "auto")
        def reply(phase, token):
            return self.live.input(dict(session_id=self.live.state()["session_id"], mode="act", phase=phase, token=token), None)[0]
        first = self.live._live.turn.input_id
        self.assertEqual(reply("unwatched", first), 200)
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        launch.assert_not_called()
        page = ("client", 5, "doc", 1, "example.org")
        self.live.browser_step(page, None, False)
        self.ask("刷新网页", "auto")
        second = self.live._live.turn.input_id
        self.assertNotIn("ticket", self.live.browser_step(page, None, False))
        self.assertEqual(reply("armed", first), 409)
        self.assertEqual(reply("interrupt", second), 200)
        self.assertEqual(reply("armed", second), 409)
        self.assertNotIn("ticket", self.live.browser_step(page, None, False))
        launch.assert_not_called()

    def test_ask_only_never_interprets_a_phrase_as_an_action(self):
        self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1.0, .5, pid=42)
        with patch("live.turn.Desktop.perform") as task:
            self.ask("帮我操作：保存")
            task.assert_not_called()
            self.assertEqual(self.session.texts, ["帮我操作：保存"])

    def test_stop_during_open_cannot_start_a_session_later(self):
        self.live.stop()
        entered, release = threading.Event(), threading.Event()

        def connect(config):
            entered.set()
            release.wait(3)
            return self.open(config)

        with patch.dict(provider.PROVIDERS, {"scripted": connect}):
            thread = threading.Thread(target=self.live.start)
            thread.start()
            try:
                self.assertTrue(entered.wait(2))
                self.assertTrue(self.live.stop())
            finally:
                release.set()
                thread.join(4)
        self.assertFalse(self.live.state()["on"])
        self.assertTrue(self.opened[-1].closed.is_set())

    def test_frames_are_dropped_and_not_wanted_while_the_screen_is_paused(self):
        self.paused = True
        self.assertEqual(self.frame(1), "paused")
        state = self.live.state()
        self.assertTrue(state.pop("session_id"))
        usage = state.pop("usage")
        self.assertEqual((usage["frames_received"], usage["images_sent"], usage["requests"]), (0, 0, 0))
        self.assertEqual(state, {"on": True, "wanted": False, "reason": "paused", "ended": None, "phase": "paused", "pending": 0,
                                             "frame_side": 1280, "receiving": False, "scope": "window", "fps": 30, "video": False})
        self.later()
        self.paused = False
        self.assertIsNone(self.frame(2))
        self.assertEqual(self.session.frames, [2])

    def test_a_reply_is_one_utterance_its_clauses_and_one_line_in_the_bubble(self):
        self.frame(1)
        self.session.emit(Say("我看到右上角有一个保存按钮，", False, 1))
        self.session.emit(Say("你改完以后点它就好。别忘了先检查一遍。", True, 1))
        calls = self.relay.calls
        self.assertEqual(calls[0][0], "begin")
        self.assertEqual(calls[-1], ("end", "u1"))
        clauses = [c[2] for c in calls if c[0] == "clause"]
        self.assertGreater(len(clauses), 1)
        self.assertEqual("".join(clauses), "我看到右上角有一个保存按钮，你改完以后点它就好。别忘了先检查一遍。")
        self.assertEqual([c[0] for c in calls].count("begin"), 1)
        lines = self.lines()
        self.assertEqual({line["line_id"] for line in lines}, {calls[0][1]})
        self.assertEqual("".join(line["text_delta"] for line in lines), "".join(clauses))
        self.assertEqual([line["final"] for line in lines], [False, False, True])
        self.assertTrue(all(line["speak"] and line["utterance_id"] == "u1" for line in lines))

    def test_stop_cuts_her_utterance_and_takes_her_marks_down(self):
        self.frame(1)
        self.draw(self.session, "保存在哪", '["ring","save",100,50,40,20]\n', 1)
        self.assertTrue(self.shown())
        self.session.emit(Say("先点这里，然后", False, 1, 1))
        self.assertTrue(self.live.stop())
        self.assertIn(("cancel", "u1", True), self.relay.calls)
        self.assertEqual(self.shown(), [])
        self.assertTrue(self.lines()[-1]["final"] and self.lines()[-1]["cancelled"])
        self.assertTrue(self.session.closed.is_set())
        self.assertEqual(self.events[-1], ("live", {"on": False, "wanted": False, "reason": "no_session",
                                                    "ended": "stopped", "frame_side": 1280, "receiving": False,
                                                    "phase": "stopped", "pending": 0}))
        self.assertEqual(self.live.frame(2, "anBlZw==", 640, 400, 7, BOUNDS, 0.0, 0.5), (409, {"error": "no_session"}))

    def presence(self):
        return self.live.input({"session_id": self.live.state()["session_id"], "phase": "presence", "mode": "ask"}, None)

    def test_an_idle_session_goes_dormant_sends_nothing_and_wakes_on_presence(self):
        self.frame(1)
        self.later(IDLE_SECONDS - 1)
        self.assertEqual(self.live.expire(), 1)
        self.later(1)
        self.live.expire()
        state = self.live.state()
        self.assertEqual((state["on"], state["phase"], state["dormant"], state["receiving"]), (True, "dormant", True, False))
        self.assertNotIn("capture_id", state)
        self.assertEqual(self.session.frames, [])
        self.assertEqual(self.live.frame(2, "anBlZw==", 640, 400, 7, BOUNDS, 1.0, .5)[1]["taken"], False)
        self.later(IDLE_SECONDS * 10)
        self.live.expire()
        self.assertEqual((self.session.frames, self.session.texts, self.live.state()["on"]), ([], [], True))
        self.assertEqual(self.presence()[0], 200)
        state = self.live.state()
        self.assertEqual((state["on"], state["phase"]), (True, "waiting"))
        self.assertNotIn("dormant", state)
        self.assertEqual(len(self.opened), 1)
        self.assertIsNone(self.frame(3))
        self.assertEqual(self.session.frames, [3])

    def routed(self, answer):
        """The session restarted with a router that gives answer."""
        router = FakeRouter(answer)
        self.live.stop()
        self.live._router = lambda key: router
        self.live.start()
        self.session = self.opened[-1]
        return router

    def notices(self):
        return [data["code"] for event, data in self.events if event == "live.notice"]

    def draft(self, phase, **extra):
        return self.live.input(dict(session_id=self.live.state()["session_id"], mode="auto", draft_id="take",
                                    phase=phase, **extra), None)

    def test_a_request_after_a_dormant_reconnect_is_answered(self):
        from live.commands import Command
        self.assertEqual(self.ask("问题")[0], 200)
        self.session.emit(Say("", True, 0, self.session.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.session.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(self.session.closed.wait(5))
        self.assertEqual(self.ask("第二个问题")[0], 200)
        self.assertTrue(support.wait_for(lambda: len(self.opened) == 2 and self.opened[1].texts == ["第二个问题"]))
        fresh = self.opened[1]
        fresh.emit(Command("say", ("这是答案。",), -1, fresh.revision))
        fresh.emit(Say("", True, 0, fresh.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.assertIn("这是答案。", "".join(c[2] for c in self.relay.calls if c[0] == "clause"))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_a_dictated_request_whose_target_moved_meanwhile_is_not_acted_on(self):
        router = self.routed({"route": "act", "view": True})
        self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1.0, .5, pid=42)
        self.assertEqual(self.draft("draft_begin", unbound=True, target={"pid": 42, "window_id": 7})[0], 200)
        self.assertEqual(self.draft("draft_ready")[0], 200)
        self.assertEqual(self.draft("text", text="Next", target={"pid": 42, "window_id": 9})[0], 200)
        self.assertTrue(support.wait_for(lambda: "stale_draft" in self.notices()), self.notices())
        self.assertEqual(len(router.calls), 1)
        self.assertNotIn("acting", self.notices())

    def test_the_router_never_sees_a_quoted_value_of_the_request_it_cut(self):
        router = self.routed({"route": "ask", "view": True})
        self.frame(1)
        self.live._live.turn = acting('fill Name with "Bob Example"')
        self.assertEqual(self.ask("What does that mean?", "auto")[0], 200)
        self.assertTrue(support.wait_for(lambda: router.calls))
        state = router.calls[0][1]
        self.assertTrue(state.startswith("operating: "), state)
        self.assertNotIn("Bob Example", state)

    def test_frame_refuses_secure_input_and_blacklisted_windows_server_side(self):
        import tempfile
        from observation.blacklist import Blacklist
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "blacklist.json"
            self.live.blacklist = Blacklist(path)
            whole = path.read_text(encoding="utf-8")
            # A blacklist that cannot be read refuses every frame until it is whole again.
            path.write_text("{bad", encoding="utf-8")
            status, body = self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1765800001.0, 0.5)
            self.assertEqual((status, body), (200, {"taken": False, "reason": "blacklisted"}))
            path.write_text(whole, encoding="utf-8")
            # Window-level blocker callback (e.g. from attention/capture) refuses the frame.
            self.live._window_blocked = lambda wid: "blacklisted" if wid == 99 else None
            status, body = self.live.frame(2, "anBlZw==", 640, 400, 99, BOUNDS, 1765800002.0, 0.5)
            self.assertEqual((status, body), (200, {"taken": False, "reason": "blacklisted"}))
            self.assertEqual(self.session.frames, [])
            # Secure input refuses frames regardless of window_id.
            self.live._secure_input = lambda: True
            status, body = self.live.frame(3, "anBlZw==", 640, 400, 7, BOUNDS, 1765800003.0, 0.5)
            self.assertEqual((status, body), (200, {"taken": False, "reason": "secure_input"}))
            self.assertEqual(self.session.frames, [])
            # Once clear, a normal frame is accepted.
            self.live._secure_input = lambda: False
            status, body = self.live.frame(4, "anBlZw==", 640, 400, 7, BOUNDS, 1765800004.0, 0.5)
            self.assertEqual((status, body), (200, {"taken": True, "reason": None}))
            self.assertEqual(self.session.frames, [4])


class QueuedRequestTest(unittest.TestCase):
    """A request typed while she acts: a correction cuts her work, another task or a question waits for it."""

    def stream(self, router=None):
        import test_live_commands as fixtures
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        if router is not None:
            s.live.stop()
            s.live._router = lambda key: router
            s.session = s.live.start()[1]["session_id"]
            s.frame(1)
        return s

    def acting(self, s):
        """The act turn she is carrying out for "点击保存草稿"."""
        self.assertEqual(self.type(s, "点击保存草稿")[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is not None and s.live._live.turn.mode == "act"))
        return s.live._live.turn

    def type(self, s, text):
        return s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=text), None)

    @staticmethod
    def started(s, goal):
        return support.wait_for(lambda: s.live._live.turn is not None and s.live._live.turn.goal == goal)

    def test_a_correction_typed_while_she_acts_cuts_her_work_with_one_routing(self):
        router = FakeRouter({"route": "act", "view": True, "when": "now"})
        s = self.stream(router)
        turn = self.acting(s)
        self.type(s, "换成左边那个")
        self.assertTrue(self.started(s, "换成左边那个"))
        self.assertTrue(turn.cancelled.is_set())
        self.assertEqual((s.live._live.turn.mode, s.live._live.turn.granted), ("act", True))
        self.assertEqual([call[1] for call in router.calls], ["operating: 点击保存草稿"])
        self.assertFalse(s.live._live.queued)

    def test_a_stop_while_requests_wait_stops_her_and_starts_none_of_them(self):
        stops = (lambda s, turn: self.type(s, "等等"),
                 lambda s, turn: s.live.input(dict(phase="interrupt", session_id=s.session, mode="act",
                                                   token=turn.input_id), None))
        for stop in stops:
            with self.subTest(stop=stops.index(stop)):
                s = self.stream()
                turn = self.acting(s)
                self.type(s, "这个按钮是干什么的")
                self.assertEqual(stop(s, turn)[0], 200)
                self.assertTrue(turn.cancelled.is_set())
                self.assertFalse(s.live._live.queued)
                support.settle(self, "live-commands")
                self.assertIsNone(s.live._live.turn)
                self.assertNotIn("这个按钮是干什么的", s.provider.texts)

    def test_her_work_cut_by_the_users_takeover_or_a_changed_view_drops_what_waited(self):
        for reason in ("user_takeover", "view_changed"):
            with self.subTest(reason=reason):
                s = self.stream()
                turn = self.acting(s)
                self.type(s, "这个按钮是干什么的")
                self.assertEqual(len(s.live._live.queued), 1)
                with s.live._lock:
                    s.live._interrupt(s.live._live, reason=reason)
                self.assertTrue(turn.cancelled.is_set())
                self.assertFalse(s.live._live.queued)


class ReconnectTest(unittest.TestCase):
    """A connection lost while she works opens again once, and the request it cut goes on from what was dispatched."""
    GOAL = "点击保存草稿"

    def stream(self, router=None):
        return QueuedRequestTest.stream(self, router)

    def connections(self, s, gate=None):
        """The provider sessions s opens from now on, in order; gate: each open waits until it is set."""
        opened = []

        def connect(config):
            if gate is not None:
                gate.wait(5)
            opened.append(s.open(config))
            return opened[-1]

        mock = patch.dict(provider.PROVIDERS, {"local": connect})
        mock.start()
        self.addCleanup(mock.stop)
        return opened

    def acting(self, s, goal=GOAL):
        self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=goal), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: s.provider.texts == [goal]))
        return s.live._live.turn

    @staticmethod
    def click(session, s):
        from live.commands import Command
        session.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))

    @staticmethod
    def receipts(session):
        return [(r["op"], r["sent"], r["verified"]) for r in getattr(session, "receipts", [])]

    def resumed(self, s, opened):
        """The new connection, once the request went to it."""
        self.assertTrue(support.wait_for(lambda: opened and opened[0].texts == [self.GOAL]))
        self.assertTrue(s.live.state()["on"])
        return opened[0]

    def finish(self, s, session):
        session.emit(Say("", True, 1, s.live._live.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None or s.live._live.turn.goal != self.GOAL))

    def test_a_step_sent_but_not_verified_goes_to_the_new_connection_and_not_out_again(self):
        s = self.stream()
        opened = self.connections(s)
        self.acting(s)
        self.click(s.provider, s)
        self.assertTrue(support.wait_for(lambda: self.receipts(s.provider) == [("click", True, False)]))
        s.provider.emit(Ended("connection_lost"), wait=False)
        fresh = self.resumed(s, opened)
        self.assertEqual(self.receipts(fresh), [("click", True, False)])
        self.click(fresh, s)
        self.finish(s, fresh)
        self.assertEqual(s.dispatches, ["1"])

    def test_a_pause_at_the_loss_or_a_pause_or_new_capture_meanwhile_ends_the_session(self):
        s = self.stream()
        self.acting(s)
        s.live._paused = lambda: True
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: not s.live.state()["on"]))
        self.assertEqual(s.live.state()["ended"], "connection_lost")

        def pause(live):
            s.live._paused = lambda: True

        def capture(live):
            live.capture_id = "another"

        for change in (pause, capture):
            with self.subTest(change=change.__name__):
                s = self.stream()
                gate = threading.Event()
                opened = self.connections(s, gate)
                self.acting(s)
                s.provider.emit(Ended("connection_lost"), wait=False)
                self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
                with s.live._lock:
                    change(s.live._live)
                gate.set()
                self.assertTrue(support.wait_for(lambda: not s.live.state()["on"]))
                self.assertEqual((s.live.state()["ended"], len(opened)), ("connection_lost", 1))
                self.assertEqual(opened[0].texts, [])
                self.assertTrue(opened[0].closed.is_set())

    def reconnected_after(self, s, texts, asked=True, goal=GOAL, capture=False, corrected=False):
        """The new connection and the notices since the loss, once texts typed while it reconnects were replayed;
        capture: the cut turn holds a host capture at the loss; corrected: it wrote the user's corrected text."""
        gate = threading.Event()
        opened = self.connections(s, gate)
        turn = self.acting(s, goal)
        turn.asked, turn.corrected = asked, corrected
        if capture:
            with s.live._lock:
                s.live._acquire_view(s.live._live)
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
        since = len(s.events)
        for text in texts:
            self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=text), None)[0], 200)
        gate.set()
        self.assertTrue(support.wait_for(lambda: opened and (s.live._live is None or s.live._live.backlog is None)))
        with s.live._lock:
            pass
        return opened[0], [d["code"] for e, d in s.events[since:] if e == "live.notice"]

    def test_a_stop_typed_while_it_reconnects_drops_the_cut_request_and_what_came_before_it(self):
        s = self.stream()
        fresh, notices = self.reconnected_after(s, ["把标题改成你好", "停下"])
        support.settle(self, "live-reconnect", "live-wake", "live-commands")
        self.assertEqual(fresh.texts, [])
        self.assertEqual((notices, s.live._live.turn), (["interrupted"], None))

    def test_a_stop_typed_while_it_reconnects_ends_only_the_act_it_cut_before_asking(self):
        s = self.stream()
        fresh, notices = self.reconnected_after(s, ["停下"], asked=False)
        self.assertEqual((s.live.state()["on"], s.live.state()["ended"], notices), (True, None, ["interrupted"]))
        self.assertIsNone(s.live._live.turn)

    def test_a_cut_form_fill_or_unasked_act_is_not_sent_again_and_its_capture_ends(self):
        # A form's private value and window picture leave the device only on its own form request.
        form = 'Fill Item with "BLUE", then click Review. Check the page shows "Ready".'
        for goal, asked in ((form, True), (self.GOAL, False)):
            with self.subTest(goal=goal):
                s = self.stream()
                fresh, notices = self.reconnected_after(s, [], asked=asked, goal=goal, capture=True)
                self.assertFalse(support.wait_for(lambda: fresh.texts, timeout=.5))
                self.assertEqual((notices, s.live._live.turn), (["interrupted"], None))
                self.assertNotIn("capture_id", s.live.state())

    def test_an_act_cut_after_the_users_corrected_write_stays_stopped_and_an_uncorrected_one_goes_on(self):
        s = self.stream()
        fresh, notices = self.reconnected_after(s, [], corrected=True)
        self.assertFalse(support.wait_for(lambda: fresh.texts, timeout=.5))
        self.assertEqual((notices, s.live._live.turn), (["interrupted"], None))
        s = self.stream()
        fresh, _ = self.reconnected_after(s, [])
        self.assertTrue(support.wait_for(lambda: fresh.texts == [self.GOAL]))


if __name__ == "__main__":
    unittest.main()
