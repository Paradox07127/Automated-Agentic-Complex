"""The collaboration router (live/router.py) over a fake socket, and how the session (live/session.py) routes typed text
with it: the local rules that still decide, the model's answer, its budget and what wins over a pending answer."""
import json
from pathlib import Path
import queue
import sys
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402
import test_live_commands as fixtures  # noqa: E402
from live import router  # noqa: E402
from test_live_session import FakeRouter  # noqa: E402


class FakeSocket:
    """A realtime connection: reply(event) gives the events that answer each response.create."""

    def __init__(self, reply):
        self.reply, self.sent = reply, []
        self.closed = threading.Event()
        self._events = queue.Queue()
        self._events.put({"type": "session.created"})

    def send(self, data):
        event = json.loads(data)
        self.sent.append(event)
        if event["type"] == "session.update":
            self._events.put({"type": "session.updated"})
        if event["type"] == "response.create":
            for answer in self.reply(event):
                self._events.put(answer)

    def recv(self, timeout=None):
        try:
            event = self._events.get(timeout=timeout)
        except queue.Empty:
            raise TimeoutError from None
        if event is None:
            raise ConnectionError("closed")
        return json.dumps(event)

    def close(self):
        self.closed.set()
        self._events.put(None)


def done(arguments):
    """response.done with a `route` function call."""
    return {"type": "response.done", "response": {
        "status": "completed", "output": [{"type": "function_call", "name": "route", "arguments": arguments}],
        "usage": {"input_tokens": 10, "output_tokens": 2, "input_token_details": {"cached_tokens": 4}}}}


class RouterTest(unittest.TestCase):
    def test_an_error_or_timeout_is_no_answer_and_the_next_call_reconnects(self):
        right = lambda event: [done('{"route": "ask", "view": false}')]
        for broken in (lambda event: [{"type": "error", "error": {"code": "server_error"}}], lambda event: []):
            with self.subTest(broken=broken):
                sockets = [FakeSocket(broken), FakeSocket(right)]
                opened = iter(sockets)
                made = router.Router("key", connect=lambda key, model: next(opened))
                self.addCleanup(made.close)
                started = time.monotonic()
                self.assertIsNone(made.route("继续", "idle", timeout=.3))
                self.assertLess(time.monotonic() - started, 1)
                self.assertTrue(support.wait_for(sockets[0].closed.is_set))
                self.assertEqual(made.route("现在几点了", "idle"), {"route": "ask", "view": False})
                self.assertEqual(made.usage()["router_requests"], 2)

    def test_a_connection_ready_only_after_the_budget_sends_no_billable_request(self):
        skew, go = [0], threading.Event()
        sockets = []

        def connect(key, model):
            go.wait(5)
            skew[0] = 10  # the budget ran out while connecting
            sockets.append(FakeSocket(lambda event: [done('{"route": "ask", "view": true}')]))
            return sockets[-1]

        clock = Mock(monotonic=lambda: time.monotonic() + skew[0])
        with patch.object(router, "time", clock):
            made = router.Router("key", connect=connect)
            self.addCleanup(made.close)
            answers = []
            worker = threading.Thread(target=lambda: answers.append(made.route("继续", "idle", timeout=1)))
            worker.start()
            self.assertTrue(support.wait_for(made._calls.locked))
            go.set()
            worker.join(3)
        self.assertEqual(answers, [None])
        self.assertEqual([e["type"] for e in sockets[0].sent if e["type"] == "response.create"], [])


class SessionRoutingTest(unittest.TestCase):
    def stream(self, fake, frame=True):
        """test_live_commands' desktop stream, its session started with fake as its router."""
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        s.live.stop()
        s.router = fake
        s.session = s.live.start()[1]["session_id"]
        if frame:
            s.frame(1)
        return s

    def test_a_request_that_forbids_looking_sends_no_picture_whatever_the_router_says(self):
        for text, answer, mode in (("不要看屏幕，帮我想个标题", "ask", "blind"), ("别截图，告诉我怎么插入页码", "guide", "blind"),
                                   ("别看屏幕，点保存", "act", None)):
            with self.subTest(text=text):
                fake = FakeRouter({"route": answer, "view": True})
                s = self.stream(fake)
                s.request(text, "auto")
                self.assertEqual([call[0] for call in fake.calls], [text])
                if mode:
                    self.assertTrue(support.wait_for(lambda: s.provider.texts == [text]))
                    self.assertEqual(s.provider.mode, mode)
                else:
                    self.assertTrue(support.wait_for(lambda: s.live._live.turn is None))
                    self.assertEqual((s.provider.texts, s.dispatches), ([], []))
                    self.assertIn("看着屏幕", "".join(d["text_delta"] for e, d in s.events if e == "line"))

    def test_an_act_is_an_act_beside_words_about_a_window_a_picture_or_a_letter(self):
        for text in ("不要截图，点保存", "不看这个页面了，点关闭", "不需要这个窗口了，关掉它", "写一封邮件，然后点发送",
                     "write a short email in the reply box and press send", "Don't share the screen, click Next"):
            with self.subTest(text=text):
                fake = FakeRouter({"route": "act", "view": True})
                s = self.stream(fake)
                with patch("live.turn.Turn.start"):
                    s.request(text, "auto")
                turn = s.live._live.turn
                self.assertEqual(([call[0] for call in fake.calls], turn.mode, turn.frame["seq"]), ([text], "act", 1))

    def test_the_router_decides_what_every_other_request_is(self):
        for text, answer, mode in (("用三点概括这一页", "ask", "ask"), ("把这一页的重点讲给我听", "ask", "ask"),
                                   ("make this easier to understand", "ask", "ask"), ("把这个注册表填写完", "act", "act"),
                                   ("帮我把这个表填完", "act", "act"), ("点击审核", None, "ask")):
            with self.subTest(text=text):
                fake = FakeRouter(answer and {"route": answer, "view": True})
                s = self.stream(fake)
                with patch("live.turn.Turn.start"):
                    s.request(text, "auto")
                self.assertEqual(([call[0] for call in fake.calls], s.live._live.turn.mode), ([text], mode))

    def test_a_malformed_target_is_no_answer(self):
        self.assertEqual(router.parse('{"route":"act","view":false,"target":{"kind":"app","value":"Notes"}}')["target"],
                         {"kind": "app", "value": "Notes"})
        for target in ('"Notes"', '{"kind":"file","value":"a"}', '{"kind":"app"}', '{"kind":"app","value":3}'):
            self.assertIsNone(router.parse('{"route":"act","view":false,"target":' + target + '}'), target)

    def test_the_limits_the_user_named_reach_her_work_and_hold_for_a_correction(self):
        self.assertEqual(router.parse('{"route":"act","view":true,"each_step":true,"bans":["save"]}')["bans"], ["save"])
        for limits in ('"each_step":"yes"', '"bans":"send"', '"bans":["click"]'):
            self.assertIsNone(router.parse('{"route":"act","view":true,' + limits + "}"), limits)
        s = self.stream(FakeRouter({"route": "act", "view": True, "bans": ["send", "delete"]}))
        s.request("把回复写好，先别发，也别删草稿", "auto")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn), s.events)
        first = s.live._live.turn
        s.router.always = {"route": "act", "view": True, "bans": ["save"]}
        s.request("语气再客气点，草稿删掉吧", "auto")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn not in (None, first)), s.events)
        self.assertEqual(([text for text, _ in s.live._live.turn.words], s.live._live.turn.bans),
                         (["把回复写好，先别发，也别删草稿", "语气再客气点，草稿删掉吧"], {"send", "delete", "save"}))

    def test_a_stop_typed_while_the_router_decides_starts_no_turn(self):
        fake = FakeRouter({"route": "act", "view": True})
        fake.go.clear()
        s = self.stream(fake)
        s.request("把这个向导走完", "auto")
        self.assertTrue(support.wait_for(lambda: fake.calls))
        s.request("等等", "auto")
        self.assertEqual(s.live.input(dict(session_id=s.session, phase="panel", mode="ask"))[1]["code"], "ready")
        fake.go.set()
        self.assertTrue(fake.answered.wait(2))
        support.settle(self, "live-route")
        self.assertIsNone(s.live._live.turn)
        self.assertEqual(s.provider.texts, [])
        self.assertTrue(any(name == "live.notice" and d["code"] == "interrupted" for name, d in s.events))
        self.assertTrue(s.live.state()["on"])


if __name__ == "__main__":
    unittest.main()
