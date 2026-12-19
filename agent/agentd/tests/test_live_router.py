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
from infra import plugins  # noqa: E402
from live import provider, router  # noqa: E402
from live.commands import Command  # noqa: E402
from live.desktop import Refused, check_intent  # noqa: E402
from live.language import forbids_action  # noqa: E402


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

    def test_a_connection_that_does_not_open_is_no_answer_within_the_budget(self):
        def connect(key, model):
            raise provider.ProviderError("connection_failed")

        made = router.Router("key", connect=connect)
        self.addCleanup(made.close)
        started = time.monotonic()
        self.assertIsNone(made.route("继续", "idle", timeout=.3))
        self.assertLess(time.monotonic() - started, 1)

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


class WhenTest(unittest.TestCase):
    def test_when_is_now_or_after_and_now_when_the_model_leaves_it_out(self):
        self.assertEqual(router.parse('{"route": "ask", "view": true, "steps": "one", "when": "after"}')["when"], "after")
        self.assertEqual(router.parse('{"route": "act", "view": true, "when": "now"}')["when"], "now")
        self.assertEqual(router.parse('{"route": "ask", "view": false}').get("when", "now"), "now")
        for when in ('"later"', '"NOW"', '""', 'null', 'true', '["now"]', '1'):
            arguments = '{"route": "ask", "view": true, "when": %s}' % when
            self.assertIsNone(router.parse(arguments), arguments)

    def test_the_function_requires_when_and_the_state_line_is_unchanged(self):
        parameters = router.TOOL["parameters"]
        self.assertIn("when", parameters["required"])
        self.assertEqual(parameters["properties"]["when"]["enum"], ["now", "after"])
        self.assertEqual(router.message("这个是什么", "idle"), "State: idle\nUser: 这个是什么")
        self.assertEqual(router.message("不对，左边那个", "operating: 点击 Next"), "State: operating: 点击 Next\nUser: 不对，左边那个")


class IntentTest(unittest.TestCase):
    def test_a_coordinated_or_pictured_screen_prohibition_takes_no_view(self):
        from live.intent import needs_view, no_view
        for text in ("Don't read or capture the screen", "Do not send any pictures of my screen", "不要读取或上传屏幕"):
            self.assertTrue(no_view(text), text)
            self.assertFalse(needs_view(text, "ask"), text)
        self.assertTrue(needs_view("What's on my screen?", "ask"))

    def test_a_file_name_is_not_a_website_and_editor_settings_are_not_an_app(self):
        from live.intent import destination
        for text in ("Open settings.json", "Open data.csv", "Open readme.md"):
            target = destination(text)
            self.assertFalse(target and target.kind == "website", (text, target))
        self.assertEqual(destination("Open example.com").kind, "website")
        self.assertIsNone(destination("Open VS Code settings"))

    def test_a_question_inside_the_search_query_is_still_searched(self):
        from live.intent import destination, search_for
        self.assertEqual(destination("Search for why is the sky blue?"), search_for("why is the sky blue?"))
        self.assertEqual(destination("Search for how to cook rice"), search_for("how to cook rice"))
        self.assertIsNone(destination("Don't search for cats"))

    def test_google_products_and_the_domain_are_not_searches(self):
        from live.intent import destination, search_for
        for text in ("Google Chrome", "google.com"):
            target = destination(text)
            self.assertFalse(target and target.kind == "search", (text, target))
        self.assertEqual(destination("Google cats"), search_for("cats"))

    def test_an_app_name_keeps_only_the_name(self):
        from live.intent import destination
        for text, name in (("Open the Calculator", "Calculator"), ("Open Chrome please", "Chrome"),
                           ("Open the Weather app", "Weather")):
            self.assertEqual((destination(text).kind, destination(text).value), ("app", name), text)


class ProhibitionTest(unittest.TestCase):
    def test_forbids_action_is_an_explicit_negation_and_not_a_closing_stop(self):
        for text in ("别点，告诉我 Next 在哪", "不要动，我自己来", "只告诉我在哪", "Don't click anything, where is Next?",
                     "不要发送或删除任何东西", "クリックしないで"):
            self.assertTrue(forbids_action(text), text)
        for text in ("一直点击 Next，直到显示 Step 12 of 12，然后停下", "Click Next until it shows Step 3, then stop.",
                     "点到最后一页就停", "次へを押して、そこで止めて", "把这个表填完，不要发送", "下一步，不要重复点击",
                     "能帮我点一下 Next 吗？", "把这个向导走完"):
            self.assertFalse(forbids_action(text), text)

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

    def route_step(self):
        self.assertTrue(support.wait_for(lambda: any(a["stage"] == "route" for a in self.steps)), self.steps)
        return next(a for a in self.steps if a["stage"] == "route")

    def test_a_do_it_request_without_a_verb_becomes_an_act_turn_that_presses_next(self):
        fake = FakeRouter({"route": "act", "view": True})
        s = self.stream(fake)
        s.actions = {"1": "Next"}
        s.request("把这个向导走完", "auto")
        turn = self.turn(s)
        self.assertEqual((turn.mode, turn.granted), ("act", True))
        self.assertEqual(fake.calls, [("把这个向导走完", "idle", router.BUDGET)])
        self.assertEqual((self.route_step()["by"], self.route_step()["mode"]), ("model", "act"))
        self.assertIn("route_ms", self.route_step())
        s.emit("click", "Next")
        # Next is an ordinary control: it is pressed without a card though the request does not name it.
        self.assertTrue(support.wait_for(lambda: s.dispatches == ["1"]))
        self.assertFalse([d for e, d in s.events if e == "live.notice" and d["code"] == "review"])
        self.assertNotIn("read_only", str(s.provider.receipts))
        usage = s.live.state()["usage"]
        self.assertEqual((usage["router_requests"], usage["router_input_tokens"]), (1, 10))

    def test_a_question_carries_the_frame_whatever_the_router_says_about_the_view(self):
        fake = FakeRouter({"route": "ask", "view": False})  # the router sees no screen: it cannot know
        s = self.stream(fake)
        s.request("现在是第几步？一共几步？", "auto")
        self.assertTrue(support.wait_for(lambda: s.provider.texts == ["现在是第几步？一共几步？"]))
        self.assertEqual(s.provider.mode, "ask")
        self.assertEqual(self.turn(s).mode, "ask")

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

    def test_a_closing_then_stop_is_not_a_prohibition(self):
        fake = FakeRouter({"route": "act", "view": True})
        s = self.stream(fake)
        s.request("一直点击 Next，直到显示 Step 12 of 12，然后停下", "auto")
        turn = self.turn(s)
        self.assertEqual((turn.mode, turn.granted), ("act", True))

    def test_a_request_the_local_rules_call_act_is_not_sent_to_the_router(self):
        fake = FakeRouter({"route": "ask", "view": False})
        s = self.stream(fake)
        s.request("点击 Next", "auto")
        self.assertEqual(self.turn(s).mode, "act")
        self.assertEqual(fake.calls, [])
        self.assertEqual(self.route_step()["by"], "local")

    def test_no_answer_falls_back_to_the_local_rules_and_the_input_returns_first(self):
        fake = FakeRouter()
        fake.go.clear()
        s = self.stream(fake)
        self.assertEqual(s.request("现在是第几步？一共几步？", "auto")[0], 200)
        self.assertEqual(len(fake.calls), 1)
        self.assertFalse(fake.answered.is_set())
        self.assertIsNone(s.live._live.turn)
        self.assertEqual(s.live.state()["phase"], "readingView")
        fake.go.set()
        self.assertTrue(support.wait_for(lambda: s.provider.texts == ["现在是第几步？一共几步？"]))
        self.assertEqual(s.provider.mode, "ask")
        self.assertEqual(self.route_step()["by"], "fallback")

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

    def test_a_frame_posted_while_the_router_decides_is_taken(self):
        fake = FakeRouter({"route": "act", "view": True})
        fake.go.clear()
        s = self.stream(fake, frame=False)
        s.request("把这个向导走完", "auto")
        self.assertTrue(support.wait_for(lambda: fake.calls))
        self.assertIn("capture_id", s.live.state())
        taken = []
        poster = threading.Thread(target=lambda: taken.append(s.live.frame(
            2, "dGVzdA==", 1600, 1040, 123, fixtures.BOUNDS, 2, .2, pid=88)))
        poster.start()
        poster.join(1)
        self.assertEqual(taken, [(200, {"taken": True, "reason": None})])
        fake.go.set()
        turn = self.turn(s)
        self.assertEqual((turn.mode, turn.frame["seq"]), ("act", 2))

    def test_a_routed_handoff_takes_the_background_path(self):
        fake = FakeRouter({"route": "handoff", "view": False})
        s = self.stream(fake)
        goal = "这个你慢慢弄，弄好了告诉我"
        s.controller.jobs = Mock()
        s.controller.jobs.store.get.return_value = {"state": "queued"}
        s.controller.submit_job = Mock(return_value={"job_id": "task"})
        with patch.dict(plugins.resolved, personal_agent=True):
            s.request(goal, "auto")
            turn = self.turn(s)
            self.assertEqual((turn.mode, turn.handoff), ("act", True))
            review = s.notice("review")
            self.assertIn(goal, review["label"])
            s.live.input(dict(session_id=s.session, phase="confirm", mode="act", token=review["token"]), None)
            s.notice("ready")
        self.assertEqual(s.controller.submit_job.call_args.args, (goal, goal, goal))
        self.assertEqual(s.provider.texts, [])

    def test_a_routed_stop_starts_no_turn_and_says_interrupted(self):
        fake = FakeRouter({"route": "stop", "view": False})
        s = self.stream(fake)
        s.request("今はいい", "auto")
        self.assertTrue(support.wait_for(lambda: any(name == "live.notice" and d["code"] == "interrupted"
                                                     for name, d in s.events)))
        self.assertIsNone(s.live._live.turn)
        self.assertEqual(s.provider.texts, [])
        self.assertEqual(self.route_step()["by"], "model")

    def test_the_state_line_carries_the_act_request_a_correction_cuts(self):
        fake = FakeRouter({"route": "act", "view": True})
        s = self.stream(fake)
        s.request("点击保存草稿", "auto")
        self.assertEqual(self.turn(s).mode, "act")
        s.request("不是这个，是左边那个", "auto")
        self.assertTrue(support.wait_for(lambda: fake.calls))
        self.assertEqual(fake.calls[0][1], "operating: 点击保存草稿")

    def test_the_router_closes_with_the_session(self):
        fake = FakeRouter()
        s = self.stream(fake)
        s.live.stop()
        self.assertTrue(fake.closed)
        self.assertEqual(s.live.state()["usage"]["router_requests"], 0)


if __name__ == "__main__":
    unittest.main()
