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
from live.provider import Ended, Mark, Say, Unmark  # noqa: E402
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


class Router:
    """Answers every route() with answer once go is set; states: the state lines it was given."""

    def __init__(self, answer):
        self.answer, self.states, self.go = answer, [], threading.Event()
        self.go.set()

    def route(self, text, state, timeout):
        self.states.append(state)
        self.go.wait(5)
        return self.answer

    def usage(self):
        return {}

    def close(self):
        pass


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
                                 enabled=lambda: True, paused=lambda: self.paused, provider=lambda: "scripted",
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

    def test_only_questions_about_visible_content_take_a_view_and_drawing_keeps_its_commands(self):
        for question in ("请帮我看看 27 加 35 是多少", "请翻译这句话「请点击屏幕上的按钮」", "这个词怎么翻译：hello",
                         "请不要读屏幕，告诉我怎么打开窗口", "当前时间如何用英文表达", "什么是桌面协作",
                         "不要获取我的屏幕，解释一下窗口的含义", "不要读取当前页面，帮我解释图表怎么设计",
                         "不读取任何屏幕内容，现在屏幕共享快捷键是什么", "帮我写一段带按钮的 HTML 代码",
                         "窗口是什么意思", "Write a short email about clicking a button.",
                         "Do not take a screenshot. How do I resize a window?", "Don't look at anything on my screen.",
                         "スクリーンショットを撮らずに、このボタンについて教えて", "テキストだけでウィンドウの意味を教えて",
                         "What is a window?", "Write a poem about my cat", "Translate this word: test",
                         "Don't read my screen. What is a chart?", "この言葉を翻訳してください「画面」"):
            self.assertEqual(self.ask(question, "auto")[0], 200, question)
            self.assertNotIn("capture_id", self.live.state(), question)
            self.assertEqual(self.session.mode, "plain", question)
        for index, (question, mode) in enumerate((
                ("用一句话告诉我当前画面是什么", "describe"), ("圈出这个页面的总计，再概括", "ask"),
                ("Describe the visible chart", "describe"), ("この画面を要約して", "describe"),
                ("识别屏幕上的文字", "ask"), ("请识别图片上的文字", "ask"),
                ("不要点击屏幕上的按钮，只描述当前画面", "describe"),
                ("Do not click anything on screen, describe the button", "describe"),
                ("What is this?", "ask"), ("怎么加粗？", "guide"), ("这个页面怎么导出", "guide")), 1):
            self.assertEqual(self.ask(question, "auto")[0], 200)
            self.assertIn("capture_id", self.live.state(), question)
            self.frame(index)
            self.assertTrue(support.wait_for(lambda: self.session.texts[-1] == question), question)
            self.assertEqual(self.session.mode, mode, question)

    def test_shared_state_changes_only_on_transitions_and_never_carries_the_review(self):
        def feed():
            return [value for name, value in self.events if name == "live"]
        self.assertEqual([d["phase"] for d in feed()], ["starting", "waiting"])
        self.assertFalse(feed()[-1]["receiving"])
        self.frame(1)
        self.frame(2)
        self.assertEqual([d["phase"] for d in feed()], ["starting", "waiting", "sharing"])
        self.assertTrue(feed()[-1]["receiving"])
        req = dict(session_id=self.live.state()["session_id"], mode="auto")
        self.live.review_offer("verify the chart on this page")()
        state = self.live.state()
        self.assertEqual((state["pending"], state["phase"]), (1, "review"))
        panel = self.live.input(dict(req, phase="panel"), None)[1]
        self.assertNotIn(panel["token"], str(feed()))
        self.assertNotIn("usage", feed()[-1])
        self.live.input(dict(req, phase="decline", token=panel["token"]), None)
        self.assertEqual(feed()[-1]["pending"], 0)
        self.live.input(dict(req, phase="begin"), None)
        self.assertEqual(feed()[-1]["phase"], "listening")
        self.live.input(dict(req, phase="discard"), None)
        self.assertEqual(feed()[-1]["phase"], "sharing")
        self.live.invalidate()
        self.assertEqual((feed()[-1]["phase"], feed()[-1]["receiving"]), ("waiting", False))
        self.live.invalidate(error="permission_denied")
        self.assertEqual((feed()[-1]["phase"], feed()[-1]["ended"]), ("failed", "permission_denied"))
        self.assertNotIn("session_id", feed()[-1])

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

    def test_stroke_begins_on_its_spoken_clause_and_a_new_turn_retires_pending_ink(self):
        from live.commands import Command
        self.frame(1)
        self.ask("画一下两个区域", "guide")
        def command(op, *args):
            self.session.emit(Command(op, args, 1, 1))
        command("pen", "route", 40, 20, 100)
        command("stroke", 100, 100)
        command("lift")
        command("say", "注意这里的这一行。")
        command("arc", "next", 50, 100, 30, 40, 0, 110)
        command("say", "再看右侧这一处。")
        self.session.emit(Say("", True, 1, 1))
        self.assertTrue(support.wait_for(lambda: len([v for v in self.relay.calls if v[0] == "clause"]) == 2))
        self.live.reached("unrelated")
        self.assertFalse(any(d["annotations"] for e,d in self.events if e == "annotations"))
        self.live.reached("s2")
        mark, = self.shown()
        self.assertEqual(mark["kind"], "ink")
        self.assertEqual(mark["draw_ms"], 1000)
        self.assertEqual(mark["points"], [dict(x=0, y=0), dict(x=1, y=1)])
        self.ask("先停笔")
        self.live.reached("s3")
        self.assertEqual(self.shown(), [])

    def test_only_the_first_matching_renderer_receipt_attributes_playback_to_its_request(self):
        from live.commands import Command
        events = []
        self.live.trace = lambda kind, tid, status, attrs: events.append((tid, status, attrs))
        self.frame(1)
        self.ask("说一下这里的内容")
        self.session.emit(Command("say", ("看这里的文字。",), 1, 1))
        self.session.emit(Say("", True, 1, 1))
        self.assertTrue(support.wait_for(lambda: any(e[2]["stage"] == "end" for e in events)))
        end, = [e for e in events if e[2]["stage"] == "end"]
        self.assertNotIn("submit_to_playback", end[2]["timings_ms"])
        self.live.reached("unrelated")
        self.live.reached("s2", started=False)
        self.live.reached("s2")
        receipt, = [e for e in events if e[2]["stage"] == "playback"]
        self.assertEqual(receipt[:2], (end[0], "failed"))
        self.assertGreaterEqual(receipt[2]["elapsed_ms"], end[2]["elapsed_ms"])

    def test_page_layout_is_measured_before_capture_ends_but_the_note_waits_for_speech(self):
        from live.commands import Command
        self.live.stop()
        self.live._appearance = lambda: "page"
        sid = self.live.start()[1]["session_id"]
        self.session = self.opened[-1]
        self.ask("在这个页面上留一行文字标注", "auto")
        capture = self.live.state()["capture_id"]
        self.frame(1)
        self.assertTrue(support.wait_for(lambda: bool(self.session.texts)))
        places = []
        self.guide.on_change(places.append)
        self.session.emit(Command("unit", (340, 90), 1, 1))
        self.session.emit(Command("inline", ("memo", 110, 40, "复核", "sans", 17, 500, "#222222", "#FFFFFF"), 1, 1))
        self.session.emit(Command("say", ("请先复核数据。",), 1, 1))
        self.session.emit(Say("", True, 1, 1))
        self.assertTrue(support.wait_for(lambda: "capture_id" not in self.live.state()))
        self.assertEqual([d for e,d in self.events if e == "live.layout"],
                         [dict(session_id=sid, capture_id=capture, window_id=7, x=220, y=80)])
        self.assertEqual([m["kind"] for m in self.shown()], ["pointer"])
        self.live.reached("s2")
        self.assertEqual(self.shown()[-1]["text"], "复核")
        self.assertEqual([p["gesture"] for p in places if p], ["unit"])

    def test_note_and_multistroke_sketch_follow_speech_and_expire_with_the_view(self):
        from live.commands import Lines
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
        self.session.emit(Mark("memo", "note", dict(x=100, y=50, width=40, height=20), 1, text="复核"))
        req = dict(session_id=self.live.state()["session_id"], mode="auto", draft_id="take")
        self.assertEqual(self.live.input(dict(req, phase="draft_begin"), None)[0], 200)
        self.guide.gone(self.shown()[0]["id"], "user")
        self.assertEqual(self.session.dismissals, ["memo"])
        self.assertEqual(self.live.input(dict(req, phase="draft_discard"), None)[0], 200)
        self.assertEqual(self.live.state()["phase"], "sharing")
        self.assertEqual(self.ask("新问题")[0], 200)
        self.assertEqual(self.session.texts, ["新问题"])

    def test_source_sampled_frames_are_not_throttled_again_at_arrival(self):
        self.assertIsNone(self.frame(1))
        self.later(.94)
        self.assertIsNone(self.frame(2))
        self.assertIsNone(self.frame(3, change=.0005))
        self.assertEqual(self.frame(1), "out_of_order")
        self.assertEqual(self.session.frames, [1, 2, 3])

    def test_only_the_latest_frame_can_point_even_in_the_same_window(self):
        self.frame(1)
        self.frame(2)
        self.session.emit(Mark("old", "box", {"x": 4, "y": 5, "width": 10, "height": 10}, 1))
        self.assertFalse(any(name == "annotations" for name, _ in self.events))
        self.live.invalidate()
        self.session.emit(Say("late", True, 2))
        self.assertFalse(self.lines())

    def test_a_point_spot_reaches_the_director_until_it_is_dismissed(self):
        places = []
        self.guide.on_change(places.append)
        self.frame(1)
        self.session.emit(Mark("target", "box", {"x": 4, "y": 5, "width": 10, "height": 10}, 1))
        self.assertEqual(places[-1]["rect"], {"x": 8, "y": 10, "width": 20, "height": 20})
        self.assertEqual(places[-1]["target"]["bounds"], BOUNDS)
        self.guide.gone(self.shown()[0]["id"], "user")
        self.assertIsNone(places[-1])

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

    def test_drawing_survives_a_content_change_but_not_a_window_move(self):
        self.frame(1)
        self.session.emit(Mark("spot", "ring", {"x": 10, "y": 12, "width": 40, "height": 30}, 1))
        self.frame(2)
        self.assertEqual(len(self.shown()), 1)
        self.live.frame(3, "anBlZw==", 640, 400, 7, {**BOUNDS, "x": 11}, 3, .5)
        self.assertEqual(self.shown(), [])

    def test_a_proven_translation_can_keep_only_reading_notes_and_never_an_old_input(self):
        self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1., .5, pid=42)
        self.session.emit(Mark("text", "note", dict(x=44, y=10, width=50, height=20), 1, "说明"))
        self.session.emit(Mark("cursor", "pointer", dict(x=44, y=30, width=10, height=10), 1))
        previous = self.shown()[0]
        self.live.invalidate(seq=2, moving=True)
        self.assertFalse(self.live.state()["receiving"])
        self.live.frame(3, "anBlZw==", 640, 400, 7, {**BOUNDS, "x": 11}, 3., .5, pid=42, moved_from=1)
        self.assertEqual(self.shown(), [previous])
        self.live.invalidate(seq=4, moving=True)
        self.live.frame(5, "anBlZw==", 640, 400, 7, {**BOUNDS, "x": 14}, 5., .5, pid=99, moved_from=3)
        self.assertEqual(self.shown(), [])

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
        screen.emit(Mark("target", "box", dict(x=700, y=50, width=20, height=10), 1))
        self.assertEqual(places[-1]["rect"], dict(x=20, y=60, width=40, height=20))
        screen.emit(Mark("target", "box", dict(x=20, y=60, width=10, height=10), 1))
        self.assertEqual(self.shown()[0]["rect"], dict(x=-1240, y=120, width=20, height=20))
        self.assertIsNone(self.shown()[0].get("window_id"))
        screen.emit(Mark("gap", "box", dict(x=50, y=10, width=5, height=5), 1))
        self.assertEqual(len(self.shown()), 1)

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_unified_input_routes_each_request_independently(self, launch):
        self.live.stop()
        self.live.start("desktop", 30)
        self.session = self.opened[-1]
        self.live.frame(1, "anBlZw==", 640, 400, 0, BOUNDS, 1, 1, pid=0, screens=[BOUNDS])
        for text, mode in [("这个是什么", "ask"), ("教我怎么打开计算器", "plain"),
                           ("别打开计算器", "plain"), ("打开计算器会怎样？", "plain")]:
            self.assertEqual(self.ask(text, "auto")[0], 200)
            self.assertEqual(self.session.mode, mode)
        launch.assert_not_called()
        request = dict(session_id=self.live.state()["session_id"], phase="text", mode="auto",
                       text="帮我打开 https://github.com/", request_id="same")
        for _ in range(2):
            self.assertEqual(self.live.input(request, None)[0], 200)
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("https://github.com/", website=True)
        with self.assertRaisesRegex(provider.ProviderError, "no_live_window"):
            self.ask("把选中的文字加粗", "auto")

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
        self.assertTrue(self.live.measurements()["receipts"][-1]["verified"])
        self.live.stop()
        self.assertFalse(self.live.browser_step(page, None, False))

    @patch.dict(plugins.resolved, computer_use=True, screen_awareness=False)
    def test_navigation_explains_the_disabled_browser_input_without_using_desktop_or_model(self):
        self.ask("网页向下滚动一页", "auto")
        self.assertTrue(support.wait_for(lambda: any(d.get("code") == "browser_awareness_off" for _, d in self.events)))
        self.assertIn("屏幕感知", "".join(row["text_delta"] for row in self.lines()))
        self.assertEqual(self.session.texts, [])
        self.assertEqual(self.live.measurements()["receipts"], [])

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
        self.assertEqual([(r["sent"], r["verified"]) for r in self.live.measurements()["receipts"]], [(False, False)])
        self.assertNotIn("ticket", self.live.browser_step(page, None, False))

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_search_encodes_the_query_and_rejects_non_web_addresses(self, launch):
        self.ask("帮我搜索 C++ & Python", "auto")
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("https://www.google.com/search?q=C%2B%2B+%26+Python", website=True)
        for value in ["file:///tmp/example", "https://a@example.org", "javascript:alert(1)", "https://example.org:22"]:
            sent = len(self.session.texts)
            self.ask("打开 " + value, "auto")
            # The first one can come while the search still runs: then it waits for her.
            self.assertTrue(support.wait_for(lambda: len(self.session.texts) > sent))
            self.assertEqual(self.session.mode, "plain")
        self.assertEqual(launch.call_count, 1)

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

    def test_screen_updates_while_speaking_and_playing(self):
        self.frame(1)
        self.session.emit(Say("这个按钮是保存。", False, 1))
        self.assertIsNone(self.frame(2))
        self.relay.playing = True
        self.session.emit(Say("", True, 1))
        self.assertIsNone(self.frame(3))
        self.assertTrue(self.live.state()["wanted"])
        self.assertEqual(self.session.frames, [1, 2, 3])

    def test_a_reply_and_mark_made_on_the_window_left_are_dropped(self):
        self.frame(1, window_id=7)
        self.later()
        self.frame(2, window_id=8)
        self.session.emit(Mark("old", "box", {"x": 0, "y": 0, "width": 10, "height": 10}, 1))
        self.session.emit(Say("刚才那个窗口里……", True, 1))
        self.assertEqual([e for e, _ in self.events if e in ("annotations", "line")], [])
        self.assertEqual(self.relay.calls, [])
        self.session.emit(Mark("new", "box", {"x": 0, "y": 0, "width": 10, "height": 10}, 2))
        self.assertEqual([(a["kind"], a["window_id"]) for a in self.shown()], [("box", 8)])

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

    def test_a_reply_is_cut_by_the_policy_of_the_voice_that_speaks_it(self):
        self.relay.engine = SimpleNamespace(provider="breeze_cpp")
        self.frame(1)
        self.session.emit(Say("我看到右上角有一个保存按钮，你改完以后点它就好。", False, 1))
        self.session.emit(Say("别忘了先检查一遍，确认没有遗漏[笑]。", True, 1))
        # Breeze fast-cuts clause 0 at the first natural pause once long enough, then keeps later clauses to sentence ends.
        self.assertEqual([c[2] for c in self.relay.calls if c[0] == "clause"],
                         ["我看到右上角有一个保存按钮，", "你改完以后点它就好。", "别忘了先检查一遍，确认没有遗漏。"])
        self.assertEqual("".join(line["text_delta"] for line in self.lines()),
                         "我看到右上角有一个保存按钮，你改完以后点它就好。别忘了先检查一遍，确认没有遗漏。")

    def test_a_mark_in_frame_pixels_lands_on_its_window_in_points(self):
        self.frame(1)
        self.session.emit(Mark("save", "box", {"x": 100, "y": 50, "width": 40, "height": 20}, 1))
        self.session.emit(Mark("tip", "arrow", {"x": 600, "y": 380, "width": 80, "height": 60}, 1,
                               start={"x": 300, "y": 200}))
        self.session.emit(Mark("name", "label", {"x": 10, "y": 10, "width": 30, "height": 10}, 1, text="名称"))
        box, arrow, label = self.shown()
        self.assertEqual((box["kind"], box["window_id"], box["rect"]),
                         ("box", 7, {"x": 200, "y": 100, "width": 80, "height": 40}))
        # clipped to the window's 1280 by 800 points
        self.assertEqual((arrow["rect"], arrow["from"]),
                         ({"x": 1200, "y": 760, "width": 80, "height": 40}, {"x": 600, "y": 400}))
        self.assertEqual((label["kind"], label["text"]), ("label", "名称"))
        self.session.emit(Unmark("save"))
        self.assertEqual([a["kind"] for a in self.shown()], ["arrow", "label"])

    def test_stop_cuts_her_utterance_and_takes_her_marks_down(self):
        self.frame(1)
        self.session.emit(Mark("save", "ring", {"x": 100, "y": 50, "width": 40, "height": 20}, 1))
        self.session.emit(Say("先点这里，然后", False, 1))
        self.assertTrue(self.live.stop())
        self.assertIn(("cancel", "u1", True), self.relay.calls)
        self.assertEqual(self.shown(), [])
        self.assertTrue(self.lines()[-1]["final"] and self.lines()[-1]["cancelled"])
        self.assertTrue(self.session.closed.is_set())
        self.assertEqual(self.events[-1], ("live", {"on": False, "wanted": False, "reason": "no_session",
                                                    "ended": "stopped", "frame_side": 1280, "receiving": False,
                                                    "phase": "stopped", "pending": 0}))
        self.assertEqual(self.live.frame(2, "anBlZw==", 640, 400, 7, BOUNDS, 0.0, 0.5), (409, {"error": "no_session"}))

    def test_a_stop_phrase_stops_what_she_is_doing_and_the_session_goes_on(self):
        for phrase in ("等等", "停", "Wait, hold on"):
            with self.subTest(phrase=phrase):
                self.frame(1)
                self.ask("这个按钮是做什么的")
                self.session.emit(Say("先点这里，然后", False, 1, self.live._live.revision))
                self.relay.calls.clear()
                texts = list(self.session.texts)
                self.assertEqual(self.ask(phrase)[0], 200)
                self.assertTrue(self.live.state()["on"])
                self.assertIn(("cancel", "u1", True), self.relay.calls)
                self.assertEqual(self.session.texts, texts)
                self.assertEqual(self.events[-2], ("live.notice", {"session_id": self.live.state()["session_id"],
                                                                   "code": "interrupted"}))

    def test_with_nothing_running_only_a_plain_stop_ends_the_session(self):
        self.frame(1)
        self.assertEqual(self.ask("算了")[0], 200)
        self.assertTrue(self.live.state()["on"])
        self.assertEqual(self.session.texts, [])
        self.relay.playing = True
        self.assertEqual(self.ask("别说了")[0], 200)
        self.assertTrue(self.live.state()["on"])
        self.relay.playing = False
        self.ask("停")
        self.assertFalse(self.live.state()["on"])

    def test_her_marks_outlast_a_turns_clear_and_go_when_the_session_stops(self):
        self.frame(1)
        self.session.emit(Mark("save", "box", {"x": 100, "y": 50, "width": 40, "height": 20}, 1))
        for reason in ("turn_end", "turn_failed", "user_spoke"):
            self.guide.clear(reason)
        self.assertEqual([a["kind"] for a in self.shown()], ["box"])
        self.live.stop()
        self.assertEqual(self.shown(), [])

    def test_the_model_hears_of_a_mark_the_user_closed(self):
        self.frame(1)
        self.session.emit(Mark("save", "box", {"x": 100, "y": 50, "width": 40, "height": 20}, 1))
        self.session.emit(Mark("name", "ring", {"x": 10, "y": 10, "width": 30, "height": 10}, 1))
        save, name = (a["id"] for a in self.shown())
        self.assertTrue(self.guide.gone(name, "window_gone"))
        self.assertTrue(self.guide.gone(save, "user"))
        self.assertEqual(self.session.dismissals, ["save"])

    def test_an_arrow_without_its_start_is_dropped_and_logged_once(self):
        self.frame(1)
        with self.assertLogs("live.reactor", "INFO") as logged:
            for key in ("a", "b"):
                self.session.emit(Mark(key, "arrow", {"x": 100, "y": 50, "width": 40, "height": 20}, 1))
        self.assertEqual(len(logged.records), 1)
        self.assertEqual([e for e, _ in self.events if e == "annotations"], [])

    def test_the_session_ends_with_the_reason_its_model_gives(self):
        self.frame(1)
        self.session.emit(Say("好的，", False, 1))
        self.session.emit(Ended("rate_limit"), wait=False)
        self.assertTrue(support.wait_for(lambda: not self.live.state()["on"]))
        self.assertEqual(self.live.state()["ended"], "rate_limit")
        self.assertTrue(self.session.closed.is_set())
        self.assertIn(("cancel", "u1", True), self.relay.calls)

    def presence(self):
        return self.live.input({"session_id": self.live.state()["session_id"], "phase": "presence", "mode": "ask"}, None)

    def test_panel_presence_keeps_the_session_awake_without_starting_a_turn(self):
        turns = []
        self.live._user_turn = turns.append
        for _ in range(5):
            self.later(IDLE_SECONDS / 2)
            self.assertEqual(self.presence(), (200, {"ok": True}))
            self.live.expire()
        state = self.live.state()
        self.assertEqual((state["on"], state["phase"]), (True, "waiting"))
        self.assertNotIn("dormant", state)
        self.assertIsNone(self.live._live.turn)
        self.assertEqual((turns, self.session.texts), ([], []))

    def test_the_idle_minute_starts_when_a_long_turn_ends(self):
        self.frame(1)
        live, waited = self.live._live, 0
        live.turn = object()
        while waited < IDLE_SECONDS - 10:
            step = self.live.expire()
            self.later(step)
            waited += step
        live.turn = None
        self.live.expire()
        self.later(IDLE_SECONDS - 10)
        self.live.expire()
        self.assertNotIn("dormant", self.live.state())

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

    def test_frames_that_keep_arriving_do_not_keep_an_idle_session_awake(self):
        for seq in range(1, 7):
            self.frame(seq)
            self.later(IDLE_SECONDS / 6)
        self.live.expire()
        self.assertEqual(self.live.state()["phase"], "dormant")

    def test_an_action_racing_the_idle_decision_keeps_the_session_awake(self):
        self.later(IDLE_SECONDS)
        racers = []

        def clock():
            if not racers:
                racers.append(threading.Thread(target=self.presence))
                racers[0].start()
                racers[0].join(.2)
            return self.now

        with patch.object(self.live, "_clock", clock):
            self.live.expire()
            racers[0].join(5)
        state = self.live.state()
        self.assertEqual((state["on"], state["phase"]), (True, "waiting"))
        self.assertNotIn("dormant", state)

    def test_idle_time_does_not_count_during_a_turn(self):
        self.assertEqual(self.ask("问题")[0], 200)
        self.later(IDLE_SECONDS * 3)
        self.live.expire()
        self.assertNotIn("dormant", self.live.state())
        self.session.emit(Say("", True, 0, self.live._live.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.later(IDLE_SECONDS - 1)
        self.live.expire()
        self.assertNotIn("dormant", self.live.state())
        self.later(1)
        self.live.expire()
        self.assertTrue(self.live.state()["dormant"])

    def test_a_connection_lost_while_dormant_reopens_on_the_next_request(self):
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.session.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(self.session.closed.wait(5))
        self.assertEqual((self.live.state()["on"], self.live.state()["phase"]), (True, "dormant"))
        entered, release = threading.Event(), threading.Event()

        def connect(config):
            entered.set()
            release.wait(5)
            return self.open(config)

        with patch.dict(provider.PROVIDERS, {"scripted": connect}):
            self.assertEqual(self.ask("问题")[0], 200)
            self.assertTrue(entered.wait(5))
            self.assertEqual(self.live.state()["phase"], "waking")
            release.set()
            self.assertTrue(support.wait_for(lambda: len(self.opened) == 2 and self.opened[1].texts == ["问题"]))
        self.assertEqual(self.opened[1].config, self.opened[0].config)
        self.assertEqual(self.session.texts, [])
        self.assertEqual(self.live.state()["phase"], "responding")
        self.opened[1].emit(Say("", True, 0, self.live._live.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.opened[1].emit(Ended("connection_lost"), wait=False)
        self.assertTrue(self.opened[1].closed.wait(5))

        def refuse(config):
            raise provider.ProviderError("connection_failed")

        with patch.dict(provider.PROVIDERS, {"scripted": refuse}):
            self.assertEqual(self.presence()[0], 200)
            self.assertTrue(support.wait_for(lambda: not self.live.state()["on"]))
        self.assertEqual(self.live.state()["ended"], "connection_failed")

    def routed(self, answer):
        """The session restarted with a router that gives answer."""
        router = Router(answer)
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

    def spoken(self):
        return "".join(line["text_delta"] for line in self.lines())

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

    def test_a_question_cut_by_a_lost_connection_is_asked_again_on_a_new_one(self):
        self.assertEqual(self.ask("问题")[0], 200)
        self.assertTrue(support.wait_for(lambda: self.session.texts == ["问题"]))
        self.session.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: len(self.opened) == 2 and self.opened[1].texts == ["问题"]))
        self.assertTrue(self.live.state()["on"])
        fresh = self.opened[1]
        fresh.emit(Say("", True, 0, fresh.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.assertEqual(self.session.texts, ["问题"])

    def test_the_idle_minute_counts_from_a_turn_that_ended_between_checks(self):
        self.assertEqual(self.ask("问题")[0], 200)
        self.later(50)
        self.session.emit(Say("", True, 0, self.live._live.revision))
        self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        self.later(20)
        self.live.expire()
        self.assertNotIn("dormant", self.live.state())

    @patch.dict(plugins.resolved, computer_use=True)
    def test_a_dictated_request_whose_target_moved_meanwhile_is_not_acted_on(self):
        router = self.routed({"route": "act", "view": True})
        self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1.0, .5, pid=42)
        self.assertEqual(self.draft("draft_begin", unbound=True, target={"pid": 42, "window_id": 7})[0], 200)
        self.assertEqual(self.draft("draft_ready")[0], 200)
        self.assertEqual(self.draft("text", text="Next", target={"pid": 42, "window_id": 9})[0], 200)
        self.assertTrue(support.wait_for(lambda: "stale_draft" in self.notices()), self.notices())
        self.assertEqual(len(router.states), 1)
        self.assertNotIn("acting", self.notices())

    def test_a_stop_dictated_over_her_work_stops_it_and_the_session_goes_on(self):
        self.frame(1)
        self.live._live.turn = acting("save the file")
        self.assertEqual(self.draft("draft_begin")[0], 200)
        self.assertEqual(self.draft("draft_ready")[0], 200)
        self.assertEqual(self.draft("text", text="停")[0], 200)
        self.assertTrue(self.live.state()["on"])
        self.assertEqual(self.notices()[-1], "interrupted")

    def test_a_dictated_correction_tells_the_router_what_it_cut(self):
        router = self.routed({"route": "ask", "view": True})
        self.frame(1)
        self.live._live.turn = acting("open the report")
        self.assertEqual(self.draft("draft_begin")[0], 200)
        self.assertEqual(self.draft("draft_ready")[0], 200)
        self.assertEqual(self.draft("text", text="the other one")[0], 200)
        self.assertTrue(support.wait_for(lambda: router.states))
        self.assertTrue(router.states[0].startswith("operating: "), router.states)

    def test_the_router_never_sees_a_quoted_value_of_the_request_it_cut(self):
        router = self.routed({"route": "ask", "view": True})
        self.frame(1)
        self.live._live.turn = acting('fill Name with "Bob Example"')
        self.assertEqual(self.ask("What does that mean?", "auto")[0], 200)
        self.assertTrue(support.wait_for(lambda: router.states))
        self.assertTrue(router.states[0].startswith("operating: "), router.states)
        self.assertNotIn("Bob Example", router.states[0])

    @patch.dict(plugins.resolved, computer_use=True, personal_agent=True)
    def test_a_handoff_routed_after_a_frame_came_releases_the_view_and_survives_a_window_change(self):
        router = self.routed({"route": "handoff", "view": False})
        router.go.clear()
        controller = SimpleNamespace(jobs=unittest.mock.Mock(), submit_job=unittest.mock.Mock(return_value={"job_id": "task"}))
        controller.jobs.store.get.return_value = {"state": "queued"}
        self.live._controller = lambda: controller
        self.assertEqual(self.ask("这个你慢慢弄，弄好了告诉我", "auto")[0], 200)
        self.assertIn("capture_id", self.live.state())
        self.frame(1)
        router.go.set()
        sid = self.live.state()["session_id"]

        def panel():
            return self.live.input(dict(session_id=sid, phase="panel", mode="act"), None)[1]
        self.assertTrue(support.wait_for(lambda: panel()["code"] == "review"), self.notices())
        self.assertNotIn("capture_id", self.live.state())
        self.frame(2, window_id=8)
        review = panel()
        self.assertEqual(review["code"], "review")
        self.assertEqual(self.live.input(dict(session_id=sid, phase="confirm", mode="act", token=review["token"]), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: controller.submit_job.called))

    def test_a_waiting_job_once_reported_lets_the_session_go_dormant(self):
        self.live._live.jobs["task"] = None
        self.live.job_updated("task", "waiting_user")
        self.assertIn(provider_message("job_waiting"), self.spoken())
        self.later(IDLE_SECONDS)
        self.live.expire()
        self.assertTrue(self.live.state().get("dormant"))

    def test_a_job_result_held_back_during_a_draft_is_said_once_it_is_discarded(self):
        self.live._live.jobs["task"] = None
        self.assertEqual(self.draft("draft_begin")[0], 200)
        self.live.job_updated("task", "succeeded")
        self.assertNotIn(provider_message("job_done"), self.spoken())
        self.assertEqual(self.draft("draft_discard")[0], 200)
        self.assertEqual(self.spoken().count(provider_message("job_done")), 1)

    @patch.dict(plugins.resolved, computer_use=True)
    def test_a_landing_cleared_meanwhile_does_not_break_the_browser_step(self):
        self.live.allow_browser = lambda: True
        reads = iter([SimpleNamespace(observe=lambda *args: {"follow": True})])

        class Landing:
            landing = property(lambda self: next(reads, None))
            receipts = ()

            def cancel(self, reason):
                pass

            def current(self):
                return True
        self.live._live.turn = Landing()
        self.assertEqual(self.live.browser_step(("client", 5, "doc", 1, "example.org"), None, None),
                         {"active": True, "follow": True})

    def test_closing_an_earlier_note_does_not_cancel_the_newer_request(self):
        self.frame(1)
        self.ask("请留一张便签")
        self.session.emit(Mark("memo", "note", dict(x=100, y=50, width=40, height=20), 1, text="复核",
                               revision=self.live._live.revision))
        note, = self.shown()
        self.ask("这里是哪一周？")
        turn = self.live._live.turn
        self.assertIsNotNone(turn)
        self.guide.gone(note["id"], "user")
        self.assertIs(self.live._live.turn, turn)
        self.assertEqual(self.session.dismissals, ["memo"])

    def test_an_isolated_lookup_window_on_the_desktop_can_lose_its_capture(self):
        self.live.stop()
        sid = self.live.start("desktop")[1]["session_id"]
        live = self.live._live
        with self.live._lock:
            self.live._acquire_view(live, source="calculator")
        self.live.invalidate(sid, 1, "capture_failed", capture_id=live.capture_id)
        self.assertTrue(self.live.state()["on"])

    def test_a_mark_for_the_next_clause_waits_for_that_clause(self):
        from live.commands import Command
        self.frame(1)
        self.ask("说明两列", "guide")
        revision = self.live._live.revision

        def command(op, *args):
            self.session.emit(Command(op, args, 1, revision))
        command("ring", "left", 10, 10, 40, 20)
        command("say", "First the left column.")
        command("ring", "right", 300, 10, 40, 20)
        command("say", " Then the right column.")
        self.session.emit(Say("", True, 1, revision))
        self.assertTrue(support.wait_for(lambda: len([c for c in self.relay.calls if c[0] == "clause"]) == 2))
        self.live.reached("s2")
        self.assertEqual(len(self.shown()), 1)
        self.live.reached("s3")
        self.assertEqual(len(self.shown()), 2)

    def test_a_voiced_mark_outside_the_view_is_not_drawn(self):
        from live.commands import Command
        self.frame(1)
        live = self.live._live
        with self.live._lock:
            drawn = live.reactor.draw(Command("ring", ("far", 2000, 2000, 10, 10), 1, live.revision), live.frames[1],
                                      with_speech=True)
        self.assertFalse(drawn)

    def test_a_pointer_at_the_edge_of_a_second_display_is_drawn(self):
        from live.commands import Command
        self.live.stop()
        self.live.start("desktop", 60)
        self.live.frame(1, "anBlZw==", 1600, 540, 7, dict(x=-1280, y=0, width=3200, height=1080), 1, 1, pid=20,
                        screens=[dict(x=-1280, y=100, width=1280, height=800), dict(x=0, y=0, width=1920, height=1080)],
                        views=[dict(x=0, y=50, width=640, height=400), dict(x=640, y=0, width=960, height=540)],
                        focus=dict(x=100, y=40, width=700, height=500))
        live = self.live._live
        with self.live._lock:
            self.assertTrue(live.reactor.draw(Command("look", (1597, 270), 1, live.revision), live.frames[1]))
        self.assertEqual([m["kind"] for m in self.shown()], ["pointer"])

    def test_frame_refuses_secure_input_and_blacklisted_windows_server_side(self):
        import tempfile
        from observation.blacklist import Blacklist
        with tempfile.TemporaryDirectory() as tmp:
            bl = Blacklist(Path(tmp) / "blacklist.json")
            self.live.blacklist = bl
            # Blacklisted window metadata is refused without reaching the VLM session.
            status, body = self.live.frame(1, "anBlZw==", 640, 400, 7, BOUNDS, 1765800001.0, 0.5,
                                           window={"app": "1Password", "bundle_id": "com.1password.1password"})
            self.assertEqual((status, body), (200, {"taken": False, "reason": "blacklisted"}))
            self.assertEqual(self.session.frames, [])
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

    def test_a_new_request_tells_the_model_what_the_user_heard_of_the_voiced_reply_it_cut(self):
        self.frame(1)
        self.ask("这是什么")
        self.session.emit(Say("一二三四五六七八九十", True, 1, self.live._live.revision))
        self.relay.cut, self.relay.heard = "s3", "一二三四五"  # the text is complete, the voice was halfway
        self.ask("那旁边那个呢")
        self.assertEqual(self.session.heard[-1], "一二三四五")
        self.relay.cut = False  # her reply had played to its end
        self.session.emit(Say("十一", True, 1, self.live._live.revision))
        self.ask("好的")
        self.assertIsNone(self.session.heard[-1])

    def test_without_a_voice_a_new_request_tells_the_model_what_the_bubble_showed_of_the_reply_it_cut(self):
        self.relay = None
        self.frame(1)
        self.ask("这是什么")
        self.session.emit(Say("一二三四五", False, 1, self.live._live.revision))
        self.ask("那旁边那个呢")
        self.assertEqual(self.session.heard[-1], "一二三四五")
        self.session.emit(Say("全部显示了。", True, 1, self.live._live.revision))
        self.ask("好的")
        self.assertIsNone(self.session.heard[-1])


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

    def finish(self, s, turn):
        s.provider.emit(Say("", True, 1, turn.revision))
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is not turn))

    def hints(self, s):
        return [d.get("hint") for e, d in s.events if e == "live.notice" and d["code"] == "acting"]

    @staticmethod
    def started(s, goal):
        return support.wait_for(lambda: s.live._live.turn is not None and s.live._live.turn.goal == goal)

    def test_a_question_typed_while_she_acts_waits_until_she_is_done(self):
        router = Router({"route": "ask", "view": True, "when": "after"})
        s = self.stream(router)
        turn = self.acting(s)
        revision = s.live._live.revision
        self.assertEqual(self.type(s, "这个按钮是干什么的")[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.queued))
        self.assertIs(s.live._live.turn, turn)
        self.assertFalse(turn.cancelled.is_set())
        self.assertEqual(s.live._live.revision, revision)
        self.assertEqual(router.states, ["operating: 点击保存草稿"])
        self.assertIn("做完手上这件就来", self.hints(s)[-1])
        self.assertNotIn("这个按钮是干什么的", s.provider.texts)
        self.finish(s, turn)
        self.assertTrue(self.started(s, "这个按钮是干什么的"))
        self.assertEqual(s.live._live.turn.mode, "ask")
        self.assertTrue(support.wait_for(lambda: "这个按钮是干什么的" in s.provider.texts))
        self.assertEqual(len(router.states), 1)
        self.assertFalse(s.live._live.queued)

    def test_a_correction_typed_while_she_acts_cuts_her_work_with_one_routing(self):
        router = Router({"route": "act", "view": True, "when": "now"})
        s = self.stream(router)
        turn = self.acting(s)
        self.type(s, "换成左边那个")
        self.assertTrue(self.started(s, "换成左边那个"))
        self.assertTrue(turn.cancelled.is_set())
        self.assertEqual((s.live._live.turn.mode, s.live._live.turn.granted), ("act", True))
        self.assertEqual(router.states, ["operating: 点击保存草稿"])
        self.assertFalse(s.live._live.queued)

    def test_without_a_router_a_question_waits_and_an_action_cuts_in(self):
        s = self.stream()
        turn = self.acting(s)
        self.assertEqual(self.type(s, "这个按钮是干什么的")[0], 200)
        self.assertEqual(len(s.live._live.queued), 1)
        self.assertIs(s.live._live.turn, turn)
        self.assertFalse(turn.cancelled.is_set())
        self.type(s, "点击审核")
        self.assertTrue(turn.cancelled.is_set())
        self.assertTrue(self.started(s, "点击审核"))
        self.finish(s, s.live._live.turn)
        self.assertTrue(self.started(s, "这个按钮是干什么的"))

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
                threading.Event().wait(.1)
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

    def test_a_refusal_the_router_would_defer_stops_her_work(self):
        for answer in ({"route": "ask", "view": True, "when": "after"}, None):
            with self.subTest(answer=answer):
                s = self.stream(Router(answer))
                turn = self.acting(s)
                self.type(s, "No no no, don't delete anything")
                self.assertTrue(support.wait_for(turn.cancelled.is_set))
                self.assertFalse(s.live._live.queued)
                self.assertIsNone(s.live._live.turn)
                self.assertNotIn("No no no, don't delete anything", s.provider.texts)

    def test_a_question_waits_even_when_the_router_says_now(self):
        s = self.stream(Router({"route": "ask", "view": True, "when": "now"}))
        turn = self.acting(s)
        self.type(s, "这个按钮是干什么的")
        self.assertTrue(support.wait_for(lambda: s.live._live.queued))
        self.assertFalse(turn.cancelled.is_set())

    def test_a_routed_stop_while_requests_wait_stops_her_and_drops_them(self):
        router = Router({"route": "ask", "view": True, "when": "after"})
        s = self.stream(router)
        turn = self.acting(s)
        self.type(s, "这个按钮是干什么的")
        self.assertTrue(support.wait_for(lambda: s.live._live.queued))
        router.answer = {"route": "stop", "view": False, "when": "now"}
        self.type(s, "今はいい")
        self.assertTrue(support.wait_for(turn.cancelled.is_set))
        self.assertFalse(s.live._live.queued)
        self.assertIsNone(s.live._live.turn)

    def test_taking_over_while_requests_wait_hands_her_work_back_and_drops_them(self):
        s = self.stream()
        turn = self.acting(s)
        self.type(s, "这个按钮是干什么的")
        self.assertEqual(self.type(s, "剩下的我来")[0], 200)
        self.assertTrue(turn.cancelled.is_set())
        self.assertFalse(s.live._live.queued)
        self.assertIsNone(s.live._live.turn)

    def test_the_ninth_waiting_request_is_refused(self):
        s = self.stream()
        self.acting(s)
        for n in range(8):
            self.assertEqual(self.type(s, f"第 {n} 个按钮是干什么的")[0], 200)
        self.assertEqual(self.type(s, "这个按钮是干什么的"), (409, {"error": "queue_full"}))
        self.assertEqual(len(s.live._live.queued), 8)

    def test_waiting_requests_go_with_the_session_and_with_dormancy(self):
        s = self.stream()
        self.acting(s)
        self.type(s, "这个按钮是干什么的")
        live = s.live._live
        s.live.stop()
        self.assertFalse(live.queued)
        s = self.stream()
        turn = self.acting(s)
        self.type(s, "这个按钮是干什么的")
        # The user's own input that hands her work to them takes what waited with it.
        with patch("live.turn.HANDOVER", -1):
            for _ in range(2):
                s.live.input(dict(phase="interrupt", session_id=s.session, mode="act", token=turn.input_id,
                                  input="click"), None)
        self.assertTrue(turn.cancelled.is_set())
        self.assertFalse(s.live._live.queued)
        self.assertIsNone(s.live._live.turn)
        s.live._live.queued.append(("这个按钮是干什么的", None, None, None))
        with patch.object(s.live, "_clock", lambda: 10 ** 6):
            s.live.expire()
        self.assertTrue(s.live.state()["dormant"])
        self.assertFalse(s.live._live.queued)

    def test_a_request_routed_after_her_work_ended_starts_at_once(self):
        router = Router({"route": "ask", "view": True, "when": "after"})
        router.go.clear()
        s = self.stream(router)
        turn = self.acting(s)
        self.type(s, "这个按钮是干什么的")
        self.assertTrue(support.wait_for(lambda: router.states))
        self.finish(s, turn)
        router.go.set()
        self.assertTrue(self.started(s, "这个按钮是干什么的"))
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

    def acting(self, s):
        self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=self.GOAL), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: s.provider.texts == [self.GOAL]))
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

    def test_a_connection_lost_before_any_step_asks_the_same_request_on_a_new_one(self):
        s = self.stream()
        opened = self.connections(s)
        turn, first = self.acting(s), s.provider
        first.emit(Ended("connection_lost"), wait=False)
        fresh = self.resumed(s, opened)
        self.assertTrue(turn.cancelled.is_set())
        self.click(fresh, s)
        self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
        self.finish(s, fresh)
        self.assertEqual((s.dispatches, first.texts, len(opened)), (["1"], [self.GOAL], 1))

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

    def test_a_step_whose_answer_had_not_come_goes_as_unverified_and_not_out_again(self):
        s = self.stream()
        opened = self.connections(s)
        entered, answer = threading.Event(), threading.Event()
        call = s.client.call

        def slow(method, args, **kwargs):
            if method == "desktop_act" and not entered.is_set():
                entered.set()
                answer.wait(5)
            return call(method, args, **kwargs)

        s.client.call = slow
        self.acting(s)
        self.click(s.provider, s)
        self.assertTrue(entered.wait(5))
        s.provider.emit(Ended("connection_lost"), wait=False)
        fresh = self.resumed(s, opened)
        self.assertEqual(self.receipts(fresh), [("click", None, False)])
        answer.set()
        self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
        self.click(fresh, s)
        self.finish(s, fresh)
        self.assertEqual(s.dispatches, ["1"])

    def test_a_verified_step_goes_to_the_new_connection_as_done(self):
        s = self.stream()
        opened = self.connections(s)
        s.after = lambda args: {"verified": True}
        self.acting(s)
        self.click(s.provider, s)
        self.assertTrue(support.wait_for(lambda: self.receipts(s.provider) == [("click", True, True)]))
        s.provider.emit(Ended("connection_lost"), wait=False)
        fresh = self.resumed(s, opened)
        self.assertEqual(self.receipts(fresh), [("click", True, True)])
        self.finish(s, fresh)
        self.assertEqual(s.dispatches, ["1"])

    def test_a_new_connection_lost_before_any_event_ends_the_session(self):
        s = self.stream()
        opened = self.connections(s)
        self.acting(s)
        s.provider.emit(Ended("connection_lost"), wait=False)
        fresh = self.resumed(s, opened)
        fresh.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: not s.live.state()["on"]))
        self.assertEqual((s.live.state()["ended"], len(opened)), ("connection_lost", 1))
        self.assertTrue(fresh.closed.is_set())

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

    def test_while_it_reconnects_the_phase_says_so_and_what_she_is_told_waits(self):
        s = self.stream()
        gate = threading.Event()
        opened = self.connections(s, gate)
        self.acting(s)
        s.provider.emit(Ended("connection_lost"), wait=False)
        self.assertTrue(support.wait_for(lambda: s.live.state()["phase"] == "reconnecting"))
        question = "这个按钮是干什么的"
        self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=question), None)[0], 200)
        self.assertEqual(s.live.state()["phase"], "reconnecting")
        gate.set()
        fresh = self.resumed(s, opened)
        self.assertEqual([q[0] for q in s.live._live.queued], [question])
        self.finish(s, fresh)
        self.assertTrue(support.wait_for(lambda: question in fresh.texts))

    def test_a_request_waiting_for_her_starts_after_the_one_taken_up(self):
        router = Router({"route": "ask", "view": True, "when": "after"})
        s = self.stream(router)
        opened = self.connections(s)
        self.acting(s)
        question = "这个按钮是干什么的"
        self.assertEqual(s.live.input(dict(phase="text", session_id=s.session, mode="auto", text=question), None)[0], 200)
        self.assertTrue(support.wait_for(lambda: s.live._live.queued))
        s.provider.emit(Ended("connection_lost"), wait=False)
        fresh = self.resumed(s, opened)
        self.assertEqual([q[0] for q in s.live._live.queued], [question])
        self.finish(s, fresh)
        self.assertTrue(support.wait_for(lambda: question in fresh.texts))
        self.assertFalse(s.live._live.queued)

    def reconnected_after(self, s, texts, asked=True):
        """The new connection and the notices since the loss, once texts typed while it reconnects were replayed."""
        gate = threading.Event()
        opened = self.connections(s, gate)
        self.acting(s).asked = asked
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
        self.assertFalse(support.wait_for(lambda: fresh.texts, timeout=.5))
        self.assertEqual((notices, s.live._live.turn), (["interrupted"], None))

    def test_a_stop_typed_while_it_reconnects_ends_only_the_act_it_cut_before_asking(self):
        s = self.stream()
        fresh, notices = self.reconnected_after(s, ["停下"], asked=False)
        self.assertEqual((s.live.state()["on"], s.live.state()["ended"], notices), (True, None, ["interrupted"]))
        self.assertIsNone(s.live._live.turn)

    def test_an_end_for_another_reason_is_not_reconnected(self):
        s = self.stream()
        opened = self.connections(s)
        self.acting(s)
        s.provider.emit(Ended("quota"), wait=False)
        self.assertTrue(support.wait_for(lambda: not s.live.state()["on"]))
        self.assertEqual((s.live.state()["ended"], opened), ("quota", []))


def provider_message(code):
    from live.turn import message
    return message(code, "zh-Hans")


if __name__ == "__main__":
    unittest.main()
