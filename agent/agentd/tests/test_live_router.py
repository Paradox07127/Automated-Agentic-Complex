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
from live.commands import Command  # noqa: E402
from live.desktop import Refused, check_intent  # noqa: E402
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


class ProhibitionTest(unittest.TestCase):
    def test_granted_skips_only_the_verb_gates_and_keeps_every_prohibition(self):
        insert = Command("insert", ("hello",), 1, 1)
        with self.assertRaises(Refused):
            check_intent(insert, "帮我把这个表填完")
        check_intent(insert, "帮我把这个表填完", granted=True)
        check_intent(Command("click", ("Next",), 1, 1), "把这个向导走完", granted=True)
        check_intent(Command("scroll", (10, 10, 300), 1, 1), "往下", granted=True)
        for goal, command in (("把这个表填完，不要发送", Command("click", ("Send",), 1, 1)),
                              ("把这个表填完，不要保存", Command("key", ("cmd+s",), 1, 1)),
                              ("别点，告诉我 Next 在哪", Command("click", ("Next",), 1, 1)),
                              ("剩下的我来", Command("click", ("Next",), 1, 1)),
                              ("在后台把这个表填完", Command("insert", ("hello",), 1, 1)),
                              ("把这个向导走完", Command("key", ("cmd+a",), 1, 1)),
                              ("把这个向导走完", Command("drag", (1, 1, 5, 5), 1, 1))):
            with self.subTest(goal=goal, op=command.op), self.assertRaises(Refused):
                check_intent(command, goal, granted=True)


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

    def test_a_request_that_forbids_looking_takes_no_view_whatever_the_router_says(self):
        fake = FakeRouter({"route": "ask", "view": True})
        s = self.stream(fake, frame=False)
        s.request("不要看屏幕，帮我想个标题", "auto")
        self.assertTrue(support.wait_for(lambda: s.provider.texts == ["不要看屏幕，帮我想个标题"]))
        self.assertEqual(s.provider.mode, "plain")
        self.assertNotIn("capture_id", s.live.state())
        self.assertEqual(fake.calls, [])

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

    def test_a_negation_wins_over_the_routers_act(self):
        fake = FakeRouter({"route": "act", "view": True})
        s = self.stream(fake)
        s.actions = {"1": "Next"}
        s.request("别点，告诉我 Next 在哪", "auto")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is not None), s.events)
        self.assertEqual(len(fake.calls), 1)
        self.assertNotEqual(s.live._live.turn.mode, "act")
        s.emit("click", "Next")
        s.done()
        self.assertEqual(s.dispatches, [])

    def test_a_stop_typed_while_the_router_decides_starts_no_turn(self):
        fake = FakeRouter({"route": "act", "view": True})
        fake.go.clear()
        s = self.stream(fake)
        s.request("把这个向导走完", "auto")
        self.assertTrue(support.wait_for(lambda: fake.calls))
        s.request("等等", "auto")
        self.assertEqual(s.live.input(dict(session_id=s.session, phase="panel", mode="ask"), None)[1]["code"], "ready")
        fake.go.set()
        self.assertTrue(fake.answered.wait(2))
        support.settle(self, "live-route")
        self.assertIsNone(s.live._live.turn)
        self.assertEqual(s.provider.texts, [])
        self.assertTrue(any(name == "live.notice" and d["code"] == "interrupted" for name, d in s.events))
        self.assertTrue(s.live.state()["on"])


if __name__ == "__main__":
    unittest.main()
