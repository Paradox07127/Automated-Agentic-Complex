"""The live session (live/session.py, live/reactor.py): which frames of the user's window reach a scripted model, and
what its replies and marks become: her utterance, the bubble's line and the guide's annotations."""
from dataclasses import replace
from pathlib import Path
import queue
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402
from infra import plugins  # noqa: E402

from character.guide import Guide  # noqa: E402
from live import provider  # noqa: E402
from live.commands import Command, Lines  # noqa: E402
from live.journal import Journal  # noqa: E402
from live.provider import Ended, ReplyEnd  # noqa: E402
from live.session import IDLE_SECONDS, LiveSessions  # noqa: E402

BOUNDS = {"x": 10, "y": 20, "width": 1280, "height": 800}  # points; the frames are 640 by 400 pixels: 2 points a pixel


def window_view(bounds, width, height):
    """How a frame shows the window at bounds alone, on a display of its size."""
    return dict(screens=[dict(bounds)], views=[dict(x=0, y=0, width=width, height=height)], focus=dict(bounds))


class ScriptedSession:
    """A provider session the test speaks for: emit hands the manager one event and returns once it was carried out."""

    def __init__(self, config):
        self.config, self.frames, self.texts = config, [], []
        self.words, self.finals, self.asides, self.attending = 0, [], [], False
        self.resumes = 0  # how often the turn asked again for the same request
        self.revision = 0  # what a provider stamps its events with, as Stream counts it
        self.closed = threading.Event()
        self.asked = threading.Event()
        self.routing = False
        self._queue = queue.Queue()

    def frame(self, seq, jpeg, width, height, screens, views):
        if not self.closed.is_set():
            self.frames.append(seq)

    def interrupt(self, heard=None, *, keep_asides=False):
        self.routing = False
        self.asked.clear()
        self.revision += 1

    def align(self, revision, history=()):
        self.revision = revision

    def history(self):
        return ()

    def finish(self, revision, outcome=None):
        if self.routing:
            self.routing = False
            self.asked.clear()
        else:
            self.asked.set()

    def invalidate(self):
        self.frames.clear()

    def feedback(self, revision, entries, resume=False):
        self.receipts = entries
        self.resumes += resume

    def cut(self, revision):
        self._queue.put((ReplyEnd(-1, revision, reason="cut"), threading.Event()))

    def attend(self, on):
        self.attending = on

    def aside(self, ident, text, activity=None, *, view):
        self.asides.append((ident, text))

    def text(self, text, mode, final=True, activity=None, routing=False):
        self.routing = routing
        self.words += 1
        self.finals.append(final)
        self.mode = mode
        if not self.closed.is_set():
            self.texts.append(text)
        self.asked.set()
        return self.words

    def accept(self):
        self.routing = False

    def dismissed(self):
        pass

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
        if isinstance(event, (Command, ReplyEnd)) and not event.words:
            # A reply stamped before text() inherits the previous question's serial and is dropped.
            if event.revision == self.revision and not self.asked.wait(5):
                raise AssertionError(f"no question for revision {event.revision} before the scripted reply")
            event = replace(event, words=self.words)
        done = threading.Event()
        self._queue.put((event, done))
        if wait:
            assert done.wait(5), f"{event} was not carried out"

    def close(self):
        self.closed.set()
        self._queue.put((None, threading.Event()))


class FakeRelay:
    """SpeechRelay's utterance calls, recorded."""
    engine = SimpleNamespace(provider="gsv_api")

    def __init__(self):
        self.calls = []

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
        return False

    def heard_utterance(self, utterance_id):
        return ""

    def busy(self):
        return False


ACT = {"route": "act", "view": True}
ASK = {"route": "ask", "view": True}


def opens(kind, value):
    return {"route": "act", "view": False, "target": {"kind": kind, "value": value}}


class FakeRouter:
    """Answers each route() with the next of answers once `go` is set, then with always; records the calls."""

    budget = 1.2

    def __init__(self, *answers, always=None):
        self.answers, self.always, self.calls = list(answers), always, []
        self.go, self.answered = threading.Event(), threading.Event()
        self.go.set()

    def route(self, text, state, timeout, draft=None):
        self.calls.append((text, state, timeout))
        answer = self.answers[len(self.calls) - 1] if len(self.calls) <= len(self.answers) else self.always  # by call order
        self.go.wait(5)
        self.answered.set()
        return answer

    def usage(self):
        return {"router_requests": len(self.calls), "router_input_tokens": 10 * len(self.calls)}

    def close(self):
        pass


def acting(goal):
    """An act turn in progress, as far as a newer request sees one."""
    return SimpleNamespace(mode="act", goal=goal, frame=None, journal=Journal(None),
                           receipts=[], cancel=lambda reason: None)


def watched(watch=lambda: {}):
    """A character agent whose shell answers a request's desktop_watch with watch() and shows it no window."""
    def call(run_id, method, params, **_):
        return watch() if method == "desktop_watch" else {"error": {"code": "desktop_unavailable"}}
    desktop = SimpleNamespace(enter=lambda *_: None, release=lambda *_: None, call=call)
    return SimpleNamespace(tools=SimpleNamespace(desktop=desktop), busy=lambda: False, jobs=None, server=SimpleNamespace(usage=None),
                           judge_act=lambda *_: ("none", True, False),
                           settings=SimpleNamespace(snapshot=lambda: {"web_access": "off"}))


class LiveSessionTest(unittest.TestCase):
    def setUp(self):
        self.now, self.paused, self.events, self.opened = 100.0, False, [], []
        self.relay, self.router = FakeRelay(), FakeRouter()
        self.guide = Guide(lambda event, data: self.events.append((event, data)))
        registered = patch.dict(provider.PROVIDERS, {"scripted": self.open})
        registered.start()
        self.addCleanup(registered.stop)
        self.controller = watched()
        self.live = LiveSessions(self.guide, lambda event, data: self.events.append((event, data)),
                                 paused=lambda: self.paused, serves=lambda: ("key", "scripted", "", None),
                                 language=lambda: "zh-Hans", voice=lambda: self.relay, clock=lambda: self.now,
                                 router=lambda key: self.router, controller=lambda: self.controller)
        self.assertEqual(self.live.start()[0], 200)
        self.addCleanup(self.live.stop)
        self.session = self.opened[0]

    def open(self, config):
        session = ScriptedSession(config)
        self.opened.append(session)
        return session

    def frame(self, seq, window_id=7):
        status, body = self.live.frame(seq, "anBlZw==", 640, 400, window_id, 1765800000.0 + seq, **window_view(BOUNDS, 640, 400))
        self.assertEqual(status, 200)
        return body["reason"]

    def ask(self, text, mode="ask"):
        return self.live.input({"session_id": self.live.state()["session_id"], "phase": "text",
                                "text": text, "mode": mode})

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
        session.emit(ReplyEnd(1, revision))
        self.assertTrue(support.wait_for(lambda: any(c[0] == "clause" for c in self.relay.calls[before:])))
        clause = next(i for i, c in enumerate(self.relay.calls) if i >= before and c[0] == "clause")
        self.live.reached(f"s{clause + 1}")  # FakeRelay numbers a clause by its call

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
            panel = self.live.input(dict(request, phase="panel"))[1]
            self.assertIn(text, panel["label"])
            self.assertNotIn(text, str(self.events))
            return panel["token"]
        def decide(token, phase="confirm", **extra):
            return self.live.input(dict(request, phase=phase, token=token, **extra))[0]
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
        self.assertTrue(support.wait_for(lambda: self.session.texts))
        self.assertEqual(self.session.mode, "ask")
        self.assertEqual(decide(token), 409)
        self.assertEqual(self.session.texts, [text])
        self.assertIsNone(self.live.review_offer(text))

    def test_an_act_with_the_front_window_on_another_display_starts_when_that_display_is_shown(self):
        far, window = dict(BOUNDS, x=5000), dict(BOUNDS, x=5000)
        self.live.frame(2, "anBlZw==", 640, 400, 7, 1.0, pid=42, screens=[BOUNDS], focus=window,
                        views=[dict(x=0, y=0, width=640, height=400)])
        with patch.dict(plugins.resolved, computer_use=True):
            with self.assertRaisesRegex(provider.ProviderError, "no_live_window"):
                self.ask("点击保存", "act")
            self.live.frame(3, "anBlZw==", 1280, 400, 7, 1.0, pid=42, screens=[BOUNDS, far], focus=window,
                            views=[dict(x=x, y=0, width=640, height=400) for x in (0, 640)])
            self.ask("点击保存", "act")
            self.assertEqual(self.live._live.turn.mode, "act")

    def test_input_is_pinned_and_late_replies_never_reach_a_new_window(self):
        with self.assertRaisesRegex(provider.ProviderError, "no_live_window"):
            self.ask("保存", "act")
        self.live.frame(2, "anBlZw==", 640, 400, 7, 1.0, pid=42, **window_view(BOUNDS, 640, 400))
        self.assertEqual(self.live.input({"session_id": "old"})[0], 409)
        self.ask("点击保存", "guide")
        self.assertEqual(self.session.mode, "guide")
        self.frame(3, window_id=9)
        self.session.emit(Command("say", ("late",), 2, 2))
        self.assertFalse(self.lines())

    def test_desktop_marks_map_back_to_the_correct_window_or_negative_global_display(self):
        self.live.stop()
        self.live.start("display")
        screen = self.opened[-1]
        places = []
        self.guide.on_change(places.append)
        self.live.frame(1, "anBlZw==", 1600, 540, 7, 1, pid=20,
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

    def test_the_model_turns_to_another_display_until_the_request_ends(self):
        near, far = dict(x=0, y=0, width=1920, height=1080), dict(x=-1280, y=100, width=1280, height=800)

        def frame(seq, screens, **extra):
            return self.live.frame(seq, "anBlZw==", 1600, 540, 7, 1, pid=20, screens=screens, focus=dict(screens[0]),
                                   views=[dict(x=0, y=0, width=960, height=540), dict(x=960, y=0, width=640, height=400)], **extra)[1]
        self.frame(1)
        frame(2, [near, far])
        self.ask("那边的表格写了什么")
        self.session.emit(Command("display", (2,), 2, self.session.revision))
        self.session.emit(ReplyEnd(2, self.session.revision))
        self.assertTrue(support.wait_for(lambda: self.live.state().get("display") == far))
        self.assertEqual(self.session.texts, ["那边的表格写了什么"])
        self.assertEqual(frame(3, [near, far])["reason"], "stale_capture")
        self.assertTrue(frame(4, [far, near], chosen=True)["taken"])
        self.assertTrue(support.wait_for(lambda: len(self.session.texts) == 2))
        self.assertEqual(self.session.texts[1], "那边的表格写了什么")
        self.session.emit(Command("say", ("三行数字。",), 4, self.session.revision))
        self.session.emit(ReplyEnd(4, self.session.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.assertNotIn("display", self.live.state())
        self.assertEqual(frame(5, [far, near], chosen=True)["reason"], "stale_capture")
        self.assertTrue(frame(6, [near, far])["taken"])

    def test_a_question_about_several_displays_sees_each_of_them_once(self):
        screens = [dict(x=1000 * n, y=0, width=1000, height=600) for n in range(3)]
        views = [dict(x=0, y=0, width=1000, height=600), *(dict(x=1000, y=200 * n, width=300, height=200) for n in range(2))]

        def frame(seq, *order, **extra):
            shown = [screens[n] for n in order]
            self.assertTrue(self.live.frame(seq, "anBlZw==", 1300, 600, 7, 1, pid=20, screens=shown, focus=dict(shown[0]), views=views, **extra)[1]["taken"])
        frame(1, 0, 1, 2)
        self.ask("另外两块屏幕上有没有报错")
        for seq, n, order in ((2, 2, (1, 0, 2)), (3, 3, (2, 0, 1))):
            self.session.emit(Command("display", (n,), seq - 1, self.session.revision))
            self.session.emit(ReplyEnd(seq - 1, self.session.revision))
            self.assertTrue(support.wait_for(lambda: self.live.state().get("display") == screens[order[0]]), self.live.state())
            frame(seq, *order, chosen=True)
            self.assertTrue(support.wait_for(lambda: len(self.session.texts) == seq))
        self.session.emit(Command("display", (3,), 3, self.session.revision))
        self.session.emit(ReplyEnd(3, self.session.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.assertEqual(len(self.session.texts), 3)

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_launch_requires_an_exact_installed_app_and_respects_privacy(self, launch):
        self.router.always = opens("app", "计算器")
        with patch("live.intent.applications", return_value=[("Calculator", "calculator-id", "calculator")]):
            self.ask("启动计算器", "auto")
            self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("calculator-id", website=False)
        self.live.blacklist = unittest.mock.Mock()
        self.live.blacklist.hides.return_value = True
        self.ask("访问 https://example.org/path", "auto")
        self.assertTrue(support.wait_for(lambda: any(d.get("code") == "blocked" for _, d in self.events)))
        self.assertEqual(launch.call_count, 1)
        with patch.dict(plugins.resolved, computer_use=False), self.assertRaisesRegex(provider.ProviderError, "computer_use_off"):
            self.ask("打开 example.org", "auto")

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_a_missing_watch_and_a_physical_takeover_prevent_a_launch(self, launch):
        watching = threading.Event()
        self.controller = watched(lambda: watching.wait(3) and {"error": {"code": "input_monitor_unavailable"}})
        self.ask("打开 https://example.org/", "auto")
        first = self.live._live.turn
        watching.set()
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        watching.clear()
        self.controller = watched(lambda: watching.wait(3) and {})
        self.ask("打开 https://example.org/", "auto")
        second = self.live._live.turn

        def aside(turn):
            return self.live.input(dict(session_id=self.live.state()["session_id"], mode="act", phase="aside",
                                        token="character:" + turn.run_id))[0]
        self.assertEqual((aside(first), aside(second)), (409, 200))
        watching.set()
        support.settle(self, "live-commands")
        launch.assert_not_called()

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
        self.assertEqual((self.session.frames, self.live.state()["wanted"]), ([], False))
        self.later()
        self.paused = False
        self.assertIsNone(self.frame(2))
        self.assertEqual(self.session.frames, [2])

    def test_stop_cuts_her_utterance_and_takes_her_marks_down(self):
        self.frame(1)
        self.ask("保存在哪")
        self.session.emit(Command("ring", ("save", 100, 50, 40, 20), 1, 1))
        self.session.emit(Command("say", ("请先点这里。然后",), 1, 1))
        self.assertTrue(support.wait_for(lambda: any(c[0] == "clause" for c in self.relay.calls)))
        self.live.reached("s2")
        self.assertTrue(self.shown())
        self.assertTrue(self.live.stop())
        self.assertIn(("cancel", "u1", True), self.relay.calls)
        self.assertEqual(self.shown(), [])
        self.assertTrue(self.lines()[-1]["final"] and self.lines()[-1]["cancelled"])
        self.assertTrue(self.session.closed.is_set())
        self.assertFalse(self.live.state()["on"])
        self.assertEqual(self.live.frame(2, "anBlZw==", 640, 400, 7, 0.0, **window_view(BOUNDS, 640, 400)), (409, {"error": "no_session"}))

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
        self.assertEqual(self.live.frame(2, "anBlZw==", 640, 400, 7, 1.0, **window_view(BOUNDS, 640, 400))[1]["taken"], False)
        self.later(IDLE_SECONDS * 10)
        self.live.expire()
        self.assertEqual((self.session.frames, self.session.texts, self.live.state()["on"]), ([], [], True))
        presence = {"session_id": self.live.state()["session_id"], "phase": "presence", "mode": "ask"}
        self.assertEqual(self.live.input(presence)[0], 200)
        state = self.live.state()
        self.assertEqual((state["on"], state["phase"]), (True, "waiting"))
        self.assertNotIn("dormant", state)
        self.assertEqual(len(self.opened), 1)
        self.assertIsNone(self.frame(3))
        self.assertEqual(self.session.frames, [3])

    def test_an_editable_draft_sleeps_after_recording_and_can_still_be_sent(self):
        self.frame(1)
        self.router.always = dict(ASK, view=False)
        draft = dict(session_id=self.live.state()["session_id"], mode="auto", draft_id="d")
        self.live.input(dict(draft, phase="draft_begin"))
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.assertTrue(self.session.attending)
        self.live.input(dict(draft, phase="draft_words", text="Tell a joke"))
        self.assertTrue(self.session.asked.wait(2))
        self.live.input(dict(draft, phase="draft_ready"))
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.assertEqual((self.live.state()["phase"], self.session.attending), ("dormant", False))
        self.assertEqual(self.live.input(dict(draft, phase="text", text="Tell a joke", request_id="sent"))[0], 200)
        self.assertTrue(support.wait_for(lambda: len(self.session.texts) == 2))
        self.assertTrue(self.session.finals[-1])

    def test_a_picture_after_the_computer_slept_through_the_idle_minute_is_not_taken(self):
        self.frame(1)
        self.later(8 * 3600)  # the wait for the idle minute stood still
        self.assertEqual(self.frame(2), "stale_capture")
        self.assertNotIn("capture_id", self.live.state())

    @unittest.skipUnless(hasattr(time, "clock_gettime"), "time.monotonic counts the sleep of Windows")
    def test_the_idle_minute_goes_on_while_the_mac_sleeps(self):
        slept = 0.0
        with patch("time.clock_gettime", lambda clock: {time.CLOCK_MONOTONIC: slept}[clock]):
            live = LiveSessions(self.guide, lambda *_: None, lambda: False, lambda: ("key", "scripted", "", None), lambda: "zh-Hans", lambda: None,
                                router=lambda key: self.router, controller=lambda: self.controller)
            self.addCleanup(live.stop)
            self.assertEqual(live.start()[0], 200)
            slept = IDLE_SECONDS
            live.expire()
            self.assertTrue(live.state().get("dormant"))

    def test_the_capture_stays_on_between_questions_and_an_idle_minute_a_pause_or_the_end_stops_it(self):
        self.router.always = ASK
        capture = self.live.state()["capture_id"]
        self.frame(1)
        for n, text in enumerate(("这一页讲了什么", "再说一遍"), 1):
            self.ask(text, "auto")
            self.assertTrue(support.wait_for(lambda: len(self.session.texts) == n))
            self.session.emit(Command("say", ("好。",), 1, self.session.revision))
            self.session.emit(ReplyEnd(1, self.session.revision))
            self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
            self.assertEqual((self.live.state()["capture_id"], self.live.state()["receiving"]), (capture, True))
            self.later(10)
        self.assertNotIn("readingView", [d.get("code") for _, d in self.events])
        self.live._live.jobs["running"] = None  # a background task of hers needs no picture
        self.live.expire()
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.assertNotIn("capture_id", self.live.state())
        self.ask("还在吗", "auto")
        self.assertNotIn(self.live.state()["capture_id"], (None, capture))
        self.paused = True
        self.assertNotIn("capture_id", self.live.state())
        self.live.stop()
        self.assertNotIn("capture_id", self.live.state())

    def test_another_window_leaves_an_answer_that_saw_no_picture_and_what_is_already_answered(self):
        self.frame(1)
        self.draw(self.session, "保存在哪", '["ring","save",100,50,40,20]\n', 1)
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.frame(2, window_id=8)
        self.assertTrue(self.shown())
        self.router.always = {"route": "ask", "view": False}
        self.ask("讲个笑话", "auto")
        self.assertTrue(support.wait_for(lambda: self.session.texts[-1:] == ["讲个笑话"]))
        self.assertEqual(self.session.mode, "plain")
        self.frame(3, window_id=9)
        self.assertIsNotNone(self.live._live.turn)
        self.assertNotIn("interrupted", [d.get("code") for _, d in self.events])

    def test_a_request_whose_window_changes_while_the_router_decides_goes_on_with_the_new_picture(self):
        for view in (True, False):
            with self.subTest(view=view):
                router = self.routed({"route": "ask", "view": view})
                router.go.clear()
                self.frame(1)
                self.ask("这是什么" if view else "讲个笑话", "auto")
                self.assertTrue(support.wait_for(lambda: router.calls))
                self.frame(2, window_id=8)
                router.go.set()
                support.settle(self, "live-route")
                # The answer begun on the old picture is dropped, and the question asked again.
                self.assertEqual(self.session.texts, ["这是什么"] * 2 if view else ["讲个笑话"])
                self.assertEqual(self.live._live.turn.frame and self.live._live.turn.frame["window_id"], 8 if view else None)

    def test_a_model_that_needs_the_screen_after_all_is_asked_once_more_with_the_picture(self):
        self.routed({"route": "ask", "view": False})
        self.frame(1)
        self.ask("这个怎么样", "auto")
        self.assertTrue(support.wait_for(lambda: self.session.mode == "plain"))
        for again in (True, False):
            for item in Lines(-1, self.session.revision, 0, 0).feed('["look"]\n'):
                self.session.emit(item)
            self.session.emit(ReplyEnd(-1, self.session.revision))
            if again:
                self.assertTrue(support.wait_for(lambda: self.session.mode == "ask"))
            else:
                self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
            self.assertEqual(self.session.texts, ["这个怎么样"] * 3)

    def test_a_request_that_forbids_looking_never_gets_a_picture_whatever_the_model_says(self):
        self.frame(1)
        self.ask("不要看屏幕，讲个笑话", "auto")
        self.assertTrue(support.wait_for(lambda: self.session.texts))
        self.session.emit(Command("look", (), -1, self.session.revision))
        self.session.emit(ReplyEnd(-1, self.session.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.assertEqual((self.session.mode, len(self.session.texts)), ("blind", 1))

    def test_a_spoken_request_gets_one_short_answer_before_the_reply_and_nothing_else_does(self):
        voice = self.relay

        def ready(reactor, frame, current):
            reactor._listening = ticket = object()
            reactor._prepared = (ticket, voice, "嗯，我在。", object())

        self.relay.prepared_for = lambda ready, text: True
        add = self.relay.add_clause
        self.relay.add_clause = lambda utterance, text, prepared=None: add(utterance, text)
        self.router.always = ASK
        self.frame(1)

        def spoken(text, *phases, draft=True):
            before = len(self.relay.calls)
            for phase in phases:
                self.live.input(dict(session_id=self.live.state()["session_id"], phase=phase, mode="auto", draft_id="d"))
            if text:
                data = dict(session_id=self.live.state()["session_id"], phase="text", mode="auto", text=text)
                self.live.input({**data, **({"draft_id": "d"} if draft else {})})
            return [c[2] for c in self.relay.calls[before:] if c[0] == "clause"]

        with patch("live.reactor.Reactor.listen", ready):
            self.assertEqual(spoken("这是什么", "draft_begin", "draft_ready"), ["嗯，我在。"])
            self.assertTrue(support.wait_for(lambda: self.live._live.turn))
            self.session.emit(Command("say", ("这是一张表。",), 1, self.session.revision))
            self.session.emit(ReplyEnd(1, self.session.revision))
            self.assertTrue(support.wait_for(lambda: any(c[0] == "clause" and "表" in c[2] for c in self.relay.calls)))
            self.assertEqual(sum(c[0] == "begin" for c in self.relay.calls), 1)
            self.assertEqual(spoken("这是什么", draft=False), [])
            self.assertEqual(spoken("我自己来", "draft_begin", "draft_ready").count("嗯，我在。"), 0)
            self.assertEqual(spoken("等等", "draft_begin", "draft_ready"), [])
            self.assertEqual(spoken(None, "draft_begin", "draft_ready", "draft_discard"), [])
            before, self.live._live.reactor._voice = len(voice.calls), lambda: None  # muted
            spoken("这是什么", "draft_begin", "draft_ready")
            self.assertFalse([c for c in voice.calls[before:] if c[0] == "clause"])

    def routed(self, answer):
        """The session restarted with a router that gives answer."""
        self.router = FakeRouter(answer)
        self.live.stop()
        self.live.start()
        self.session = self.opened[-1]
        return self.router

    def test_a_refusal_the_router_reads_as_a_stop_ends_her_work(self):
        router = self.routed({"route": "stop"})
        self.frame(1)
        self.live._live.turn = acting("tidy the folder")
        self.assertEqual(self.ask("leave the rest as it is", "auto")[0], 200)
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None and router.calls))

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
            self.assertEqual(self.frame(1), "blacklisted")
            path.write_text(whole, encoding="utf-8")
            # Window-level blocker callback (e.g. from attention/capture) refuses the frame.
            self.live._window_blocked = lambda wid: "blacklisted" if wid == 99 else None
            self.assertEqual(self.frame(2, window_id=99), "blacklisted")
            # Secure input refuses frames regardless of window_id.
            self.live._secure_input = lambda: True
            self.assertEqual(self.frame(3), "secure_input")
            self.assertEqual(self.session.frames, [])
            # Once clear, a normal frame is accepted.
            self.live._secure_input = lambda: False
            self.assertIsNone(self.frame(4))
            self.assertEqual(self.session.frames, [4])


class QueuedRequestTest(unittest.TestCase):
    """A request typed while she acts waits for her work; a stop drops both."""

    def stream(self):
        import test_live_commands as fixtures
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        return s

    def acting(self, s):
        """The act turn she is carrying out for "点击保存草稿"."""
        self.assertEqual(self.type(s, "点击保存草稿")[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is not None and s.live._live.turn.mode == "act"))
        return s.live._live.turn

    def type(self, s, text):
        return s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=text))

    def test_a_stop_while_requests_wait_stops_her_and_starts_none_of_them(self):
        stops = (lambda s, turn: self.type(s, "等等"),
                 lambda s, turn: s.live.input(dict(phase="interrupt", session_id=s.session, mode="act",
                                                   token=turn.input_id)))
        for stop in stops:
            with self.subTest(stop=stops.index(stop)):
                s = self.stream()
                turn = self.acting(s)
                s.router.always = dict(ACT, when="after")
                self.type(s, "点击审核")
                self.assertTrue(support.wait_for(lambda: s.live._live.queued))
                self.assertEqual(stop(s, turn)[0], 200)
                self.assertTrue(turn.cancelled.is_set())
                self.assertFalse(s.live._live.queued)
                support.settle(self, "live-commands")
                self.assertIsNone(s.live._live.turn)
                self.assertNotIn("点击审核", s.provider.texts)

    def draft(self, s, phase, **extra):
        return s.live.input(dict(phase=phase, session_id=s.session, mode="auto", draft_id="spoken", **extra))[0]

    def dictate(self, s, text):
        """The talk key pressed, then text sent, while she acts."""
        for phase in ("draft_begin", "draft_ready"):
            self.assertEqual(self.draft(s, phase), 200)
        self.assertEqual(self.draft(s, "text", text=text, request_id="spoken"), 200)

    def test_the_talk_key_leaves_her_work_running_and_the_words_decide(self):
        s = self.stream()
        turn = self.acting(s)
        self.assertEqual(self.draft(s, "draft_begin"), 200)
        s.provider.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
        self.assertIs(s.live._live.turn, turn)
        self.assertEqual(self.draft(s, "draft_discard"), 200)
        self.assertIs(s.live._live.turn, turn)

        s = self.stream()
        turn = self.acting(s)
        self.dictate(s, "停")
        self.assertTrue(turn.cancelled.is_set())
        self.assertEqual((s.live._live.turn, s.live.state()["on"]), (None, True))

    def test_a_spoken_press_waits_for_its_route_without_asking_again(self):
        s = self.stream()
        s.router.go.clear()
        self.addCleanup(s.router.go.set)
        s.actions = {"1": "下一页"}
        s.after = lambda _: dict(verified=True)
        self.dictate(s, "点下一页")
        self.assertTrue(support.wait_for(lambda: s.router.calls))
        self.assertTrue(s.provider.asked.wait(1))
        s.provider.emit(Command("click", ("下一页",), 1, s.provider.revision))
        s.provider.emit(ReplyEnd(1, s.provider.revision))
        self.assertEqual(s.dispatches, [])
        s.router.go.set()
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        self.assertEqual((s.provider.texts, s.dispatches), (["点下一页"], ["1"]))

    def test_only_the_open_draft_routes_words_without_waiting_for_the_decision(self):
        from infra.request_schemas_generated import REQUEST_SCHEMAS
        from infra.schema import first_problem
        s = self.stream()
        body = dict(session_id=s.session, phase="draft_words", mode="auto", draft_id="spoken", text="点击审核")
        schema = REQUEST_SCHEMAS["live-input-request.json"]
        self.assertIsNone(first_problem(schema, dict(body, text="中" * 2000)))
        self.assertIsNotNone(first_problem(schema, dict(body, text="中" * 2001)))
        stale = (409, {"error": "stale_draft"})
        self.assertEqual(s.live.input(body), stale)
        s.router.go.clear()
        self.addCleanup(s.router.go.set)
        self.draft(s, "draft_begin")
        self.assertEqual(s.live.input(body)[0], 200)
        self.assertTrue(support.wait_for(lambda: s.router.calls))
        self.assertFalse(s.router.answered.is_set())
        self.draft(s, "draft_discard")
        self.assertEqual(s.live.input(body), stale)
        s.router.go.set()
        support.settle(self, "live-route")
        self.assertEqual(s.provider.texts, [])

    def test_stop_words_cut_the_work_before_the_sentence_ends(self):
        s = self.stream()
        trace = []
        s.live.trace = lambda *_, attrs, **kw: trace.append(attrs)
        turn = self.acting(s)
        s.after = lambda _: dict(verified=True)
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        self.draft(s, "draft_begin")
        self.assertEqual(self.draft(s, "draft_words", text="等等"), 200)
        self.assertTrue(turn.cancelled.is_set())
        self.assertTrue(any(e.get("stop_to_last_input_ms", 1) <= 0 for e in trace))
        self.draft(s, "draft_ready")
        self.assertEqual(self.draft(s, "text", text="等等我把这个写完", request_id="more"), 200)
        self.assertTrue(s.live.state()["on"])

    def test_a_possible_screen_refusal_turns_off_draft_prefill(self):
        s = self.stream()
        s.router.go.clear()
        self.addCleanup(s.router.go.set)
        self.draft(s, "draft_begin")
        for text in ("No need to watch", "别再盯着我的画面", "画像は確認しなくていい"):
            with self.subTest(text=text):
                self.draft(s, "draft_words", text=text)
                self.assertFalse(s.provider.attending)

    def test_no_partial_form_value_reaches_the_router(self):
        s = self.stream()
        self.draft(s, "draft_begin")
        for text in ('Fill Name with "Bo', 'Fill Name with "Bob"', '在姓名填入「Bob」，点下一步', '名前に「Bob」を入力して'):
            self.draft(s, "draft_words", text=text)
            support.settle(self, "live-route")
        self.draft(s, "draft_words", text='Fill Name with "Bob", click Next, check the page shows "Ready"')
        support.settle(self, "live-route")
        self.assertNotIn("Bo", str((s.router.calls, s.provider.texts)))

    def test_a_revised_draft_counts_a_scroll_still_in_flight(self):
        s, release = self.stream(), threading.Event()
        self.addCleanup(release.set)
        s.after = lambda _: release.wait(5) and dict(verified=True)
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="Scroll down once")
        self.assertTrue(s.provider.asked.wait(2))
        s.provider.emit(Command("scroll", (100, 100, 4), 1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        goal = "Scroll down once and look at the title"
        self.draft(s, "draft_words", text=goal)
        support.settle(self, "live-route")
        self.draft(s, "draft_ready")
        self.draft(s, "text", text=goal, request_id="final")
        release.set()
        self.assertTrue(support.wait_for(lambda: s.provider.texts[-1] == goal))
        s.provider.emit(Command("scroll", (100, 100, 4), 1, s.provider.revision))
        s.provider.emit(ReplyEnd(1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, [None])

    def test_new_words_retire_the_old_steps_and_keep_the_first_receipt(self):
        s = self.stream()
        s.actions["1"] = "下一页"
        s.after = lambda _: dict(verified=True)
        trace = []
        s.live.trace = lambda *_, attrs, **kw: trace.append(attrs)
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="点下一页")
        self.assertTrue(support.wait_for(lambda: s.provider.texts))
        self.assertEqual(s.provider.finals, [False])
        old = s.provider.revision
        s.provider.emit(Command("click", ("下一页",), 1, old))
        self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
        s.provider.emit(Command("click", ("发送",), 1, old))
        self.draft(s, "draft_words", text="点下一页再审核")
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        self.draft(s, "draft_ready")
        self.draft(s, "text", text="点下一页再审核，不发送", request_id="r")
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 3))
        self.assertEqual(s.provider.finals, [False, False, True])
        self.assertEqual(s.provider.receipts[0]["sent"], True)
        rev = s.provider.revision
        s.provider.emit(Command("click", ("下一页",), 1, rev))
        s.provider.emit(Command("click", ("审核",), 1, rev))
        s.provider.emit(ReplyEnd(1, rev))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, ["1", "3"])
        self.assertTrue(any(e.get("dropped_steps") for e in trace))
        self.assertNotIn("下一页", str(trace))

    def test_a_local_click_goes_ahead_but_a_judgement_and_speech_wait_for_matching_words(self):
        s = self.stream()
        trace = []
        s.live.trace = lambda *_, attrs, **kw: trace.append(attrs)
        s.actions["1"] = "下一页"
        s.after = lambda _: dict(verified=True)
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="点下一页再审核")
        self.assertTrue(support.wait_for(lambda: s.provider.texts))
        rev = s.provider.revision
        for title in ("下一页", "审核"):
            s.provider.emit(Command("click", (title,), 1, rev))
        s.provider.emit(ReplyEnd(1, rev))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        self.draft(s, "draft_ready")
        self.assertEqual((s.dispatches, s.judged), (["1"], []))
        self.assertFalse(any(n == "line" for n, _ in s.events))
        self.assertEqual(self.draft(s, "text", text=" 点下一页再审核。 ", request_id="r"), 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual((s.dispatches, s.provider.finals), (["1", "3"], [False]))
        for key in ("draft_to_first_input_ms", "draft_to_first_answer_ms"):
            self.assertTrue(any(key in e for e in trace), trace)
        self.assertFalse(s.provider.attending)

    def test_search_results_after_a_window_change_need_no_frame_number(self):
        s = self.stream()
        s.router.always = ASK
        self.type(s, "这个城市天气怎么样？")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn))
        s.live.invalidate(s.session)
        s.frame(2)
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        with patch("live.sites.results", return_value=[{"title": "天气", "excerpt": "晴"}]):
            s.provider.emit(Command("search", ("天气",), 2, s.provider.revision))
            s.provider.emit(ReplyEnd(2, s.provider.revision))
            self.assertTrue(support.wait_for(lambda: s.provider.mode == "results"))
        s.provider.emit(Command("say", ("晴。",), -1, s.provider.revision))
        s.provider.emit(ReplyEnd(-1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: any(d.get("text_delta") == "晴。" for _, d in s.events), timeout=1))

    def test_a_revised_count_includes_each_press_already_sent(self):
        s = self.stream()
        s.actions = {"1": "下一页"}
        s.after = lambda _: dict(verified=True)
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="点两次下一页")
        self.assertTrue(support.wait_for(lambda: s.provider.texts))
        for _ in range(2):
            s.provider.emit(Command("click", ("下一页",), 1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: len(getattr(s.provider, "receipts", [])) == 2 and s.provider.receipts[-1]["verified"]))
        self.draft(s, "draft_ready")
        self.draft(s, "text", text="点三次下一页", request_id="three")
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        for _ in range(3):
            s.provider.emit(Command("click", ("下一页",), 1, s.provider.revision))
        s.provider.emit(ReplyEnd(1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, ["1"] * 3)

    def test_a_queued_launch_does_not_leave_the_previous_answer_on_the_bar(self):
        s = self.stream()
        s.live.input(dict(phase="text", session_id=s.session, mode="auto", text="点击审核", request_id="first"))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn))
        s.router.always = dict(opens("website", "example.org"), when="after")
        self.type(s, "open example.org")
        self.assertTrue(support.wait_for(lambda: s.live._live.queued))
        with patch("live.turn.launch") as launch:
            s.provider.emit(Command("say", ("哪一个？",), 1, s.provider.revision))
            s.provider.emit(ReplyEnd(1, s.provider.revision))
            self.assertTrue(support.wait_for(lambda: launch.called and s.live._live.turn is None))
        self.assertEqual(s.live.input(dict(phase="panel", session_id=s.session, mode="auto"))[1], {"code": "ready"})

    def test_what_the_user_did_growing_older_does_not_ask_the_model_again(self):
        s = self.stream()
        did = lambda ago: dict(events=[dict(kind="click", label="审核", ago=ago)], pointer=dict(x=40, y=60))
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="点审核", activity=did(1))
        self.assertTrue(support.wait_for(lambda: s.provider.texts))
        first = s.provider.revision
        self.draft(s, "draft_words", text="点审核", activity=did(1.4))
        support.settle(self, "live-route")
        self.draft(s, "draft_ready")
        self.draft(s, "text", text="点审核", activity=did(2))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn))
        self.assertEqual((s.provider.revision, len(s.provider.texts)), (first, 1))
        self.assertEqual(s.live._live.turn.journal.provisional, False)

    def test_discard_drops_a_waiting_step_and_its_answer(self):
        s = self.stream()
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="点审核")
        self.assertTrue(support.wait_for(lambda: s.provider.texts))
        s.provider.emit(Command("click", ("审核",), 1, s.provider.revision))
        s.provider.emit(ReplyEnd(1, s.provider.revision))
        self.draft(s, "draft_discard")
        support.settle(self, "live-commands")
        self.assertEqual((s.dispatches, s.judged, s.live._live.turn), ([], [], None))
        self.assertFalse(any(n == "line" for n, _ in s.events))

        s.router.always = ASK
        self.draft(s, "draft_begin")
        self.draft(s, "draft_words", text="不要看屏幕，讲个笑话")
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        self.assertEqual(s.provider.mode, "blind")
        s.provider.emit(Command("say", ("一个笑话。",), -1, s.provider.revision))
        s.provider.emit(ReplyEnd(-1, s.provider.revision))
        self.draft(s, "draft_ready")
        self.assertFalse(any(n == "line" for n, _ in s.events))
        self.draft(s, "text", text="不要看屏幕，讲个笑话！", request_id="answer")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual("".join(d["text_delta"] for n, d in s.events if n == "line"), "一个笑话。")
        self.assertEqual(s.provider.finals, [False, False])

    def test_a_picture_change_does_not_restore_view_during_readback(self):
        s, release = self.stream(), threading.Event()
        self.addCleanup(release.set)
        s.after = lambda _: release.wait(5) and dict(verified=True)
        turn = self.acting(s)
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        s.router.always = dict(ACT, view=False)
        self.type(s, "不要看屏幕")
        support.settle(self, "live-route")
        s.live.invalidate()
        s.frame(2)
        release.set()
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) > 1 or not s.live._live.turn))
        self.assertEqual((s.provider.texts, s.provider.attending), (["点击保存草稿"], False))

    def test_a_correction_waits_for_the_dispatched_step_and_drops_only_the_tail(self):
        s = self.stream()
        finish = threading.Event()
        self.addCleanup(finish.set)
        s.after = lambda _: finish.wait(5) and dict(verified=True)
        turn = self.acting(s)
        self.assertTrue(support.wait_for(lambda: s.provider.texts))
        first = s.provider.words
        for title in ("保存草稿", "发送"):
            s.provider.emit(Command("click", (title,), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        self.dictate(s, "然后点审核")
        support.settle(self, "live-route")
        self.assertIs(s.live._live.turn, turn)
        self.assertEqual(len(s.provider.texts), 1)
        finish.set()
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        self.assertTrue(all(t in s.provider.texts[-1] for t in ("点击保存草稿", "然后点审核")))
        self.assertTrue(s.provider.receipts[0]["verified"])
        s.provider.emit(Command("click", ("发送",), 1, turn.revision, words=first))
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        s.provider.emit(ReplyEnd(1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, ["1", "3"])

    def reverse_routes(self, s, first, second):
        release, started = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        threads = []

        def route(text, state, timeout, draft=None):
            if text == first[0]:
                started.set()
                release.wait(5)
                return first[1]
            threads.append(threading.current_thread())
            return second[1]
        s.router.route = route
        for request, text in (("first", first[0]), ("second", second[0])):
            self.assertEqual(s.live.input(dict(session_id=s.session, mode="auto", phase="text", text=text, request_id=request))[0], 200)
            self.assertTrue(started.wait(2))
        self.assertTrue(support.wait_for(lambda: threads))
        threads[0].join(2)
        return release

    def test_reverse_route_completion_keeps_word_order_and_the_latest_step_preference(self):
        s = self.stream()
        turn = self.acting(s)
        first, second = "Use red and stop asking", "Use blue and ask before each step"
        self.reverse_routes(s, (first, dict(ACT, each_step=False)), (second, dict(ACT, each_step=True))).set()
        support.settle(self, "live-route")
        self.assertTrue(support.wait_for(lambda: second in s.provider.texts[-1] and first in s.provider.texts[-1]))
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches or s.live.state()["phase"] == "review"))
        self.assertEqual((s.judged[-1]["user_words"], s.live._live.request_id, s.dispatches),
                         (["点击保存草稿", first, second], "second", []))

    def test_an_instead_request_cannot_be_undone_by_a_late_correction(self):
        s = self.stream()
        self.acting(s)
        release = self.reverse_routes(s, ("Use work email", ACT), ("Scroll instead", dict(ACT, when="instead")))
        release.set()
        support.settle(self, "live-route")
        self.assertTrue(support.wait_for(lambda: s.provider.texts[-1:] == ["Scroll instead"]))
        s.provider.emit(ReplyEnd(1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: not s.live._live.turn or "Use work email" in s.provider.texts[-1]))
        self.assertEqual(s.provider.texts[-1], "Scroll instead")

    def test_a_press_waits_for_the_step_preference_just_spoken(self):
        s = self.stream()
        turn = self.acting(s)
        s.router.always = dict(ASK, each_step=True)
        s.router.go.clear()
        self.addCleanup(s.router.go.set)
        self.type(s, "Ask me before every click?")
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.judged))
        s.router.go.set()
        self.assertTrue(support.wait_for(lambda: s.dispatches or s.live.state()["phase"] == "review"))
        self.assertEqual((s.dispatches, s.live.state()["phase"]), ([], "review"))

    def test_a_side_question_changes_review_for_a_press_already_being_judged(self):
        s, release = self.stream(), threading.Event()
        self.addCleanup(release.set)
        turn = self.acting(s)
        judge = s.controller.semantic.run

        def delayed(*args, **kw):
            result = judge(*args, **kw)
            release.wait(5)
            return result
        s.controller.semantic.run = delayed
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.judged))
        s.router.always = dict(ASK, each_step=True)
        self.type(s, "Could you ask me before every step from now on?")
        self.assertTrue(support.wait_for(lambda: s.provider.asides))
        release.set()
        self.assertTrue(support.wait_for(lambda: s.dispatches or s.live.state()["phase"] == "review"))
        self.assertEqual((s.dispatches, s.live.state()["phase"]), ([], "review"))

    def test_a_late_correction_continues_the_task_it_was_spoken_to(self):
        s = self.stream()
        s.after = lambda _: dict(verified=True)
        s.router.always = dict(ACT, bans=["send"])
        first = self.acting(s)
        s.router.always = dict(ACT, when="after")
        self.type(s, "然后点审核")
        support.settle(self, "live-route")
        s.provider.emit(Command("click", ("保存草稿",), 1, first.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        s.router.always = dict(ACT, when="now", bans=["delete"])
        s.router.go.clear()
        self.addCleanup(s.router.go.set)
        self.dictate(s, "不对，另一个")
        s.provider.emit(ReplyEnd(1, first.revision))
        self.assertTrue(support.wait_for(lambda: s.provider.texts[-1:] == ["然后点审核"]))
        second = s.provider.revision
        s.router.go.set()
        support.settle(self, "live-route")
        self.assertEqual(s.live._live.turn.goal, "然后点审核")
        before = len(s.provider.texts)
        s.provider.emit(Command("click", ("审核",), 1, second))
        s.provider.emit(ReplyEnd(1, second))
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) > before))
        self.assertEqual(s.provider.texts[-1], "点击保存草稿\n不对，另一个")
        self.assertEqual([r["named"] for r in s.provider.receipts], ["保存草稿"])
        s.provider.emit(Command("click", ("发送",), 1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, ["1", "3"])
        self.assertEqual(s.judged[-1]["user_words"], ["点击保存草稿", "不对，另一个"])
        self.assertEqual(s.judged[-1]["told_not_to"], ["delete", "send"])

    def test_questions_are_spoken_beside_the_act_even_when_routed_after(self):
        s, relay = self.stream(), FakeRelay()
        s.live._live.reactor._voice = lambda: relay
        turn = self.acting(s)
        for route in ("ask", "guide"):
            s.router.always = dict(ASK, route=route, when="after")
            self.type(s, "审核在哪")
            self.assertTrue(support.wait_for(lambda: s.provider.asides))
            ident, question = s.provider.asides.pop()
            self.assertEqual(question, "审核在哪")
            s.provider.emit(Command("say", ("在左边。",), 1, turn.revision, aside=ident))
            s.provider.emit(ReplyEnd(1, turn.revision, aside=ident))
            self.assertIs(s.live._live.turn, turn)
        self.assertEqual([c[2] for c in relay.calls if c[0] == "clause"], ["在左边。"] * 2)
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches == ["3"]))

    def test_once_more_during_the_same_operation_presses_once_more(self):
        s = self.stream()
        s.actions = {"1": "下一页"}
        s.after = lambda _: dict(verified=True)
        s.request("点击下一页")
        s.emit("click", "下一页")
        self.assertTrue(support.wait_for(lambda: any(r["verified"] for r in getattr(s.provider, "receipts", []))))
        self.type(s, "再点一次下一页")
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        s.emit("click", "下一页")
        s.done()
        self.assertEqual(s.dispatches, ["1", "1"])

    def test_once_more_said_too_late_presses_once_more(self):
        s = self.stream()
        s.actions = {"1": "下一页"}
        s.after = lambda _: dict(verified=True)
        first = self.acting(s)
        s.provider.emit(Command("click", ("下一页",), 1, first.revision))
        self.assertTrue(support.wait_for(lambda: s.dispatches))
        s.router.always = dict(ACT, when="now")
        s.router.go.clear()
        self.addCleanup(s.router.go.set)
        self.type(s, "再点一次下一页")
        s.provider.emit(ReplyEnd(1, first.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        before = len(s.provider.texts)
        s.router.go.set()
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) > before))
        s.provider.emit(Command("click", ("下一页",), 1, s.provider.revision))
        s.provider.emit(ReplyEnd(1, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, ["1", "1"])

    def test_a_side_reply_ends_on_stop_and_outlives_a_change_of_the_view(self):
        for stop in (True, False):
            with self.subTest(stop=stop):
                s = self.stream()
                turn = self.acting(s)
                s.router.always = ASK
                self.type(s, "审核在哪")
                support.settle(self, "live-route")
                ident, _ = s.provider.asides.pop()
                s.provider.emit(ReplyEnd(1, turn.revision))
                self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
                if stop:
                    self.type(s, "等等")
                else:
                    s.live.invalidate()
                s.provider.emit(Command("say", ("在左边。",), 1, turn.revision, aside=ident))
                self.assertEqual("在左边。" in [data["text_delta"] for name, data in s.events if name == "line"], not stop)

    def test_a_late_side_answer_and_the_result_reach_the_bar_waiting_for_the_question(self):
        s = self.stream()
        s.request("点审核", request_id="main")
        s.router.always = ASK
        s.live.input(dict(phase="text", session_id=s.session, mode="auto", text="审核在哪", request_id="q"))
        self.assertTrue(support.wait_for(lambda: s.provider.asides))
        ident, _ = s.provider.asides.pop()
        s.done()
        panel = dict(phase="panel", session_id=s.session, mode="auto")
        result = s.live.input(panel)[1]["label"]
        s.provider.emit(Command("say", ("在左边。",), 1, s.revision, aside=ident))
        self.assertEqual(s.live.input(panel)[1], dict(code="answer", token="q", label=result + "\n在左边。"))

    def test_an_earlier_side_answer_is_never_shown_as_the_next_questions_answer(self):
        s = self.stream()
        s.request("点审核", request_id="main")
        s.router.always = ASK
        panel = dict(phase="panel", session_id=s.session, mode="auto")
        for request in ("first", "last"):
            s.live.input(dict(panel, phase="text", text=request, request_id=request))
        support.settle(self, "live-route")
        (first, _), (last, _) = s.provider.asides
        s.done()
        s.provider.emit(Command("say", ("Earlier.",), 1, s.revision, aside=first))
        s.provider.emit(ReplyEnd(1, s.revision, aside=first))
        self.assertNotIn("Earlier.", s.live.input(panel)[1]["label"])
        s.provider.emit(Command("say", ("Latest.",), 1, s.revision, aside=last))
        self.assertEqual(s.live.input(panel)[1], dict(code="answer", token="last", label="这次我没有操作电脑。\nLatest."))

    def test_the_bar_shows_an_answer_given_beside_the_act_and_then_the_result(self):
        s = self.stream()
        turn = self.acting(s)
        s.router.always = dict(ASK, when="after")
        s.live.input(dict(phase="text", session_id=s.session, mode="auto", text="审核在哪", request_id="question"))
        self.assertTrue(support.wait_for(lambda: s.provider.asides))
        ident, _ = s.provider.asides.pop()
        for sentence in ("在左边。", "是第二个。"):
            s.provider.emit(Command("say", (sentence,), 1, turn.revision, aside=ident))
        def shown():
            return s.live.input(dict(phase="panel", session_id=s.session, mode="auto"))[1]
        self.assertTrue(support.wait_for(lambda: shown().get("label", "").startswith("在左边。是第二个。")))
        self.assertEqual((shown()["code"], shown()["token"]), ("acting", turn.input_id))
        self.assertNotIn("在左边", str([d for n, d in s.events if n == "live.notice"]), "the answer is read from the panel only")
        s.provider.emit(Command("click", ("审核",), 1, turn.revision))
        s.provider.emit(ReplyEnd(1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual((shown()["code"], shown()["token"]), ("answer", "question"))
        s.provider.emit(Command("say", ("旁边是保存。",), 1, turn.revision, aside=ident))
        s.provider.emit(ReplyEnd(1, turn.revision, aside=ident))
        self.assertEqual(shown()["label"], "操作已发出，还没能核实结果。\n在左边。是第二个。旁边是保存。")

    def test_starting_to_speak_keeps_a_pending_decision_and_an_unspoken_answer_follows_the_window(self):
        s = self.stream()
        s.router.always = ASK
        s.router.go.clear()
        self.type(s, "这个窗口是什么")
        self.assertTrue(support.wait_for(lambda: s.router.calls))
        self.draft(s, "draft_begin")
        s.router.go.set()
        self.assertTrue(support.wait_for(lambda: s.live._live.turn))
        turn = s.live._live.turn
        self.draft(s, "draft_discard")
        self.assertIs(s.live._live.turn, turn)
        s.live.frame(2, "other", 1600, 1040, 456, time.time(), pid=88, **window_view(BOUNDS, 1600, 1040))
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        s.provider.emit(Command("say", ("旧",), 1, turn.revision))
        s.provider.emit(Command("say", ("新",), 2, s.provider.revision))
        s.provider.emit(ReplyEnd(2, s.provider.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual("".join(d["text_delta"] for n, d in s.events if n == "line"), "新")

    def test_a_correction_keeps_what_the_user_told_her_not_to_do_until_their_later_words_ask_for_it(self):
        for first, then, asked, card in (({}, {}, {"send"}, False), ({}, dict(bans=["send"]), set(), None), (dict(bans=["send"]), {}, set(), None),
                                         (dict(bans=["send"]), {}, {"send"}, False), ({}, {}, set(), True),
                                         (dict(bans=["send"]), dict(when="instead"), set(), True)):
            with self.subTest(first=first, then=then, asked=asked):
                s = self.stream()
                s.after, s.asked_for = lambda _: dict(verified=True), asked
                s.router.always = dict(ACT, **first)
                turn = self.acting(s)
                s.router.always, results = dict(ACT, **then), s.results()
                self.assertEqual(self.type(s, "称呼改成王总")[0], 200)
                self.assertTrue(support.wait_for(lambda: "称呼改成王总" in s.provider.texts[-1]))
                s.provider.emit(Command("click", ("发送",), 1, s.live._live.revision))
                if card:
                    s.notice("review")
                else:
                    s.provider.emit(ReplyEnd(1, s.live._live.revision))
                    ended = "forbidden" if card is None else "verified"
                    self.assertTrue(support.wait_for(lambda: results[-1:] == [ended]), results)
                self.assertEqual(s.dispatches, ["2"] if card is False else [])

    def test_a_payment_that_went_out_is_not_told_again_by_a_correction(self):
        s = self.stream()
        s.actions, s.after = {"1": "付款", "2": "保存"}, lambda _: dict(verified=True)
        s.router.always, s.asked_for, s.times = dict(ACT, steps="many"), {"pay"}, 1
        turn = self.acting(s)
        s.provider.emit(Command("click", ("付款",), 1, s.live._live.revision))
        self.assertTrue(support.wait_for(lambda: any(r.get("verified") for r in getattr(s.provider, "receipts", []))))
        s.router.always = ACT
        self.assertEqual(self.type(s, "字号改大一点")[0], 200)
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        s.provider.emit(Command("click", ("付款",), 1, s.live._live.revision))
        s.notice("review")
        self.assertEqual(s.dispatches, ["1"])
        self.assertEqual((len(s.judged[-1]["user_words"]), [one["became"] for one in s.judged[-1]["before"]]), (2, ["done"]))

    def test_a_spoken_correction_follows_her_own_step_but_not_the_users_move(self):
        for text, op, value, sent in (("click Review instead", "click", "Review", "2"), ('Fill Name with "Bob"', "fill", "Bob", "1")):
            for user in (False, True):
                with self.subTest(op=op, user=user):
                    s, focus = self.stream(), ["3"]
                    s.form()
                    plain = s.client.call

                    def call(method, args, **kw):
                        if method == "desktop_act":
                            focus[0] = args.get("element_id")
                        return dict(plain(method, args, **kw), focused=focus[0])
                    s.client.call = call
                    self.assertEqual(self.type(s, 'Fill Name with "Ada"')[0], 200)
                    self.assertTrue(support.wait_for(lambda: s.live._live.turn and s.live._live.turn.yields))
                    self.assertEqual(self.draft(s, "draft_begin"), 200)
                    self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor))
                    s.provider.emit(Command("fill", ("Ada",), 1, s.live._live.revision))
                    self.assertTrue(support.wait_for(lambda: any(r.get("verified") for r in getattr(s.provider, "receipts", []))))
                    s.dispatches.clear()
                    if user:
                        focus[0] = "2"
                    results = s.results()
                    self.assertEqual(self.draft(s, "draft_ready"), 200)
                    self.assertEqual(self.draft(s, "text", text=text, request_id="spoken"), 200)
                    self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
                    s.provider.emit(Command(op, (value,), 1, s.live._live.revision))
                    s.provider.emit(ReplyEnd(1, s.live._live.revision))
                    self.assertTrue(support.wait_for(lambda: results))
                    self.assertEqual(s.dispatches, [] if user else [sent])

    def test_a_window_her_own_step_opens_keeps_the_recording_and_an_error_drops_it(self):
        for error in (None, "blocked"):
            with self.subTest(error=error):
                s = self.stream()
                s.after = lambda _: dict(verified=True)
                turn = self.acting(s)
                self.assertEqual(self.draft(s, "draft_begin", target=dict(pid=88, window_id=123, bounds=BOUNDS)), 200)
                s.provider.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))
                self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
                s.events.clear()
                s.live.invalidate(s.session, error=error)
                self.assertEqual(turn.cancelled.is_set(), bool(error))
                self.assertEqual(self.draft(s, "draft_ready"), 409 if error else 200)
                if error:
                    continue
                self.assertLessEqual({d["code"] for name, d in s.events if name == "live.notice"}, {"ready", "acting"})
                other = dict(pid=88, window_id=456, bounds=BOUNDS)
                self.assertEqual(self.draft(s, "text", text="点击审核", request_id="spoken", target=other), 200)
                s.live.frame(9, "dGVzdA==", 1600, 1040, 123, time.time(), pid=88, **window_view(dict(x=-800, y=45, width=800, height=520), 1600, 1040))
                self.assertTrue(support.wait_for(lambda: "点击审核" in s.provider.texts[-1]), s.events)
                s.provider.emit(Command("click", ("审核",), 9, s.live._live.revision))
                self.assertTrue(support.wait_for(lambda: s.dispatches == ["1", "3"]))
                before = len(s.provider.texts)
                s.live.invalidate(s.session)
                s.provider.emit(Command("click", ("发送",), 9, turn.revision))
                s.frame(10)
                self.assertTrue(support.wait_for(lambda: len(s.provider.texts) > before))
                self.assertEqual([r["named"] for r in s.provider.receipts if r["sent"]], ["保存草稿", "审核"])
                s.provider.emit(ReplyEnd(10, turn.revision))
                self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
                self.assertEqual(s.dispatches, ["1", "3"])

    def test_a_recording_goes_into_the_window_she_opened_unless_the_user_moves_the_focus_there(self):
        def clicked(s, show):
            s.router.always = ACT
            self.assertEqual(self.type(s, "点击保存草稿")[0], 200)
            self.assertTrue(support.wait_for(lambda: s.live._live.turn and s.live._live.turn.yields))
            yield
            s.provider.emit(Command("click", ("Review",), 1, s.live._live.revision))
            self.assertTrue(support.wait_for(lambda: s.dispatches))
            s.live.invalidate(s.session)
            show()

        def launched(s, show):
            s.router.always = opens("app", "Notes")
            with patch("live.intent.applications", return_value=[("Notes", "/N.app", "n")]), patch("live.turn.launch") as launch:
                release = threading.Event()
                launch.side_effect = lambda *a, **k: release.wait(5)
                self.assertEqual(self.type(s, "open Notes")[0], 200)
                self.assertTrue(support.wait_for(lambda: launch.called))
                yield
                release.set()
                self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
            self.assertTrue(s.live.state().get("capture_id"))  # else the shell would not tell her of the window
            show()
        for work in (clicked, launched):
            for mover in (None, "app", "user"):
                with self.subTest(work=work.__name__, mover=mover):
                    s = self.stream()
                    s.form()
                    plain, now = s.client.call, dict(window_id=123, focused="1", user_inputs=0)

                    def call(method, args, **kw):
                        view = plain(method, args, **kw)
                        view["elements"][1]["role"], view["tree"] = "AXTextField", view["tree"].replace("2 button Review", "2 text field Review")
                        return dict(view, target=dict(view["target"], window_id=now["window_id"]), focused=now["focused"],
                                    user_inputs=now["user_inputs"])
                    s.client.call = call
                    seq = [1]

                    def show():
                        now["window_id"] = 456
                        seq[0] += 1
                        s.live.frame(seq[0], "dGVzdA==", 1600, 1040, 456, time.time(), pid=88, **window_view(s_bounds, 1600, 1040))
                    s_bounds = dict(x=-800, y=45, width=800, height=520)
                    steps = work(s, show)
                    next(steps)
                    self.assertEqual(self.draft(s, "draft_begin", target=dict(pid=88, window_id=123, bounds=s_bounds)), 200)
                    self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor))
                    next(steps, None)
                    s.router.always = ACT
                    anchor = lambda: s.live._live.voice_anchor
                    self.assertTrue(support.wait_for(lambda: isinstance(anchor(), tuple) and anchor()[0]["window_id"] == 456), anchor())
                    if mover:
                        now["focused"] = "2"
                        if mover == "user":
                            now["user_inputs"] += 1
                        else:
                            self.assertTrue(support.wait_for(lambda: anchor()[2] == "2"))
                    s.dispatches.clear()
                    results = s.results()
                    self.assertEqual(self.draft(s, "draft_ready"), 200)
                    self.assertEqual(self.draft(s, "text", text="输入 hello", request_id="spoken",
                                                target=dict(pid=88, window_id=456, bounds=s_bounds)), 200)
                    show()
                    self.assertTrue(support.wait_for(lambda: s.provider.texts and "输入 hello" in s.provider.texts[-1]), s.events)
                    s.provider.emit(Command("insert", ("hello",), seq[0], s.live._live.revision))
                    s.provider.emit(ReplyEnd(seq[0], s.live._live.revision))
                    self.assertTrue(support.wait_for(lambda: results))
                    self.assertEqual((s.dispatches, results[-1] == "target_changed"),
                                     ([], True) if mover == "user" else (["insert_text"], False))

    def test_a_recording_that_ends_as_her_window_opens_goes_only_into_the_window_it_ended_in(self):
        for window in (123, 456):
            with self.subTest(window=window):
                s = self.stream()
                self.acting(s)
                self.assertTrue(support.wait_for(lambda: s.live._live.turn.yields))
                self.assertEqual(self.draft(s, "draft_begin"), 200)
                s.provider.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))
                self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
                s.live.invalidate(s.session)
                self.assertEqual(self.draft(s, "draft_ready"), 200)
                results = s.results()
                bounds = dict(x=-800, y=45, width=800, height=520)
                target = dict(pid=88, window_id=window, bounds=bounds, focus_id="a")
                self.assertEqual(self.draft(s, "text", text="点击审核", request_id="spoken", target=target), 200)
                s.live.frame(9, "dGVzdA==", 1600, 1040, 123, time.time(), pid=88, **window_view(bounds, 1600, 1040))
                self.assertTrue(support.wait_for(lambda: results or "点击审核" in s.provider.texts[-1]))
                s.provider.emit(Command("click", ("审核",), 9, s.live._live.revision))
                s.provider.emit(ReplyEnd(9, s.live._live.revision))
                self.assertTrue(support.wait_for(lambda: results))
                self.assertEqual(s.dispatches, ["1", "3"] if window == 123 else ["1"])

    def test_a_correction_cannot_type_if_the_caret_moved_during_dictation(self):
        s = self.stream()
        s.form()
        read = s.client.call
        s.client.call = lambda *args, **kw: dict(read(*args, **kw), focused="1")
        turn = self.acting(s)
        self.assertTrue(support.wait_for(lambda: turn.yields))
        target = dict(pid=88, window_id=123, bounds=turn.frame["focus"], focus_id="a", caret_offset=1)
        self.draft(s, "draft_begin", target=target)
        self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor))
        self.draft(s, "draft_ready")
        self.draft(s, "text", text="改成周三", request_id="spoken", target=dict(target, caret_offset=4))
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        s.provider.emit(Command("insert", ("周三",), 1, turn.revision))
        s.provider.emit(ReplyEnd(1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, [])

    def test_a_dictated_form_spoken_over_another_field_is_refused(self):
        s = self.stream()
        s.form()
        target = dict(pid=88, window_id=123, bounds=dict(x=-800, y=45, width=800, height=520), focus_id="a")
        self.assertEqual([self.draft(s, "draft_begin", target=target), self.draft(s, "draft_ready")], [200, 200])
        self.assertEqual(self.draft(s, "text", text="在Name填入「BLUE」，点击Review，最后显示「Ready」。", request_id="spoken",
                                    target=dict(target, focus_id="b")), 409)

    def test_a_spoken_correction_follows_the_focus_her_own_step_moved_before_she_finished(self):
        for hers in (True, False):
            with self.subTest(hers=hers):
                s = self.stream()
                s.after = lambda _: dict(verified=True)
                self.acting(s)
                self.assertTrue(support.wait_for(lambda: s.live._live.turn.yields))
                target = dict(pid=88, window_id=123, bounds=BOUNDS, focus_id="a")
                self.assertEqual(self.draft(s, "draft_begin", target=target), 200)
                self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor))
                if hers:
                    s.provider.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))
                s.provider.emit(ReplyEnd(1, s.live._live.revision))
                self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
                self.assertEqual(self.draft(s, "draft_ready"), 200)
                results = s.results()
                self.assertEqual(self.draft(s, "text", text="不是这个，写周三", request_id="spoken", target=dict(target, focus_id="b")), 200)
                s.frame(2)
                self.assertTrue(support.wait_for(lambda: (turn := s.live._live.turn) and turn.yields), s.events)
                asked = s.provider.resumes
                s.provider.emit(Command("insert", ("周三",), 2, s.provider.revision))
                self.assertTrue(support.wait_for(lambda: results or s.provider.resumes > asked))
                # The model is told that no field has the focus; a place the user moved ends the request.
                self.assertEqual(results, [] if hers else ["voice_target"])

    def test_speaking_over_her_stops_the_sentence_on_screen_too_and_not_her_work(self):
        s, relay, told = self.stream(), FakeRelay(), []
        relay.cancel_utterance = lambda *_args, **_kw: "s2"
        s.live._live.reactor._voice = lambda: relay
        s.live._live.reactor._speech_cancelled = lambda *cut: told.append(cut)
        turn = self.acting(s)
        with s.live._lock:
            s.live._live.reactor.say("我来点保存。")
        self.assertEqual(self.draft(s, "draft_begin"), 200)
        self.assertEqual(told, [("s2", "client_cancel")])
        self.assertIs(s.live._live.turn, turn)

    def test_work_that_ends_while_the_user_records_leaves_the_recording_alone(self):
        def opened(s):
            s.router.always = opens("app", "Notes")
            with patch("live.intent.applications", return_value=[("Notes", "/N.app", "n")]), patch("live.turn.launch") as launch:
                release = threading.Event()
                launch.side_effect = lambda *a, **k: release.wait(5)
                self.assertEqual(self.type(s, "open Notes")[0], 200)
                self.assertTrue(support.wait_for(lambda: launch.called))
                yield
                release.set()
                self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))

        def failed(s):
            self.acting(s)
            yield
            s.provider.emit(ReplyEnd(1, s.live._live.revision, reason="response_failed"))

        def clicked(s):
            s.after = lambda _: dict(verified=True)
            self.acting(s)
            yield
            s.provider.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))
            s.provider.emit(ReplyEnd(1, s.live._live.revision))
            self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        for work in (opened, failed, clicked):
            with self.subTest(work=work.__name__):
                s, relay = self.stream(), FakeRelay()
                s.live._live.reactor._voice = lambda relay=relay: relay
                steps = work(s)
                next(steps)
                self.assertEqual(self.draft(s, "draft_begin"), 200)
                s.events.clear()
                relay.calls.clear()
                next(steps, None)
                codes = {d["code"] for name, d in s.events if name == "live.notice"}
                self.assertLessEqual(codes, {"ready", "acting"})  # any other code drops the recording on the bar
                self.assertFalse([c for c in relay.calls if c[0] == "clause"])
                self.assertTrue(any(d["text_delta"] for name, d in s.events if name == "line"))
                self.assertEqual([self.draft(s, "draft_ready"), self.draft(s, "text", text="这是什么", request_id="spoken")], [200, 200])

    def test_a_spoken_request_that_waited_does_not_write_into_a_field_that_changed(self):
        s = self.stream()
        s.form()
        turn = self.acting(s)
        s.router.always = dict(ACT, when="after")
        self.assertEqual(self.draft(s, "draft_begin"), 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.voice_anchor))
        self.assertEqual(self.draft(s, "draft_ready"), 200)
        self.assertEqual(self.draft(s, "text", text='Fill Name with "Bob"', request_id="spoken"), 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.queued))
        plain = s.client.call
        s.client.call = lambda *a, **k: dict(plain(*a, **k), focused="1")
        s.provider.emit(ReplyEnd(1, s.live._live.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn not in (None, turn)))
        self.assertTrue(support.wait_for(lambda: s.provider.texts[-1] == 'Fill Name with "Bob"'))
        results = s.results()
        s.provider.emit(Command("fill", ("Bob",), 1, s.live._live.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results[0]), ([], "target_changed"))


class ReconnectTest(unittest.TestCase):
    """A connection lost while she works opens again once, and the request it cut goes on from what was dispatched."""
    GOAL = "点击保存草稿"

    stream = QueuedRequestTest.stream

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
        self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=goal))[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.turn and s.provider.texts[-1:] == [goal]))
        return s.live._live.turn

    @staticmethod
    def click(session, s):
        session.emit(Command("click", ("保存草稿",), 1, s.live._live.revision))

    @staticmethod
    def receipts(session):
        return [(r["op"], r["sent"], r["verified"]) for r in getattr(session, "receipts", [])]

    def test_reconnect_retries_a_submission_waiting_for_routing_or_a_picture(self):
        from test_live_commands import TARGET
        for case in ("routing", "picture", "other_window", "stop", "draft"):
            with self.subTest(case=case):
                picture = case != "routing"
                s, gate = self.stream(), threading.Event()
                opened = self.connections(s, gate)
                self.addCleanup(gate.set)
                trace = []
                s.live.trace = lambda *_, attrs, **kw: trace.append(attrs)
                data = dict(session_id=s.session, mode="auto")
                request = dict(data, phase="text", text=self.GOAL, request_id="first")
                if picture:
                    s.live.invalidate()
                    target = dict(TARGET, focus_id="a")
                    if case == "other_window":
                        target["window_id"] = 456
                    draft = dict(data, draft_id="d", target=target)
                    self.assertEqual(s.live.input(dict(draft, phase="draft_begin"))[0], 200)
                    if case != "draft":
                        self.assertEqual(s.live.input(dict(draft, phase="draft_ready"))[0], 200)
                    request.update(draft)
                    s.router.always = dict(ACT, bans=["send"])
                else:
                    s.router.go.clear()
                    self.addCleanup(s.router.go.set)
                sent = dict(data, phase="draft_words", draft_id="d", text=self.GOAL) if case == "draft" else request
                self.assertEqual(s.live.input(sent)[0], 200)
                if picture:
                    self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "readingView"))
                    s.router.always = ACT
                else:
                    self.assertTrue(s.provider.asked.wait(1))
                    self.click(s.provider, s)
                s.provider.emit(Ended("connection_lost"), wait=False)
                self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
                if case == "stop":
                    self.assertEqual(s.live.input(dict(data, phase="text", text="等等"))[0], 200)
                s.router.go.set()
                support.settle(self, "live-route")
                gate.set()
                self.assertTrue(support.wait_for(lambda: opened and not s.live._live.reopening))
                support.settle(self, "live-reconnect", "live-route")
                if picture:
                    s.frame(2)
                    support.settle(self, "live-view")
                fresh = opened[0]
                if case in ("stop", "draft"):
                    self.assertEqual((fresh.texts, s.dispatches), ([], []))
                    if case == "draft":
                        self.assertEqual(s.live.input(dict(data, phase="draft_discard", draft_id="d"))[0], 200)
                    continue
                if case == "other_window":
                    support.settle(self, "live-commands")
                    self.assertEqual((trace[-1]["reason"], s.dispatches), ("target_changed", []))
                    continue
                self.assertEqual(s.live.state()["phase"], "acting")
                self.assertTrue(fresh.asked.wait(1))
                self.assertEqual([e["source"] for e in trace if e["stage"] == "input"], ["voice" if picture else "text"] * 2)
                self.assertEqual(s.live.input(request)[0], 200)
                if picture:
                    fresh.emit(Command("click", ("发送",), 2, fresh.revision))
                else:
                    fresh.emit(ReplyEnd(1, fresh.revision))
                self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
                panel = s.live.input(dict(data, phase="panel"))[1]
                self.assertEqual((panel["token"], fresh.texts, s.dispatches), ("first", [self.GOAL], []))
                if picture:
                    self.assertEqual(s.judged[-1]["told_not_to"], ["send"])

    def test_reconnecting_after_a_spoken_correction_does_not_count_a_previous_click_as_focus(self):
        from test_live_commands import TARGET
        s = self.stream()
        opened = self.connections(s)
        s.form()
        read = s.client.call
        s.client.call = lambda *a, **kw: dict(read(*a, **kw), focused="1")
        turn = self.acting(s)
        s.provider.emit(Command("click", ("Review",), 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: self.receipts(s.provider) == [("click", True, False)]))
        s.spoken("改成周三", {"target": dict(TARGET, focus_id="a")}, {"target": dict(TARGET, focus_id="b")})
        self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2))
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: opened and opened[0].texts))
        fresh, results = opened[0], s.results()
        fresh.emit(Command("insert", ("周三",), 1, fresh.revision))
        fresh.emit(ReplyEnd(1, fresh.revision))
        self.assertTrue(support.wait_for(lambda: results))
        self.assertEqual((s.dispatches, results), (["2"], ["voice_target"]))

    def test_a_step_sent_but_not_verified_goes_to_the_new_connection_and_not_out_again(self):
        s = self.stream()
        opened = self.connections(s)
        self.acting(s)
        self.click(s.provider, s)
        self.assertTrue(support.wait_for(lambda: self.receipts(s.provider) == [("click", True, False)]))
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: opened and opened[0].texts == [self.GOAL]))
        self.assertTrue(s.live.state()["on"])
        fresh = opened[0]
        self.assertEqual(self.receipts(fresh), [("click", True, False)])
        self.click(fresh, s)
        self.assertTrue(support.wait_for(lambda: fresh.resumes))
        self.assertEqual(fresh.receipts[-1]["reason"], "no_effect_seen")
        fresh.emit(ReplyEnd(1, s.live._live.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
        self.assertEqual(s.dispatches, ["1"])

    def test_a_pause_at_the_loss_or_meanwhile_ends_the_session(self):
        s = self.stream()
        self.acting(s)
        s.live._paused = lambda: True
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: not s.live.state()["on"]))
        self.assertEqual(s.live.state()["ended"], "connection_lost")

        s = self.stream()
        gate = threading.Event()
        opened = self.connections(s, gate)
        self.acting(s)
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
        s.live._paused = lambda: True
        gate.set()
        self.assertTrue(support.wait_for(lambda: not s.live.state()["on"]))
        self.assertEqual((s.live.state()["ended"], len(opened)), ("connection_lost", 1))
        self.assertEqual(opened[0].texts, [])
        self.assertTrue(opened[0].closed.is_set())

    def reconnected_after(self, s, texts, asked=True, goal=GOAL):
        """The new connection and the notices since the loss, once it is open; texts were typed while it reconnected."""
        gate = threading.Event()
        opened = self.connections(s, gate)
        turn = self.acting(s, goal)
        turn.asked = asked
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
        since = len(s.events)
        for text in texts:
            self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=text))[0], 200)
        gate.set()
        self.assertTrue(support.wait_for(lambda: opened and (s.live._live is None or not s.live._live.reopening)))
        with s.live._lock:
            pass
        return opened[0], [d["code"] for e, d in s.events[since:] if e == "live.notice"]

    def test_a_stop_typed_while_it_reconnects_drops_the_cut_request_and_what_came_before_it(self):
        s = self.stream()
        fresh, notices = self.reconnected_after(s, ["把标题改成你好", "停下"])
        support.settle(self, "live-reconnect", "live-wake", "live-commands")
        self.assertEqual(fresh.texts, [])
        self.assertEqual((notices, s.live._live.turn), (["interrupted"], None))

    def test_a_stop_while_a_sleeping_session_reconnects_drops_the_waiting_request_and_ends_it_only_without_one(self):
        for asked, stop, on in ((True, dict(phase="text", text="停"), True), (True, dict(phase="interrupt", token="t"), True),
                                (False, dict(phase="text", text="停"), False), (True, dict(phase="text", text="别说了"), True),
                                (False, dict(phase="text", text="别说了"), False)):
            with self.subTest(asked=asked, stop=stop["phase"]):
                s, gate = self.stream(), threading.Event()
                s.router.always = ASK
                opened = self.connections(s, gate)
                s.live._live.active -= IDLE_SECONDS
                s.live.expire()
                s.provider.emit(Ended("connection_lost"), wait=False)
                self.assertTrue(support.wait_for(lambda: s.live._live.offline))
                sent = [dict(phase="text", text="讲个笑话")] if asked else [dict(phase="presence")]
                for data in (*sent, stop):
                    self.assertEqual(s.live.input(dict(data, session_id=s.session, mode="auto"))[0], 200)
                gate.set()
                self.assertTrue(support.wait_for(lambda: opened and (opened[0].closed.is_set() or s.live._live and not s.live._live.reopening)))
                support.settle(self, "live-wake", "live-route")
                self.assertEqual((s.live.state()["on"], opened[0].texts), (on, []))
                self.assertEqual([d["code"] for e, d in s.events if e == "live.notice"][-1:] == ["interrupted"], on)

    def test_only_the_last_text_typed_while_it_reconnects_runs_and_never_the_request_a_stop_cut(self):
        s = self.stream()
        s.router.always = ASK
        fresh, _ = self.reconnected_after(s, ["标题一是什么", "停下", "标题二是什么", "标题三是什么"])
        self.assertTrue(support.wait_for(lambda: fresh.texts))
        self.assertEqual(fresh.texts, ["标题三是什么"])

    def test_a_text_refused_after_the_reconnect_is_told(self):
        for draft, told in (({"draft_id": "gone"}, True), ({}, False)):
            with self.subTest(draft=draft):
                s = self.stream()
                gate = threading.Event()
                opened = self.connections(s, gate)
                self.acting(s).asked = False
                s.provider.emit(Ended("connection_lost"), wait=False)
                self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
                since = len(s.events)
                s.live.input(dict(phase="text", session_id=s.session, mode="auto", text="点击审核", request_id="r", **draft))
                gate.set()
                self.assertTrue(support.wait_for(lambda: opened and not s.live._live.reopening))
                with s.live._lock:
                    codes = [d["code"] for e, d in s.events[since:] if e == "live.notice"]
                self.assertEqual("stale_draft" in codes, told)

    def test_a_message_refused_after_the_reconnect_leaves_the_users_takeover_watched(self):
        s = self.stream()
        gate = threading.Event()
        self.connections(s, gate)
        self.acting(s).asked = True
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
        s.live.input(dict(phase="text", session_id=s.session, mode="auto", text="点击审核", request_id="r", draft_id="gone"))
        gate.set()
        self.assertTrue(support.wait_for(lambda: not s.live._live.reopening))
        notices = [d for e, d in s.events if e == "live.notice"]
        self.assertIn("stale_draft", [d["code"] for d in notices])
        # The shell watches the user's mouse and keyboard only while the last notice is an acting one with this token.
        self.assertEqual((notices[-1]["code"], notices[-1].get("token")), ("acting", s.live._live.turn.input_id))
        self.assertEqual(s.live.state()["phase"], "acting")

    def test_an_act_cut_before_it_was_asked_is_not_sent_again(self):
        s = self.stream()
        fresh, notices = self.reconnected_after(s, [], asked=False)
        self.assertFalse(support.wait_for(lambda: fresh.texts, timeout=.5))
        self.assertEqual((notices, s.live._live.turn), (["interrupted"], None))
