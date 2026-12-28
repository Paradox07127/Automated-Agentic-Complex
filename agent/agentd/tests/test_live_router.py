"""The collaboration router (live/router.py) and how the session (live/session.py) routes typed text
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
from live import provider, router, stream  # noqa: E402
from live.commands import Command  # noqa: E402
from test_live_session import FakeRouter  # noqa: E402


class FakeSocket:
    """A Responses connection: reply(event) gives the events that answer each response.create."""

    def __init__(self, reply):
        self.reply, self.sent = reply, []
        self.closed = threading.Event()
        self._events = queue.Queue()

    def send(self, data):
        event = json.loads(data)
        self.sent.append(event)
        if event["type"] == "response.create":
            for answer in self.reply(event):
                self._events.put(dict(answer, stream_id=event["stream_id"]))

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


def arguments(**fields):
    return json.dumps({"route": "ask", "view": False, "steps": "one", "when": "now", "each_step": None,
                       "target": None, "bans": [], **fields})


def done(arguments):
    """response.completed with a `route` function call."""
    return {"type": "response.completed", "response": {
        "status": "completed", "output": [{"type": "function_call", "name": "route", "arguments": arguments}],
        "usage": {"input_tokens": 10, "output_tokens": 2, "input_tokens_details": {"cached_tokens": 4}}}}


class RouterTest(unittest.TestCase):
    def test_responses_peer_receives_authorization_and_answers_one_route(self):
        from functools import partial
        import socket
        from websockets.server import ServerProtocol
        from websockets.sync import client
        from websockets.sync.server import ServerConnection

        local, remote = socket.socketpair()
        self.addCleanup(local.close)
        self.addCleanup(remote.close)
        ws = ServerConnection(remote, ServerProtocol(), close_timeout=1)
        self.addCleanup(ws.close)
        release = threading.Event()
        send = client.ClientConnection.send

        def write(connection, message):
            send(connection, message)
            release.wait(5)  # The peer answers before send returns.

        with patch.object(stream, "URL", "ws://localhost/v1/responses"), \
                patch.object(client, "connect", partial(client.connect, sock=local, unix=True)), \
                patch.object(client.ClientConnection, "send", write):
            made = router.Router("fixture")
            self.addCleanup(made.close)
            self.addCleanup(release.set)
            ws.handshake(timeout=2)
            self.assertEqual((ws.request.path, ws.request.headers["Authorization"]), ("/v1/responses", "Bearer fixture"))
            answers = []
            worker = threading.Thread(target=lambda: answers.append(made.route("Which page?", "idle")))
            worker.start()
            request = json.loads(ws.recv(timeout=2))
            self.assertEqual((request["type"], request["input"], request["tool_choice"]["name"]),
                             ("response.create", [stream.message("State: idle\nUser: Which page?")], "route"))
            ws.send(json.dumps(dict(done(arguments(view=True)), stream_id=request["stream_id"])))
            worker.join(.5)
            self.assertEqual(answers, [router.parse(arguments(view=True))])
            self.assertEqual(made.usage()["router_requests"], 1)

    def test_a_stalled_write_cannot_outlast_the_route_budget_or_break_the_next_connection(self):
        writing, release = threading.Event(), threading.Event()

        def stall(request):
            writing.set()
            release.wait(5)
            raise ConnectionError

        old, new = FakeSocket(stall), FakeSocket(lambda request: [])
        sockets = iter((old, new))
        made = router.Router("key", connect=lambda key: next(sockets))
        self.addCleanup(made.close)
        self.addCleanup(release.set)
        answers = []
        first = threading.Thread(target=lambda: answers.append(made.route("First", "idle", timeout=.1)))
        first.start()
        self.assertTrue(writing.wait(1))
        second = threading.Thread(target=lambda: answers.append(made.route("Second", "idle")))
        second.start()
        first.join(.5)
        self.assertEqual(answers, [None], "the route is still waiting for send")
        self.assertTrue(support.wait_for(lambda: new.sent, timeout=.5), "the next request stayed behind the stalled write")
        self.assertTrue(old.closed.wait(1))
        release.set()
        new._events.put(dict(done(arguments()), stream_id=new.sent[0]["stream_id"]))
        second.join(2)
        self.assertEqual(answers, [None, router.parse(arguments())])
        self.assertEqual(made.usage()["router_requests"], 1)

    def test_a_superseded_preview_expires_even_after_the_new_answer_left_no_waiter(self):
        first = FakeSocket(lambda request: [] if len(first.sent) == 1 else [done(arguments())])
        fresh = FakeSocket(lambda request: [done(arguments(view=True))])
        connect = Mock(side_effect=[first, fresh])
        made = router.Router("key", connect=connect)
        self.addCleanup(made.close)
        preview = threading.Thread(target=made.route, args=("What", "idle", .3, "draft"))
        preview.start()
        self.assertTrue(support.wait_for(lambda: first.sent))
        self.assertEqual(made.route("What time?", "idle", draft="draft"), router.parse(arguments()))
        preview.join(.2)
        self.assertFalse(preview.is_alive())
        self.assertTrue(first.closed.wait(1), "the abandoned lane never expired")
        self.assertTrue(support.wait_for(lambda: connect.call_count == 2, timeout=1), "no warm replacement")
        self.assertEqual(made.route("What page?", "idle"), router.parse(arguments(view=True)))

    def test_a_full_connection_of_superseded_previews_does_not_lose_the_final_request(self):
        sent = threading.Event()

        def stall(request):
            sent.set()
            return []

        stuck = FakeSocket(stall)
        sockets = iter((stuck, FakeSocket(lambda request: [done(arguments())])))
        made = router.Router("key", connect=lambda key: next(sockets))
        self.addCleanup(made.close)
        for n in range(len(stream.LANES)):
            sent.clear()
            threading.Thread(target=made.route, args=(str(n), "idle", 4, "draft")).start()
            self.assertTrue(sent.wait(1))
        self.assertEqual(made.route("Final", "idle", draft="draft"), router.parse(arguments()))
        self.assertTrue(stuck.closed.wait(1))

    def test_a_correction_and_a_question_get_independent_answers_even_out_of_order(self):
        socket = FakeSocket(lambda event: [])
        made = router.Router("key", connect=lambda key: socket)
        self.addCleanup(made.close)
        answers = {}

        def route(text):
            answers[text] = made.route(text, "operating: fill in the form")

        correction = threading.Thread(target=route, args=("Use work email",))
        question = threading.Thread(target=route, args=("What is this?",))
        correction.start()
        self.assertTrue(support.wait_for(lambda: socket.sent))
        question.start()
        self.assertTrue(support.wait_for(lambda: len(socket.sent) == 2))
        first, second = socket.sent
        socket._events.put(dict(done(arguments()), stream_id=second["stream_id"]))
        socket._events.put(dict(done(arguments(route="act")), stream_id=first["stream_id"]))
        question.join(2)
        correction.join(2)
        self.assertEqual({text: answer and answer["route"] for text, answer in answers.items()},
                         {"Use work email": "act", "What is this?": "ask"})

    def test_a_newer_preview_of_the_same_draft_releases_the_waiter_before_the_old_reply_arrives(self):
        sent = threading.Event()

        def reply(event):
            sent.set()
            return []

        socket = FakeSocket(reply)
        made = router.Router("key", connect=lambda key: socket)
        self.addCleanup(made.close)
        answers = []
        first = threading.Thread(target=lambda: answers.append(made.route("first", "idle", timeout=4, draft="one")))
        first.start()
        self.assertTrue(sent.wait(1))
        sent.clear()
        second = threading.Thread(target=lambda: answers.append(made.route("second", "idle", draft="one")))
        second.start()
        self.assertTrue(sent.wait(.5))
        first.join(.5)
        self.assertEqual(answers, [None])
        old, new = socket.sent
        self.assertNotEqual(old["stream_id"], new["stream_id"])
        socket._events.put({"type": "error", "stream_id": old["stream_id"], "error": {"code": "server_error"}})
        socket._events.put(dict(done(arguments()), stream_id=new["stream_id"]))
        second.join(1)
        self.assertEqual(answers[1]["route"], "ask")

    def test_one_routes_timeout_or_error_leaves_the_other_route_running(self):
        for error in (True, False):
            with self.subTest(error=error):
                socket = FakeSocket(lambda event: [{"type": "error", "error": {"code": "server_error"}}]
                                    if error and len(socket.sent) == 2 else [])
                made = router.Router("key", connect=Mock(side_effect=[socket, FakeSocket(lambda event: [done(arguments())])]))
                self.addCleanup(made.close)
                answers = []
                first = threading.Thread(target=lambda: answers.append(made.route("First", "operating")))
                first.start()
                self.assertTrue(support.wait_for(lambda: socket.sent))
                self.assertIsNone(made.route("Second", "operating", timeout=.1))
                socket._events.put(dict(done(arguments()), stream_id=socket.sent[0]["stream_id"]))
                first.join(2)
                self.assertEqual([answer and answer["route"] for answer in answers], ["ask"])

    def test_an_error_or_timeout_is_no_answer_and_the_next_call_reconnects(self):
        right = lambda event: [done(arguments())]
        for broken in (lambda event: [{"type": "error", "error": {"code": "server_error"}}], lambda event: []):
            with self.subTest(broken=broken):
                sockets = [FakeSocket(broken), FakeSocket(right)]
                opened = iter(sockets)
                made = router.Router("key", connect=lambda key: next(opened))
                self.addCleanup(made.close)
                started = time.monotonic()
                self.assertIsNone(made.route("继续", "idle", timeout=.3))
                self.assertLess(time.monotonic() - started, 1)
                self.assertTrue(support.wait_for(sockets[0].closed.is_set))
                self.assertEqual(made.route("现在几点了", "idle"), {"route": "ask", "view": False, "steps": "one", "when": "now", "bans": []})
                self.assertEqual(made.usage()["router_requests"], 2)
                self.assertEqual(made.usage()["router_cached_tokens"], 4)

    def test_a_connection_ready_only_after_the_budget_sends_no_billable_request(self):
        skew, go = [0], threading.Event()
        sockets = []

        def connect(key):
            go.wait(5)
            skew[0] = 10  # the budget ran out while connecting
            sockets.append(FakeSocket(lambda event: [done(arguments(view=True))]))
            return sockets[-1]

        started = threading.Event()

        def now():
            value = time.monotonic() + skew[0]
            started.set()
            return value

        clock = Mock(monotonic=now)
        with patch.object(router, "time", clock):
            made = router.Router("key", connect=connect)
            self.addCleanup(made.close)
            answers = []
            worker = threading.Thread(target=lambda: answers.append(made.route("继续", "idle", timeout=1)))
            worker.start()
            self.assertTrue(started.wait(1))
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

    def keyed(self, verdict):
        s = self.stream(FakeRouter())
        s.live.stop()
        s.live._serves = lambda: ("key", provider.LUNA, "key", None)
        s.after = lambda _: dict(verified=True)
        self.trace = []
        s.live.trace = lambda *_, attrs, **kw: self.trace.append(attrs)

        def reply(request):
            if request["tool_choice"]["name"] == "route":
                return [done(arguments(route="act", view=True))]
            response = done(json.dumps(verdict))
            response["response"]["output"][0]["name"] = "judge"
            return [response]

        self.socket = FakeSocket(reply)
        s.live._router = lambda key: router.Router(key, connect=lambda key: self.socket)
        with patch.dict(provider.PROVIDERS, {provider.LUNA: s.open}):
            s.session = s.live.start()[1]["session_id"]
        s.frame(1)
        s.actions = {"1": "Next"}
        s.request("Click Next", "auto")
        return s

    def press(self, s):
        """A step that is judged: its model says that it sends."""
        s.provider.emit(Command("click", ("Next",), 1, s.revision, "send"))

    def test_stop_revokes_the_turn_while_the_judge_write_is_stalled(self):
        s = self.keyed({"effect": "none", "stated": True})
        writing, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)

        def stall(request):
            writing.set()
            release.wait(5)
            return []

        self.socket.reply = stall
        self.press(s)
        self.assertTrue(writing.wait(1))
        stopped = []
        worker = threading.Thread(target=lambda: stopped.append(s.live.stop()))
        worker.start()
        worker.join(.5)
        self.assertEqual(stopped, [True], "stop is waiting for the socket write")
        self.assertTrue(self.socket.closed.wait(1))
        self.assertEqual(s.dispatches, [])

    def test_terra_releases_the_press_without_waiting_for_the_background_engine(self):
        s = self.keyed({"effect": "none", "stated": False})
        release = threading.Event()
        self.addCleanup(release.set)
        s.controller.semantic.run = Mock(side_effect=lambda *_, **kw: release.wait(5) and {"value": None})
        self.press(s)
        self.assertTrue(support.wait_for(lambda: s.dispatches, timeout=1))
        s.done()
        s.controller.semantic.run.assert_not_called()
        route, judge = self.socket.sent
        self.assertEqual((route["model"], judge["model"]), (provider.LUNA, provider.TERRA))
        self.assertEqual(self.trace[-1]["counts"]["input_tokens"], 10)
        self.assertTrue(any(row["stage"] == "receipt" and row["judge_ms"] >= 0 for row in self.trace))
        self.assertNotIn("Next", str(self.trace))

    def test_no_usable_terra_answer_asks_the_background_engine_about_the_same_press(self):
        s = self.keyed({"effect": "none"})
        s.asked_for = {"send"}
        self.press(s)
        s.done()
        self.assertEqual(len(self.socket.sent), 2)
        self.assertEqual(s.judged, [json.loads(self.socket.sent[-1]["input"][0]["content"][0]["text"])])
        self.assertEqual(s.dispatches, ["1"])

    def test_an_unrequested_payment_found_by_terra_still_needs_a_card(self):
        s = self.keyed({"effect": "pay", "stated": False})
        self.press(s)
        self.assertTrue(support.wait_for(lambda: s.dispatches or s.live.state()["phase"] == "review"))
        self.assertEqual((s.dispatches, s.judged), ([], []))
        s.confirm()
        s.done()
        self.assertEqual(s.dispatches, ["1"])

    def test_stop_leaves_a_late_judgement_out_of_the_next_press(self):
        s = self.keyed({"effect": "none", "stated": True})
        answer = self.socket.reply
        self.socket.reply = lambda request: []
        self.press(s)
        self.assertTrue(support.wait_for(lambda: len(self.socket.sent) == 2, timeout=1))
        s.request("停")
        self.socket.reply = answer
        s.request("Click Next")
        self.press(s)
        self.assertTrue(support.wait_for(lambda: s.dispatches, timeout=1))
        first, second = self.socket.sent[1:]
        self.assertNotEqual(first["stream_id"], second["stream_id"])
        self.socket._events.put(dict(answer(first)[0], stream_id=first["stream_id"]))
        s.done()
        self.assertEqual((s.dispatches, s.judged), (["1"], []))
        self.assertEqual(self.trace[-1]["counts"]["responses"], 1)

    def test_terra_timeout_passes_the_press_to_the_background_engine(self):
        s = self.keyed(None)
        s.asked_for = {"send"}
        self.socket.reply = lambda request: []
        start = time.monotonic()
        self.press(s)
        self.assertTrue(support.wait_for(lambda: s.dispatches, timeout=4))
        self.assertGreaterEqual(time.monotonic() - start, 3)
        self.assertEqual(len(s.judged), 1)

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
        target = {"kind": "app", "value": "Notes"}
        self.assertEqual(router.parse(arguments(route="act", target=target))["target"], target)
        for target in ("Notes", {"kind": "file", "value": "Notes"}, {"kind": "app"}, {"kind": "app", "value": 3}):
            self.assertIsNone(router.parse(arguments(route="act", target=target)), target)

    def test_the_limits_the_user_named_reach_her_work_and_hold_for_a_correction(self):
        self.assertEqual(router.parse(arguments(route="act", each_step=True, bans=["save"]))["bans"], ["save"])
        for limits in ({"each_step": "yes"}, {"bans": "send"}, {"bans": ["click"]}):
            self.assertIsNone(router.parse(arguments(route="act", **limits)), limits)
        s = self.stream(FakeRouter({"route": "act", "view": True, "bans": ["send", "delete"]}))
        s.request("把回复写好，先别发，也别删草稿", "auto")
        self.assertTrue(support.wait_for(lambda: s.live._live.turn), s.events)
        first = s.live._live.turn
        s.router.always = {"route": "act", "view": True, "bans": ["save"]}
        s.request("语气再客气点，草稿删掉吧", "auto")
        self.assertTrue(support.wait_for(lambda: "语气再客气点" in s.provider.texts[-1]), s.events)
        self.assertIs(s.live._live.turn, first)
        self.assertEqual(([text for text, _ in s.live._live.turn.words], s.live._live.turn.bans),
                         (["把回复写好，先别发，也别删草稿", "语气再客气点，草稿删掉吧"], {"send", "delete", "save"}))

    def test_a_stop_while_routing_drops_even_a_harmless_press(self):
        fake = FakeRouter({"route": "act", "view": True})
        fake.go.clear()
        self.addCleanup(fake.go.set)
        s = self.stream(fake)
        s.actions = {"1": "下一页"}
        s.request("把这个向导走完", "auto")
        self.assertTrue(support.wait_for(lambda: fake.calls))
        self.assertTrue(s.provider.asked.wait(1))
        s.emit("click", "下一页")
        s.emit("say", "还有一页")
        s.request("等等", "auto")
        self.assertEqual(s.live.input(dict(session_id=s.session, phase="panel", mode="ask"))[1]["code"], "ready")
        fake.go.set()
        self.assertTrue(fake.answered.wait(2))
        support.settle(self, "live-route")
        self.assertIsNone(s.live._live.turn)
        self.assertEqual(s.dispatches, [])
        self.assertFalse(any(name == "line" or data.get("annotations") for name, data in s.events))
        self.assertTrue(any(name == "live.notice" and d["code"] == "interrupted" for name, d in s.events))
        self.assertTrue(s.live.state()["on"])

    def test_a_press_is_discarded_when_the_router_changes_the_view_or_restricts_the_act(self):
        for change in (dict(view=False), dict(bans=["send"]), dict(each_step=True)):
            with self.subTest(change=change):
                fake = FakeRouter(dict({"route": "act", "view": True}, **change))
                fake.go.clear()
                self.addCleanup(fake.go.set)
                s = self.stream(fake)
                s.actions = {"1": "下一页"}
                s.request("点下一页", "auto")
                self.assertTrue(s.provider.asked.wait(1))
                s.emit("click", "下一页")
                fake.go.set()
                self.assertTrue(support.wait_for(lambda: len(s.provider.texts) == 2 or s.dispatches or
                                                 s.live.state()["phase"] == "review"))
                s.emit("say", "现在是哪一页？")
                self.assertIn("现在是哪一页", s.done())
                self.assertEqual(s.dispatches, [])
