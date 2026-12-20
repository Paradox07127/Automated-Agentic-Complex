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
from live import provider, router  # noqa: E402
from live.commands import Command  # noqa: E402
from live.desktop import Refused, check_intent  # noqa: E402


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


def done(*calls, status="completed", input_tokens=10, output_tokens=2):
    """response.done with one `route` function call per argument string."""
    return {"type": "response.done", "response": {
        "status": status, "output": [{"type": "function_call", "name": "route", "arguments": a} for a in calls],
        "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens,
                  "input_token_details": {"cached_tokens": 4}}}}


class RouterTest(unittest.TestCase):
    def router(self, *replies):
        """A Router whose n-th connection answers with replies[n] (or the last one)."""
        self.sockets, self.models = [], []

        def connect(key, model):
            self.models.append(model)
            self.sockets.append(FakeSocket(replies[min(len(self.sockets), len(replies) - 1)]))
            return self.sockets[-1]

        made = router.Router("key", connect=connect)
        self.addCleanup(made.close)
        return made

    def test_one_valid_call_is_the_route_and_only_the_words_and_state_are_sent(self):
        made = self.router(lambda event: [done('{"route": "act", "view": true}')])
        self.assertEqual(made.route("把这个向导走完", "operating: 点击 Next"), {"route": "act", "view": True})
        self.assertEqual(self.models, [provider.MINI])
        update, request = [e for e in self.sockets[0].sent if e["type"] in ("session.update", "response.create")]
        self.assertEqual(update["session"]["tools"], [router.TOOL])
        self.assertEqual(update["session"]["tool_choice"], {"type": "function", "name": "route"})
        self.assertEqual(update["session"]["instructions"], router.INSTRUCTIONS)
        self.assertEqual(request["response"]["conversation"], "none")
        self.assertEqual(request["response"]["input"], [{"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": "State: operating: 点击 Next\nUser: 把这个向导走完"}]}])
        self.assertEqual(made.usage(), {"router_requests": 1, "router_responses": 1, "router_input_tokens": 10,
                                        "router_output_tokens": 2, "router_cached_tokens": 4})

    def test_anything_but_one_valid_call_is_no_answer_on_the_same_connection(self):
        for answer in ([done()], [done('{"route": "act", "view": true}', '{"route": "ask", "view": true}')],
                       [done('{"route": "click", "view": true}')], [done('{"route": "act"}')],
                       [done('{"route": "act", "view": true}', status="failed")]):
            with self.subTest(answer=answer):
                made = self.router(lambda event: answer)
                self.assertIsNone(made.route("下一步", "idle"))
                self.assertEqual(made.route("下一步", "idle", timeout=.2), None)
                self.assertEqual(len(self.sockets), 1)
                self.assertEqual(made.usage()["router_responses"], 2)

    def test_an_error_or_timeout_is_no_answer_and_the_next_call_reconnects(self):
        right = lambda event: [done('{"route": "ask", "view": false}')]
        for broken in (lambda event: [{"type": "error", "error": {"code": "server_error"}}], lambda event: []):
            with self.subTest(broken=broken):
                made = self.router(broken, right)
                started = time.monotonic()
                self.assertIsNone(made.route("继续", "idle", timeout=.3))
                self.assertLess(time.monotonic() - started, 1)
                self.assertTrue(support.wait_for(self.sockets[0].closed.is_set))
                self.assertEqual(made.route("现在几点了", "idle"), {"route": "ask", "view": False})
                self.assertEqual(len(self.sockets), 2)
                self.assertEqual(made.usage()["router_requests"], 2)

    def test_close_ends_a_pending_call(self):
        made = self.router(lambda event: [])
        answers = []
        worker = threading.Thread(target=lambda: answers.append(made.route("继续", "idle", timeout=5)))
        worker.start()
        self.assertTrue(support.wait_for(lambda: self.sockets and any(
            e["type"] == "response.create" for e in self.sockets[0].sent)))
        made.close()
        worker.join(2)
        self.assertEqual(answers, [None])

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
            self.assertTrue(support.wait_for(lambda: made.last is not None))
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


class SessionRoutingTest(unittest.TestCase):
    def stream(self, fake, frame=True):
        """test_live_commands' desktop stream, its session started with fake as its router."""
        s = fixtures.DesktopStream()
        self.addCleanup(s.doCleanups)
        s.setUp()
        s.live.stop()
        s.live._router = lambda key: fake
        s.session = s.live.start()[1]["session_id"]
        if frame:
            s.frame(1)
        self.steps = []
        s.live.trace = lambda kind, tid, status, attrs: self.steps.append(attrs)
        return s

    def turn(self, s):
        self.assertTrue(support.wait_for(lambda: s.live._live.turn is not None), s.events)
        return s.live._live.turn

    def test_a_request_that_forbids_looking_takes_no_view_whatever_the_router_says(self):
        fake = FakeRouter({"route": "ask", "view": True})
        s = self.stream(fake, frame=False)
        s.request("不要看屏幕，帮我想个标题", "auto")
        self.assertTrue(support.wait_for(lambda: s.provider.texts == ["不要看屏幕，帮我想个标题"]))
        self.assertEqual(s.provider.mode, "plain")
        self.assertNotIn("capture_id", s.live.state())
        self.assertEqual(fake.calls, [])

    def test_a_negation_wins_over_the_routers_act(self):
        fake = FakeRouter({"route": "act", "view": True})
        s = self.stream(fake)
        s.actions = {"1": "Next"}
        s.request("别点，告诉我 Next 在哪", "auto")
        turn = self.turn(s)
        self.assertEqual(len(fake.calls), 1)
        self.assertNotEqual(turn.mode, "act")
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
        time.sleep(.1)
        self.assertIsNone(s.live._live.turn)
        self.assertEqual(s.provider.texts, [])
        self.assertTrue(any(name == "live.notice" and d["code"] == "interrupted" for name, d in s.events))
        self.assertTrue(s.live.state()["on"])

    def test_a_newer_request_while_the_router_decides_wins(self):
        fake = FakeRouter({"route": "act", "view": True}, {"route": "ask", "view": False})
        fake.go.clear()
        s = self.stream(fake)
        s.request("把这个向导走完", "auto")
        self.assertTrue(support.wait_for(lambda: fake.calls))
        s.request("现在几点了", "auto")
        fake.go.set()
        self.assertTrue(support.wait_for(lambda: s.provider.texts == ["现在几点了"]))
        self.assertEqual(self.turn(s).mode, "ask")


if __name__ == "__main__":
    unittest.main()
