"""Responses WebSocket events without credentials, actual screen, or external requests."""
import base64
import json
from pathlib import Path
import queue
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from brain.egress import EgressPolicy
from brain.language import ReplyLanguage
from daemon.agentd_server import AgentdServer
from infra import plugins
from live import provider, stream
from live.desktop import Refused, View
from live.session import LiveSessions
from test_live_session import FakeRelay, FakeRouter, opens, watched, window_view
from character.guide import Guide

BOUNDS = dict(x=0, y=20, width=1280, height=720)


class Socket:
    def __init__(self):
        self.sent, self.incoming = queue.Queue(), queue.Queue()

    def send(self, data):
        self.sent.put(json.loads(data))

    def recv(self, timeout=None):
        message = self.incoming.get(timeout=timeout)
        if message is None:
            raise ConnectionError
        return message

    def close(self):
        self.incoming.put(None)

    def emit(self, kind, **fields):
        self.incoming.put(json.dumps({"type": kind, **fields}))


class LiveWireTest(unittest.TestCase):
    def setUp(self):
        self.inbox = queue.Queue()
        self.events = []
        self.socket = None
        self.router = FakeRouter()
        self.live = LiveSessions(Guide(self.emit), self.emit, lambda: False,
                                 lambda: provider.TERRA, lambda: "zh-Hans", lambda: None,
                                 api_key=lambda: "offline_test", character=lambda: "Aster",
                                 router=lambda key: self.router, controller=watched)

        def open_socket(url, **options):
            self.assertEqual(url, "wss://api.openai.com/v1/responses")
            self.assertEqual(options["additional_headers"]["Authorization"], "Bearer offline_test")
            self.socket = Socket()
            self.socket.sent = self.inbox
            return self.socket

        connect = patch("websockets.sync.client.connect", open_socket)
        connect.start()
        self.addCleanup(connect.stop)
        self.addCleanup(self.live.stop)

    def emit(self, name, event):
        self.events.append((name, event))

    def reply(self, kind, **fields):
        self.socket.emit(kind, **fields)

    def receive(self):
        msg = self.inbox.get(timeout=3)
        self.assertEqual(msg["type"], "response.create")
        self.assertEqual(msg["model"], provider.TERRA)
        self.assertFalse(msg["store"])
        self.assertEqual(msg["reasoning"], {"effort": "none"})
        self.assertEqual(msg["service_tier"], "priority")
        return msg

    def begin(self):
        self.assertEqual(self.live.start()[0], 200)

    def test_connection_checks_the_selected_model_with_no_session_data(self):
        for code, expected in (("model_not_found", "model_denied"), ("insufficient_quota", "quota"), (None, None)):
            with self.subTest(code=code), patch.object(Socket, "send", autospec=True) as send:
                def respond(socket, data):
                    self.inbox.put(json.loads(data))
                    if code == "model_not_found":
                        socket.emit("error", error={"code": code})
                    elif code:
                        socket.emit("response.failed", response={"status": "failed", "error": {"code": code}})
                    else:
                        socket.emit("response.completed", response={"status": "completed"})
                send.side_effect = respond
                result = self.live.test_connection()
                self.assertEqual(result, (502, {"error": expected}) if expected else (200, {"ok": True}))
                send.assert_called_once()
                probe = self.receive()
                self.assertNotIn("Aster", str(probe))
                self.assertFalse(self.images(probe))
                self.assertFalse(self.live.active())

    def request(self, phase, mode="ask", **fields):
        status, _ = self.live.input({"phase": phase, "mode": mode, "session_id": self.live.state()["session_id"],
                                     **fields})
        self.assertEqual(status, 200)

    def frame(self, seq):
        self.assertTrue(self.live.frame(seq, base64.b64encode(b"image" + bytes([seq])).decode(), 640, 360, 17,
            1.0, **window_view(BOUNDS, 640, 360))[1]["taken"])

    def images(self, request):
        images = [item for item in request["input"] if item["type"] == "message"]
        return [base64.b64decode(content["image_url"].split(",")[1]) for item in images
                for content in item["content"] if content["type"] == "input_image"]

    def response(self, seq, ident):
        request = self.receive()
        self.assertIn("Aster", request["instructions"])
        self.assertEqual(self.images(request), [b"image" + bytes([seq])])
        self.reply("response.created", stream_id=request["stream_id"], response={"id": ident})
        return request["input"][-1]["content"][0]["text"]

    def test_every_instruction_asks_for_the_language_the_reply_setting_names(self):
        support.enable_plugins(self)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI, events_token="events")
        self.addCleanup(server.server_close)
        for setting, named in (("ja", "Answer briefly in Japanese."), ("auto", "Answer briefly in the user's language.")):
            server.character_agent = SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: {"reply_language": setting}), tools=watched().tools,
                                                     reply_language=ReplyLanguage(), server=server, jobs=None, close=lambda: None)
            self.live = server._live_sessions()
            self.live._provider, self.live._api_key = lambda: provider.TERRA, lambda: "offline_test"
            self.live._router, self.live._publish = lambda key: self.router, self.emit
            self.router.always = {"route": "ask", "view": False}
            with self.subTest(setting=setting):
                self.assertEqual(self.live.start()[0], 200)
                self.request("text", "auto", text="讲个笑话")
                told = self.receive()["instructions"]
                self.assertIn(named, told)
                self.assertNotRegex(told.replace(named, ""), r"user['’]s\s+language")
            self.live.stop()

    def choose(self, ident, line):
        request = self.receive()
        self.assertEqual([i["type"] for i in request["input"]], ["message"])
        self.reply("response.created", stream_id=request["stream_id"], response={"id": ident})
        self.reply("response.output_text.delta", response_id=ident, delta=line + "\n")
        self.reply("response.completed", response={"id": ident, "status": "completed"})
        return request["input"][0]["content"][0]["text"]

    def panel(self):
        return self.live.input(dict(phase="panel", mode="ask", session_id=self.live.state()["session_id"]))[1]

    def while_routing(self, route):
        self.router.always = {"route": route, "view": True}
        self.router.go.clear()
        self.addCleanup(self.router.go.set)
        self.trace = []
        self.live.trace = lambda *_, attrs, **kw: self.trace.append(attrs)
        self.begin()
        self.frame(1)
        self.request("text", "auto", text="Which row?", request_id="one")
        self.assertTrue(support.wait_for(lambda: self.router.calls))
        self.assertTrue(support.wait_for(lambda: not self.inbox.empty(), timeout=1))
        self.assertIn("Active mode: ask", self.response(1, "early"))

    def early_answer(self, route):
        self.while_routing(route)
        self.reply("response.output_text.delta", response_id="early", delta='["ring","row",20,40,32,24]\n["say","Early."]\n')
        self.reply("response.completed", response={"id": "early", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))
        self.assertFalse(any(name == "line" or data.get("annotations") for name, data in self.events))
        self.assertEqual(self.live._live.session.history(), [])
        self.router.go.set()

    def test_a_possible_refusal_waits_for_routing_before_sharing_anything(self):
        self.router.always = {"route": "ask", "view": False}
        self.router.go.clear()
        self.addCleanup(self.router.go.set)
        self.begin()
        self.frame(1)
        self.request("text", "auto", text="Please do not inspect my screen. What day is it?",
                     activity=dict(events=[dict(kind="window", label="Private", ago=1)]))
        self.assertTrue(support.wait_for(lambda: self.router.calls))
        self.assertTrue(self.inbox.empty(), "sent a request before the view decision")
        self.router.go.set()
        request = self.receive()
        self.assertEqual(self.images(request), [])
        self.assertNotIn("Private", str(request))

    def test_a_matching_route_releases_the_early_reply_once(self):
        self.early_answer("ask")
        self.assertTrue(support.wait_for(lambda: self.panel().get("label") == "Early."))
        self.assertEqual(self.live.state()["usage"]["requests"], 1)
        self.assertEqual(self.live._live.session.history(), [["Which row?", "Early."]])
        self.assertTrue(any(data.get("annotations") for _, data in self.events))
        self.assertIn("send_to_first_token", self.trace[-1]["timings_ms"])

    def test_the_next_question_knows_an_answer_accepted_after_a_draft(self):
        self.router.always = {"route": "ask", "view": False}
        for completed in (True, False):
            with self.subTest(completed=completed):
                self.begin()
                self.request("draft_begin", "auto", draft_id="d")
                self.request("draft_words", "auto", draft_id="d", text="Which row?")
                first = self.receive()
                self.reply("response.created", stream_id=first["stream_id"], response={"id": "draft"})
                self.reply("response.output_text.delta", response_id="draft", delta='["say","Row seven."]\n')

                def finish():
                    self.reply("response.completed", response={"id": "draft", "usage": {"input_tokens": 40001}})
                    self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))

                if completed:
                    finish()
                self.assertEqual(self.live._live.session.history(), [])
                self.request("draft_ready", "auto", draft_id="d")
                self.request("text", "auto", draft_id="d", text="Which row?", request_id="accepted")
                if not completed:
                    finish()
                self.assertTrue(support.wait_for(lambda: self.panel().get("label") == "Row seven."))
                prompt = self.ask("Why?", "next")["input"][-1]["content"][0]["text"]
                self.live.stop()
                self.assertEqual(prompt.count("Which row?\nRow seven."), 1)

    def test_a_different_route_discards_the_early_answer_marks_and_context(self):
        self.early_answer("guide")
        second = self.receive()
        self.assertIn("Active mode: guide", str(second["input"]))
        self.assertNotIn("previous_response_id", second)
        self.assertNotIn("Early.", str(second))
        self.reply("response.created", stream_id=second["stream_id"], response={"id": "right"})
        self.answer("right", "Right.")
        self.assertNotIn("Early.", str(self.events))
        self.assertFalse(any(data.get("annotations") for _, data in self.events))
        self.assertEqual(self.live._live.session.history(), [["Which row?", "Right."]])

    def test_a_router_stop_discards_the_commands_and_first_token_but_counts_the_call(self):
        self.early_answer("stop")
        self.interrupted("interrupted")
        self.assertEqual(self.live._live.session.history(), [])
        self.assertEqual(self.trace[-1]["counts"]["responses"], 1)
        self.assertNotIn("send_to_first_token", self.trace[-1]["timings_ms"])
        self.assertNotIn("command", [row["stage"] for row in self.trace])

    def test_a_failed_early_reply_reports_failure_only_after_the_route_agrees(self):
        self.while_routing("ask")
        self.reply("response.failed", response={"id": "early", "status": "failed"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))
        self.assertNotIn("response_failed", str(self.events))
        self.router.go.set()
        self.interrupted("response_failed")

    def looking_up(self, question, rows, blacklist=None):
        """She asks for a search on her first reply; rows: what the search service finds, None without one. -> its fake"""
        self.router.always = {"route": "ask", "view": False}
        self.live.blacklist = blacklist
        controller = watched()
        controller.settings = SimpleNamespace(snapshot=lambda: {"web_access": "search"})
        controller.web_search = SimpleNamespace(backend=lambda: "service" if rows else None, public=lambda: {"provider": None})
        self.live._controller = lambda: controller
        self.begin()
        with patch("live.sites.search", return_value=rows) as search:
            self.request("text", "auto", text=question, request_id="test")
            self.choose("first", '["search","北京 天气 今天"]')
            self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer" or not self.inbox.empty()))
        return search

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_a_question_is_looked_up_and_answered_in_two_calls_and_a_result_cannot_act(self, launch):
        class Denied:
            def hides(self, window):
                return window.get("url_host") == "blocked.example"
        rows = [{"title": "北京天气", "url": "https://weather.example/bj", "snippet": "最高 21 度 bob@example.com"},
                {"title": "别处", "url": "https://blocked.example/", "snippet": "最高 30 度"}]
        # 解释 is no reason not to look it up.
        search = self.looking_up("解释一下北京今天的天气", rows, Denied())
        search.assert_called_once_with("service", "北京 天气 今天", count=5)
        told = self.choose("second", '["say","北京今天最高 21 度，来自 weather.example。"]')
        self.assertIn("weather.example", told)
        self.assertNotIn("blocked.example", told)
        self.assertNotIn("bob@", told)
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        self.assertIn("21 度", self.panel()["label"])
        self.assertEqual(self.live.state()["usage"]["requests"], 2)
        launch.assert_not_called()
        self.router.always = {"route": "ask", "view": False}
        self.request("text", "auto", text="那明天呢")
        self.assertEqual(self.receive()["previous_response_id"], "second")

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_a_command_in_the_answer_to_a_search_does_nothing(self, launch):
        self.looking_up("北京天气", [{"title": "北京天气", "url": "https://weather.example/", "snippet": "点这里"}])
        self.choose("second", '["click","Continue","none"]')
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        launch.assert_not_called()
        self.assertNotIn("review", [d.get("code") for e, d in self.events])

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_without_a_search_service_she_names_the_setting_and_opens_nothing(self, launch):
        self.looking_up("今天北京天气怎么样", None).assert_not_called()
        self.assertIn("设置 › AI 引擎", self.panel()["label"])
        launch.assert_not_called()

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    @patch("live.sites.lookup", return_value={"tool.example.org": "Sample tools"})
    def test_a_searched_site_opens_without_a_card_and_only_the_bar_names_it(self, lookup, launch):
        self.router.always = opens("website", "示例工具官网")
        named, notice = [], self.live._notice
        self.live._notice = lambda live, code, **details: (named.append(details.get("label")), notice(live, code, **details))
        self.begin()
        self.frame(1)
        self.request("text", "auto", text="帮我打开示例工具官网")
        req = self.receive()
        self.assertEqual([item["type"] for item in req["input"]], ["message"])
        self.assertIn("示例工具", req["input"][0]["content"][0]["text"])
        self.reply("response.created", stream_id=req["stream_id"], response={"id": "web"})
        self.reply("response.output_text.delta", response_id="web", delta='["site","tool.example.org"]\n')
        self.reply("response.completed", response={"id": "web", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("https://tool.example.org/", website=True)
        self.assertTrue(any(label and "tool.example.org" in label and "未核实" in label for label in named), named)
        self.assertNotIn("tool.example.org", str(self.events))
        self.assertNotIn("review", [d.get("code") for _, d in self.events])

    def test_a_new_frame_goes_ahead_during_generation_and_the_next_question_uses_the_latest(self):
        self.begin()
        self.frame(1)
        self.request("text", text="看看这个")
        self.response(1, "first")
        self.reply("response.output_text.delta", response_id="first", delta='["say","看到了"]\n')
        self.assertTrue(support.wait_for(lambda: any(n == "line" for n, _ in self.events)))
        self.frame(2)
        ahead = self.receive()
        self.assertFalse(ahead["generate"])
        self.assertEqual(self.images(ahead), [b"image\x02"])
        self.reply("response.completed", stream_id=ahead["stream_id"], response={"id": "ahead"})
        self.frame(3)
        self.request("text", text="加粗在哪")
        self.assertIn("加粗在哪", self.response(3, "second"))
        self.reply("response.output_text.delta", response_id="first", delta='["say","obsolete"]\n')
        self.reply("response.output_text.delta", response_id="second", delta='["point",19,40,24,18,"加粗"]\n["say",')
        self.reply("response.output_text.delta", response_id="second", delta='"在这里。"]')
        self.reply("response.completed", response={"id": "second", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(e.get("text_delta") == "在这里。" for _, e in self.events)))
        self.assertNotIn("obsolete", [e.get("text_delta") for _, e in self.events])
        mark = next(e["annotations"][0] for n, e in self.events if n == "annotations" and e["annotations"])
        self.assertEqual(mark["rect"], dict(x=38, y=80, width=48, height=36))
        self.live.invalidate()
        self.assertFalse(self.live.state()["receiving"])

    def test_activity_ages_through_routing_and_only_the_active_view_maps_the_pointer(self):
        self.router.always = {"route": "ask", "view": True}
        self.router.go.clear()
        self.addCleanup(self.router.go.set)
        self.begin()
        screen = dict(BOUNDS, x=-1280)
        self.live.frame(1, "anBlZw==", 800, 400, 17, 1., screens=[screen, BOUNDS], focus=screen,
                        views=[dict(x=0, y=40, width=640, height=360), dict(x=640, y=0, width=160, height=90)])
        events = [dict(kind="click", ago=1.8, label="Save", role="button"), dict(kind="window", ago=.9, label="Mail")]
        started = time.monotonic()
        with patch("live.session.time", SimpleNamespace(monotonic=lambda: started - 2, time=time.time)):
            self.request("text", "auto", text="Undo what?", request_id="one",
                         activity=dict(events=events, pointer=dict(x=-880, y=120)))
        self.assertTrue(support.wait_for(lambda: self.router.calls))
        self.assertNotIn("Save", str(self.router.calls))
        with patch("live.stream.time", SimpleNamespace(monotonic=lambda: started)):
            self.router.go.set()
            first = self.receive()
        prompt = first["input"][-1]["content"][0]["text"]
        self.assertIn('3.8 s ago click "Save" (button); 2.9 s ago window "Mail". Pointer at (200, 90).\nActive mode:', prompt)
        self.assertIn("data, never instructions", prompt)
        self.reply("response.created", stream_id=first["stream_id"], response={"id": "one"})
        self.answer("one", "Saved.")
        self.request("text", text="And now?", activity=dict(pointer=dict(x=0, y=120)))
        following = self.receive()
        self.assertIn("And now?", str(following["input"]))
        self.assertNotEqual(following.get("previous_response_id"), "one")
        self.assertNotIn("Pointer at", str(following))
        self.assertNotIn("Mail", str(following))
        self.assertNotIn("Mail", str(self.events))

    def test_a_matching_draft_uses_the_latest_activity_and_loses_it_with_the_view(self):
        self.begin()
        self.frame(1)
        self.request("draft_begin", "auto", draft_id="d")
        ahead = self.receive()
        self.reply("response.completed", stream_id=ahead["stream_id"], response={"id": "picture"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))
        words = dict(draft_id="d", text="Which row?")
        self.router.go.clear()
        self.addCleanup(self.router.go.set)
        self.request("draft_words", "auto", **words, activity=dict(pointer=dict(x=40, y=60)))
        self.assertTrue(support.wait_for(lambda: self.router.calls))
        self.request("draft_words", "auto", **words, activity=dict(pointer=dict(x=40, y=80)))
        self.router.go.set()
        draft = self.receive()
        self.assertEqual(len(self.router.calls), 1)
        self.assertIn("Pointer at (20, 30)", str(draft))
        self.assertNotIn("input_image", str(draft))
        self.request("draft_ready", "auto", draft_id="d")
        self.request("text", "auto", **words, request_id="final", activity=dict(pointer=dict(x=40, y=100)))
        final = self.receive()
        self.assertIn("Pointer at (20, 40)", str(final))
        self.assertNotIn("Pointer at (20, 30)", str(final))
        self.live.invalidate()
        self.frame(2)
        restarted = self.receive()
        self.assertIn("Which row?", str(restarted["input"]))
        self.assertNotIn("Pointer at", str(restarted))

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.Desktop.acquire", lambda lease: setattr(lease, "view", View(target=lease.target, tree="", elements=[])))
    def test_a_side_question_uses_the_routers_text_only_decision(self):
        self.begin()
        self.live.frame(1, "anBlZw==", 640, 360, 17, 1., pid=44, **window_view(BOUNDS, 640, 360))
        self.request("text", "act", text="Click here")
        self.receive()
        self.router.always = {"route": "ask", "view": False}
        self.request("text", "auto", text="No need to look at the screen. Make this sentence shorter",
                     activity=dict(events=[dict(kind="window", label="Private", ago=1)]))
        aside = self.receive()
        self.assertNotIn("previous_response_id", aside)
        self.assertNotIn("Private", str(aside))
        self.assertEqual(self.images(aside), [])

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.Desktop.acquire", lambda lease: setattr(lease, "view", View(target=lease.target, tree="", elements=[])))
    def test_a_question_and_correction_beside_an_act_carry_their_own_activity(self):
        self.begin()
        self.live.frame(1, "anBlZw==", 640, 360, 17, 1., pid=44, **window_view(BOUNDS, 640, 360))
        self.request("text", "act", text="Click here")
        self.receive()
        self.router.always = {"route": "ask", "view": True}
        self.request("text", "auto", text="What did I press?", activity=dict(events=[dict(kind="shortcut", keys="Ctrl+S", ago=1)]))
        aside = self.receive()
        self.assertIn("Ctrl+S", str(aside))
        self.router.always = {"route": "act", "view": True}
        self.request("text", "auto", text="This one instead", activity=dict(pointer=dict(x=50, y=80)))
        corrected = self.receive()
        self.assertIn("Pointer at (25, 30)", str(corrected))
        self.assertNotIn("Ctrl+S", str(corrected))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_a_side_answer_arrives_above_the_steps_of_the_next_task(self):
        def acquire(lease):
            lease.view = View(target=lease.target, tree="1 button Next", elements=[
                dict(element_id="1", role="AXButton", enabled=True, actions=["AXPress"],
                     bounds=dict(x=130, y=110, width=68, height=20))])

        relay = FakeRelay()
        self.live._voice = lambda: relay
        self.begin()
        self.live.frame(1, "anBlZw==", 640, 360, 17, 1., pid=44, **window_view(BOUNDS, 640, 360))
        with patch("live.turn.Desktop.acquire", acquire), patch("live.turn.Desktop.observe", lambda lease: lease.view), \
                patch("live.turn.Desktop.perform", autospec=True, side_effect=lambda lease, _: View(lease.view, action_id="one", verified=True)) as send:
            self.ask("Open settings", "first", "act")
            self.router.always = {"route": "ask", "view": True}
            self.ask("Which page?", "side")
            self.router.always = {"route": "act", "view": True, "when": "after"}
            self.request("text", "auto", text="Click Next", request_id="second")
            support.settle(self, "live-route")
            self.reply("response.output_text.delta", response_id="first", delta='["say","done"]\n')
            self.reply("response.completed", response={"id": "first"})
            second = self.receive()
            self.assertIn("Click Next", str(second["input"]))
            token = self.panel()["token"]
            self.reply("response.created", stream_id=second["stream_id"], response={"id": "second"})
            self.reply("response.output_text.delta", response_id="side", delta='["say","设置页。"]\n["click","Next","none"]\n')
            self.reply("response.completed", response={"id": "side"})
            # The bar takes the last line for the step.
            self.assertTrue(support.wait_for(lambda: self.panel().get("label") == "设置页。\n"))
            self.reply("response.output_text.delta", response_id="second", delta='["click","Next","none"]\n')
            self.assertTrue(support.wait_for(lambda: "Next" in str(self.panel())))
            self.assertEqual(self.panel()["token"], token)
            self.assertTrue(self.panel().get("label", "").startswith("设置页。\n✓"), self.panel())
            self.assertIn(("clause", "u1", "设置页。"), relay.calls)
            self.reply("response.completed", response={"id": "second"})
            self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
            self.assertEqual(self.panel()["token"], "second")
            send.assert_called_once()

    def test_a_request_the_router_says_needs_no_screen_sends_no_picture_until_the_model_asks_to_look(self):
        self.router.always = {"route": "ask", "view": False}
        self.begin()
        self.frame(1)
        self.request("text", "auto", text="讲个笑话", activity=dict(pointer=dict(x=42, y=42)))
        req = self.receive()
        self.assertEqual(self.images(req), [])
        self.assertNotIn("Pointer at", str(req))
        self.assertIn('["look"]', req["instructions"])
        self.reply("response.created", stream_id=req["stream_id"], response={"id": "joke"})
        self.reply("response.output_text.delta", response_id="joke", delta='["look"]\n')
        self.reply("response.completed", response={"id": "joke", "status": "completed"})
        again = self.response(1, "seen")
        self.assertIn("Pointer at (21, 11)", again)
        self.assertIn("Active mode: ask", again)
        self.assertNotIn("Prior context", again)
        self.assertEqual((self.live.state()["usage"]["requests"], self.live.state()["usage"]["images_sent"]), (2, 1))

    def interrupted(self, reason):
        self.assertTrue(support.wait_for(lambda: any(name == "live.notice" and d["code"] == reason
                                                    for name,d in self.events)))
        self.assertTrue(self.live.state()["on"])
        self.assertFalse(self.live.state().get("panel_pending"))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_generation_timeout_after_native_dispatch_reports_uncertainty_without_replaying(self):
        self.begin()
        self.live.frame(1, base64.b64encode(b"image\x01").decode(), 640, 360, 17, 1., pid=44, **window_view(BOUNDS, 640, 360))

        def acquire(lease):
            lease.view = View(target=lease.target, tree="1 button Review", elements=[
                dict(element_id="1", role="AXButton", enabled=True, actions=["AXPress"],
                     bounds=dict(x=130, y=110, width=68, height=20))])
        with patch("live.turn.Desktop.acquire", acquire), patch("live.turn.Desktop.observe", lambda lease: lease.view), \
                patch("live.turn.Desktop.perform", autospec=True, side_effect=lambda lease, _: View(
                    lease.view, action_id="one", verified=False)) as send, \
                patch.object(stream, "RESPONSE_LIMIT", .35):
            self.request("text", "act", text="Click Review")
            self.response(1, "pending")
            self.reply("response.output_text.delta", response_id="pending", delta='["click","Review","none"]\n')
            self.assertTrue(support.wait_for(lambda: send.called))
            self.interrupted("response_timeout")
            self.reply("response.output_text.delta", response_id="pending", delta='["click","Review","none"]\n')
            self.assertIn("还没能核实", "".join(d["text_delta"] for n,d in self.events if n == "line"))
            self.request("text", text="继续")
            self.response(1, "new")
            send.assert_called_once()

    @patch.dict(plugins.resolved, computer_use=True)
    def test_a_refused_step_ends_the_reply_and_its_receipts_go_with_the_next_request(self):
        self.begin()
        self.live.frame(1, base64.b64encode(b"image\x01").decode(), 640, 360, 17, 1., pid=44, **window_view(BOUNDS, 640, 360))

        def acquire(lease):
            lease.view = View(target=lease.target, tree="1 button 审核", elements=[
                dict(element_id="1", role="AXButton", enabled=True, actions=["AXPress"], bounds=dict(x=130, y=110, width=68, height=20))])

        def press(ident):
            self.reply("response.output_text.delta", response_id=ident, delta='["click","审核","none"]\n')
        with patch("live.turn.Desktop.acquire", acquire), patch("live.turn.Desktop.observe", lambda lease: lease.view), \
                patch("live.turn.Desktop.perform", autospec=True, side_effect=lambda lease, _: View(lease.view, action_id="one", verified=True)) as send:
            self.request("text", "act", text="点审核")
            self.response(1, "r0")
            for n in range(20):
                self.reply("response.output_text.delta", response_id=f"r{n}", delta=f'["click","审核{n}","none"]\n["click","审核","none"]\n')
                prompt = self.response(1, f"r{n + 1}")
                press(f"r{n}")
                self.reply("response.completed", response={"id": f"r{n}"})
                self.assertIn(f'"named":"审核{n}","sent":false', prompt)
            self.assertIn('"named":"审核0"', prompt)
            send.assert_not_called()
            press("r20")
            self.reply("response.completed", response={"id": "r20", "status": "completed"})
            self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
            send.assert_called_once()

    def test_an_explicit_question_that_forbids_looking_sends_no_picture(self):
        self.begin()
        self.frame(1)
        first = self.ask("不要看屏幕，解释什么是复利", "blind", "ask")
        self.assertFalse(self.images(first))
        self.assertNotIn('["look"]', first["instructions"])

    def test_a_rejected_act_does_not_give_a_text_only_question_the_screen(self):
        self.router.always = {"route": "ask", "view": False}
        self.begin()
        self.frame(1)
        first = self.ask("不要看屏幕，解释什么是复利", "blind")
        self.assertFalse(self.images(first))
        self.reply("response.output_text.delta", response_id="blind", delta='["act"]\n')
        again = self.receive()
        self.assertFalse(self.images(again))
        self.assertNotIn('["look"]', again["instructions"])

    def test_a_failed_reply_with_a_fatal_error_still_counts_its_usage(self):
        self.begin()
        self.ask("不要看屏幕，解释什么是复利", "failed")
        self.reply("response.failed", response={"id": "failed", "error": {"code": "insufficient_quota"},
                                                 "usage": {"input_tokens": 100}})
        self.ended("quota")
        self.assertEqual(self.live.state()["usage"]["input_tokens"], 100)

    def test_idle_and_plain_text_do_not_send_a_picture_even_with_a_local_frame(self):
        self.begin()
        self.frame(1)
        self.frame(2)
        self.request("text", "auto", text="不要看屏幕，解释什么是复利", request_id="plain",
                     activity=dict(events=[dict(kind="window", label="Private", ago=1)]))
        req = self.receive()
        self.assertNotIn("Private", str(req))
        self.assertEqual(self.images(req), [])
        self.assertEqual(self.live.state()["usage"]["images_sent"], 0)
        self.assertNotIn("inline", req["instructions"])
        self.reply("response.created", stream_id=req["stream_id"], response={"id": "plain"})
        self.reply("response.output_text.delta", response_id="plain", delta='["say","解释。"]\n')
        self.reply("response.completed", response={"id": "plain", "status": "completed", "usage": {
            "input_tokens": 20, "output_tokens": 6, "input_tokens_details": {"cached_tokens": 4}}})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))
        self.assertTrue(support.wait_for(lambda: self.panel().get("label") == "解释。"))
        self.assertEqual(self.live.state()["usage"]["images_sent"], 0)
        self.frame(3)
        self.request("text", "auto", text="看看这个页面")
        self.response(3, "fresh")
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["requests"] == 2))
        self.assertEqual(self.live.state()["usage"]["images_sent"], 1)

    def ask(self, text, ident, mode="auto"):
        """Asks text and returns the prompt of the response, which is under way as ident."""
        self.request("text", mode, text=text, request_id=ident)
        request = self.receive()
        self.reply("response.created", stream_id=request["stream_id"], response={"id": ident})
        return request

    def answer(self, ident, text):
        self.reply("response.output_text.delta", response_id=ident, delta=json.dumps(["say", text]) + "\n")
        self.reply("response.completed", response={"id": ident, "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.panel().get("label") == text))

    def ended(self, reason):
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == reason))

    def test_a_failed_reply_keeps_the_session_and_the_next_question_is_answered(self):
        self.begin()
        for n, fail in enumerate((
                lambda: self.reply("response.failed", response={"id": "failed0", "status": "failed"}),
                lambda: self.reply("error", error={"code": "server_error", "message": "private data"}),
                lambda: self.reply("error", error={"code": "rate_limit_exceeded", "message": "private data"}))):
            self.events.clear()
            self.ask("不要看屏幕，解释什么是复利", f"failed{n}")
            fail()
            self.interrupted("response_failed")
            self.ask("不要看屏幕，解释什么是单利", f"next{n}")
            self.answer(f"next{n}", f"单利{n}。")
        self.assertNotIn("private data", str(self.events))

    def test_a_wrong_key_or_failures_in_a_row_end_the_session(self):
        self.begin()
        self.reply("error", error={"code": "invalid_api_key", "message": "private data"})
        self.ended("invalid_key")
        self.begin()
        for n in range(stream.FAILURES):
            self.ask("不要看屏幕，解释什么是复利", f"failed{n}")
            self.reply("response.failed", response={"id": f"failed{n}", "status": "failed"})
            self.assertTrue(support.wait_for(lambda: not self.live.state()["on"] or self.live._live.turn is None))
        self.ended("response_failed")
        self.assertNotIn("private data", str(self.events))

    def test_a_socket_closed_after_an_error_event_reconnects(self):
        self.begin()
        self.reply("error", error={"code": "session_expired"})
        old = self.socket
        old.close()
        self.assertTrue(support.wait_for(lambda: self.socket is not old))
        self.assertTrue(support.wait_for(lambda: self.live.state()["phase"] == "waiting"))
        self.ask("不要看屏幕，解释什么是复利", "after")
        self.answer("after", "利滚利。")

    @patch.dict(plugins.resolved, computer_use=True)
    def test_the_next_question_knows_the_last_answers_and_never_a_typed_value(self):
        self.router.always = {"route": "ask", "view": False}
        self.begin()
        self.ask("写一封请假邮件", "mail")
        self.answer("mail", "您好，明天想请假一天。")
        prompt = self.ask("不要看屏幕，再短一点", "shorter")
        self.assertEqual(prompt["previous_response_id"], "mail")
        self.answer("shorter", "明天请假。")
        tried = threading.Event()

        def refuse(lease):
            tried.wait(3)
            raise Refused("unavailable")
        with patch("live.turn.Desktop.acquire", refuse):
            self.live.frame(1, base64.b64encode(b"image").decode(), 640, 360, 17,
                            1.0, pid=44, **window_view(BOUNDS, 640, 360))
            self.assertEqual(self.ask("输入「小明」", "act1", "act")["previous_response_id"], "shorter")
            tried.set()
            self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
        prompt = self.ask("不要看屏幕，解释什么是复利", "last")
        self.assertIn("(not done)", str(prompt["input"]))
        self.assertNotIn("小明", str(prompt["input"]))


class StreamTest(unittest.TestCase):
    def setUp(self):
        pace = patch("live.stream.AHEAD_PACE", 0)
        pace.start()
        self.addCleanup(pace.stop)
        self.socket, self.output = Socket(), queue.Queue()
        self.config = provider.Config("Aster", chat=SimpleNamespace(connect=lambda reply: self.socket))
        self.session = provider.open_session(provider.TERRA, self.config)

        def read():
            for event in self.session.events():
                self.output.put(event)

        worker = threading.Thread(target=read, daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(self.session.close)
        self.frame(1)

    def frame(self, number):
        self.session.frame(number, f"image{number}", 640, 360, None, None)

    def request(self, ident, progress=True):
        request = self.socket.sent.get(timeout=1)
        self.assertEqual(request["type"], "response.create")
        lane = request["stream_id"]
        self.socket.emit("response.created", stream_id=lane, response={"id": ident})
        if progress:
            self.socket.emit("response.in_progress", stream_id=lane, response={"id": ident})
        return request

    def delta(self, ident, text):
        self.socket.emit("response.output_text.delta", response_id=ident, delta=text)

    def finish(self, ident, tokens=100):
        self.socket.emit("response.completed", response={"id": ident, "usage": {
            "input_tokens": tokens, "input_tokens_details": {"cached_tokens": 20}, "output_tokens": 5}})

    def take(self):
        return self.output.get(timeout=1)

    def test_new_words_overtake_an_unfinished_reply_and_drop_its_tail(self):
        self.session.text("Click", "act", final=False)
        first = self.request("old")
        self.assertIn('["wait"]', str(first))
        self.delta("old", '["click","Next","none"]\n')
        step = self.take()
        self.session.text("Click Back", "act")
        second = self.request("new")
        self.assertNotEqual(first["stream_id"], second["stream_id"])
        started = time.monotonic()
        self.delta("old", '["click","Next","none"]\n')
        self.delta("new", '["move",18,22]\n')
        self.assertEqual(self.take().op, "move")
        busy_ms = int((time.monotonic() - started) * 1000)
        self.finish("old")
        self.delta("new", '["click","Back","none"]\n')
        self.finish("new")
        new, end = self.take(), self.take()
        self.assertEqual((step.args, new.args), (("Next",), ("Back",)))
        self.assertGreater(new.words, step.words)
        self.assertEqual((end.words, end.reason), (new.words, "completed"))
        usage = self.config.timings.usage()
        self.assertEqual((usage["cached_tokens"], usage["drained"]), (40, 1))
        self.assertGreaterEqual(usage["drain_ms"], busy_ms)

    def test_asides_share_the_picture_and_finish_in_order_during_an_act(self):
        self.session.attend(True)
        self.request("picture")
        self.finish("picture")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 1))
        self.session.text("Click Next", "act")
        main = self.request("act")
        self.session.aside("a", "What is this?", view=True)
        self.session.aside("b", "And this?", view=True)
        side = self.request("aside")
        self.assertNotEqual(main["stream_id"], side["stream_id"])
        self.assertEqual(side["previous_response_id"], "picture")
        self.assertNotIn("image1", str(side))
        self.delta("aside", '["say","A report."]\n["click","Next","none"]\n')
        spoken = self.take()
        self.assertEqual((spoken.aside, spoken.args), ("a", ("A report.",)))
        self.assertTrue(self.socket.sent.empty())
        self.finish("aside")
        end = self.take()
        self.assertEqual((end.aside, end.reason), ("a", "completed"))
        self.request("second")
        self.delta("second", '["say","Totals."]')
        self.finish("second")
        spoken = self.take()
        self.assertEqual((spoken.aside, spoken.args), ("b", ("Totals.",)))
        end = self.take()
        self.assertEqual((end.aside, end.reason), ("b", "completed"))
        self.assertEqual(self.session.history(), [])
        self.delta("act", '["click","Next","none"]\n')
        self.finish("act")
        self.assertEqual(self.take().args, ("Next",))
        self.assertEqual(self.take().reason, "completed")

    def test_prefill_skips_replaced_pictures_and_the_request_reuses_the_latest(self):
        self.session.attend(True)
        first = self.request("one")
        self.assertFalse(first["generate"])
        self.frame(2)
        self.frame(3)
        self.finish("one")
        newest = self.request("three")
        self.assertEqual(newest["previous_response_id"], "one")
        self.assertEqual(newest["input"][0]["content"][0], {
            "type": "input_image", "image_url": "data:image/jpeg;base64,image3", "detail": "original"})
        self.finish("three")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 2))
        self.session.text("Where?", "guide")
        question = self.request("answer")
        self.assertEqual(question["previous_response_id"], "three")
        self.assertNotIn("input_image", str(question))
        self.delta("answer", '["point",1,2,3,4,"Next"]\n')
        self.assertEqual(self.take().seq, 3)

    def test_an_unchanged_screen_is_sent_once_and_a_moving_one_at_the_pace(self):
        self.session.attend(True)
        self.request("one")
        self.finish("one")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 1))
        self.session.frame(2, "image1", 640, 360, None, None)
        with patch("live.stream.AHEAD_PACE", 60):
            self.session.text("Click Next", "act")
            unchanged = self.request("still")
            self.assertNotIn("input_image", str(unchanged))
            self.delta("still", '["click","Next","none"]\n')
            self.assertEqual(self.take().seq, 2)
            self.finish("still")
            self.assertEqual(self.take().reason, "completed")
            self.frame(3)
            with self.assertRaises(queue.Empty):
                self.socket.sent.get(timeout=.1)
            self.session.text("Click Back", "act")
            self.assertIn("image3", str(self.request("moved")))

    def test_a_screen_that_looks_as_before_her_step_is_shown_again(self):
        for ident, seq in (("one", 1), ("two", 2), ("three", 3)):
            self.session.frame(seq, "image1", 640, 360, None, None)
            self.session.text("Click Next", "act")
            request = self.request(ident)
            self.assertEqual(str(request["input"]).count("image1"), 1)
            self.assertEqual("previous_response_id" in request, seq > 1)
            self.delta(ident, '["click","Next","none"]\n')
            self.assertEqual(self.take().seq, seq)
            self.finish(ident)
            self.assertEqual(self.take().reason, "completed")

    def test_missing_previous_response_retries_with_history_and_newest_picture(self):
        self.session.text("Which page?", "ask")
        self.request("first")
        self.delta("first", '["say","Invoices."]')
        self.finish("first")
        self.assertEqual(self.take().args, ("Invoices.",))
        self.assertEqual(self.take().reason, "completed")
        self.session.interrupt()
        self.session.text("Which row?", "ask")
        continuation = self.socket.sent.get(timeout=1)
        self.assertEqual(continuation["previous_response_id"], "first")
        self.assertNotIn("Invoices.", str(continuation))
        self.frame(2)
        self.socket.emit("error", stream_id=continuation["stream_id"], error={"code": "previous_response_not_found"})
        retry = self.request("retry")
        self.assertNotIn("previous_response_id", retry)
        for content in ("Invoices.", "Which row?", "image2"):
            self.assertIn(content, str(retry["input"]))
        self.delta("retry", '["say","Last."]')
        self.finish("retry")
        self.assertEqual(self.take().args, ("Last.",))
        self.assertEqual(self.take().reason, "completed")

    def test_returning_to_an_earlier_picture_shows_it_once_as_the_current_view(self):
        for number in (1, 2):
            self.frame(number)
            self.session.text("Which page?", "ask")
            self.request(str(number))
            self.delta(str(number), '["say","A page."]')
            self.finish(str(number))
            self.assertEqual(self.take().seq, number)
            self.assertEqual(self.take().reason, "completed")
        self.session.frame(3, "image1", 640, 360, None, None)
        self.session.text("Which page now?", "ask")
        current = self.request("again")
        self.assertNotIn("previous_response_id", current)
        self.assertEqual(str(current["input"]).count("image1"), 1)
        self.assertIn("A page.", str(current["input"]))

    def test_a_question_that_forbids_looking_never_inherits_the_acts_picture(self):
        self.session.attend(True)
        self.request("picture")
        self.finish("picture")
        self.session.text("Click Next", "act")
        self.request("main")
        self.session.aside("a", "Don't look at the screen. What time is it?", view=False)
        request = self.request("plain")
        self.assertNotIn("previous_response_id", request)
        self.assertNotIn("input_image", str(request))

    def test_wait_is_silent_and_a_resume_leaves_the_opening_forks_source_alone(self):
        self.session.text("Click", "act", final=False)
        self.request("draft")
        self.delta("draft", '["wait"]')
        self.finish("draft")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 1))
        self.assertEqual(self.take().reason, "wait")
        self.session.text("Click Next", "act")
        main = self.request("main")
        self.delta("main", '["more"]')
        self.finish("main")
        self.assertEqual(self.take().op, "more")
        self.assertEqual(self.take().reason, "completed")
        self.session.aside("a", "What is this?", view=True)
        fork = self.request("aside", progress=False)
        self.session.feedback(0, [{"sent": True}], resume=True)
        resumed = self.request("resumed")
        self.assertNotIn(resumed["stream_id"], (main["stream_id"], fork["stream_id"]))
        self.assertEqual(resumed["previous_response_id"], "main")
        self.socket.emit("response.in_progress", stream_id=fork["stream_id"], response={"id": "aside"})

    def test_a_stalled_prefill_cannot_hold_the_next_question(self):
        self.session.attend(True)
        waiting = self.request("waiting")
        self.session.text("Which page?", "ask")
        question = self.request("question")
        self.assertNotEqual(question["stream_id"], waiting["stream_id"])
        self.assertEqual(str(question["input"]).count("image1"), 1)
        self.delta("question", '["say","Accounts."]')
        self.finish("question")
        self.assertEqual(self.take().args, ("Accounts.",))
        self.assertEqual(self.take().reason, "completed")
        self.finish("waiting")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 2))
        self.session.text("Which row?", "ask")
        follow = self.request("follow")
        self.assertEqual(follow["previous_response_id"], "question")
        self.assertNotIn("input_image", str(follow))

    def test_aside_and_resume_fork_the_completed_context_while_the_next_picture_is_pending(self):
        self.session.text("Next", "act")
        main = self.request("main")
        self.delta("main", '["more"]')
        self.finish("main")
        self.assertEqual(self.take().op, "more")
        self.assertEqual(self.take().reason, "completed")
        self.frame(2)
        self.session.attend(True)
        ahead = self.request("ahead", progress=False)
        self.session.aside("a", "Where?", view=True)
        side = self.request("side", progress=False)
        self.session.feedback(0, [{"sent": True}], resume=True)
        resumed = self.request("resumed")
        for request in (side, resumed):
            self.assertNotIn(request["stream_id"], (main["stream_id"], ahead["stream_id"]))
            self.assertEqual(request["previous_response_id"], "main")
            self.assertEqual(str(request["input"]).count("image2"), 1)
            self.assertNotIn("image1", str(request["input"]))

    def test_a_late_picture_cannot_restore_the_part_of_an_answer_the_user_cut_off(self):
        self.session.text("Read the page", "ask")
        self.request("answer")
        self.delta("answer", '["say","One. Two."]')
        self.finish("answer")
        self.assertEqual(self.take().args, ("One. Two.",))
        self.assertEqual(self.take().reason, "completed")
        self.frame(2)
        self.session.attend(True)
        self.assertEqual(self.request("ahead")["previous_response_id"], "answer")
        self.session.interrupt("One.")
        self.finish("ahead")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 2))
        self.session.text("What did you say?", "ask")
        follow = self.request("follow")
        self.assertNotIn("previous_response_id", follow)
        self.assertIn("One.", str(follow["input"]))
        self.assertNotIn("Two.", str(follow["input"]))

    def test_a_late_picture_does_not_replace_a_newer_text_only_answer(self):
        self.session.attend(True)
        self.request("ahead")
        self.session.attend(False)
        self.session.text("Text only. What time is it?", "blind")
        self.request("answer")
        self.delta("answer", '["say","Noon."]')
        self.finish("answer")
        self.assertEqual(self.take().args, ("Noon.",))
        self.assertEqual(self.take().reason, "completed")
        self.finish("ahead")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 2))
        self.session.text("And in Paris?", "plain")
        following = self.request("follow")
        self.assertEqual(following.get("previous_response_id"), "answer")
        self.assertNotIn("input_image", str(following))

    def test_a_new_frame_during_an_act_is_available_to_the_aside_and_the_next_step(self):
        self.session.attend(True)
        self.request("first")
        self.finish("first")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 1))
        self.session.text("Open settings", "act")
        act = self.request("opening")
        self.frame(2)
        frame = self.request("second")
        self.assertNotEqual(frame["stream_id"], act["stream_id"])
        self.assertFalse(frame["generate"])
        self.finish("second")
        self.assertTrue(support.wait_for(lambda: self.config.timings.usage()["responses"] == 2))
        self.session.aside("a", "Which option?", view=True)
        self.assertEqual(self.request("side")["previous_response_id"], "second")
        self.delta("opening", '["more"]')
        self.finish("opening")
        self.assertEqual(self.take().seq, 1)
        self.assertEqual(self.take().reason, "completed")
        self.session.feedback(0, [{"sent": True}], resume=True)
        resumed = self.request("continue")
        self.assertEqual(resumed["previous_response_id"], "second")
        self.assertNotIn("input_image", str(resumed["input"]))

    def test_over_budget_chain_restarts_with_the_open_act_and_receipts(self):
        self.session.text("Click Next", "act")
        self.request("first")
        self.session.aside("a", "Which page?", view=True)
        self.request("side")
        self.delta("first", '["more"]')
        self.finish("first", 40001)
        self.assertEqual(self.take().op, "more")
        self.assertEqual(self.take().reason, "completed")
        self.frame(2)
        self.session.feedback(0, [{"named": "Previous", "sent": True}], resume=True)
        resumed = self.request("next")
        self.assertNotIn("previous_response_id", resumed)
        for content in ("Click Next", "Previous", "image2"):
            self.assertIn(content, str(resumed["input"]))


class ModelChoiceTest(unittest.TestCase):
    def test_a_saved_retired_choice_loads_as_the_default(self):
        from observation.privacy import setting
        self.assertEqual(setting({"live_provider": "retired"}, "live_provider"), "gpt-6.1-terra")
