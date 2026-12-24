"""A real local WebSocket peer. No credentials, actual screen, or external request."""
import base64
import json
from pathlib import Path
import queue
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from brain.egress import EgressPolicy
from brain.language import ReplyLanguage
from daemon.agentd_server import AgentdServer
from infra import plugins
from live import provider, realtime
from live.desktop import Refused, View
from live.lookup import _ANSWER
from live.session import LiveSessions
from test_live_session import FakeRouter, arm, opens, window_view
from character.guide import Guide
from websockets.sync.server import serve

BOUNDS = dict(x=0, y=20, width=1280, height=720)


class LiveWireTest(unittest.TestCase):
    def setUp(self):
        self.inbox = queue.Queue()
        self.events = []
        self.socket = None
        self.router = FakeRouter()
        self.live = LiveSessions(Guide(self.emit), self.emit, lambda: False,
                                 lambda: provider.REALTIME, lambda: "zh-Hans", lambda: None,
                                 api_key=lambda: "offline_test", character=lambda: "Aster",
                                 router=lambda key: self.router)
        server = serve(self.peer, "127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        self.addCleanup(self.live.stop)
        url = f"ws://127.0.0.1:{server.socket.getsockname()[1]}/"
        url_patch = patch.object(realtime, "URL", url)
        url_patch.start()
        self.addCleanup(url_patch.stop)

    def emit(self, name, event):
        self.events.append((name, event))
        arm(self.live, name, event)

    def peer(self, sock):
        self.socket = sock
        self.reply("session.created")
        for raw in sock:
            event = json.loads(raw)
            self.inbox.put(event)
            if event["type"] == "session.update":
                self.reply("session.updated")

    def reply(self, kind, **fields):
        self.socket.send(json.dumps({"type": kind, **fields}))

    def receive(self, kind):
        msg = self.inbox.get(timeout=3)
        self.assertEqual(msg["type"], kind)
        return msg

    def begin(self):
        self.assertEqual(self.live.start()[0], 200)
        session = self.receive("session.update")["session"]
        self.assertIn("Aster", session["instructions"])
        self.assertEqual(session["output_modalities"], ["text"])
        self.assertEqual(self.socket.request.headers["Authorization"], "Bearer offline_test")

    def request(self, phase, mode="ask", **fields):
        status, _ = self.live.input({"phase": phase, "mode": mode, "session_id": self.live.state()["session_id"],
                                     **fields}, None)
        self.assertEqual(status, 200)

    def frame(self, seq):
        self.assertTrue(self.live.frame(seq, base64.b64encode(b"image" + bytes([seq])).decode(), 640, 360, 17,
            1.0, **window_view(BOUNDS, 640, 360))[1]["taken"])

    def images(self, request):
        images = [item for item in request["input"] if item["type"] == "message"]
        return [base64.b64decode(content["image_url"].split(",")[1]) for item in images
                for content in item["content"] if content["type"] == "input_image"]

    def response(self, seq, ident):
        request = self.receive("response.create")["response"]
        self.assertEqual(self.images(request), [b"image" + bytes([seq])])
        self.reply("response.created", response={"id": ident, "metadata": request["metadata"]})
        return request["input"][-1]["content"][0]["text"]

    def test_every_instruction_asks_for_the_language_the_reply_setting_names(self):
        support.enable_plugins(self)
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            server = AgentdServer(("127.0.0.1", 48810), "hook", support.UI, events_token="events")
        self.addCleanup(server.server_close)
        for setting, named in (("ja", "Answer briefly in Japanese."), ("auto", "Answer briefly in the user's language.")):
            server.character_agent = SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: {"reply_language": setting}), tools=watched().tools,
                                                     reply_language=ReplyLanguage(), server=server, close=lambda: None)
            self.live = server._live_sessions()
            self.live._provider, self.live._api_key = lambda: provider.REALTIME, lambda: "offline_test"
            self.live._router, self.live._publish = lambda key: self.router, self.emit
            self.router.always = {"route": "ask", "view": False}
            with self.subTest(setting=setting):
                self.assertEqual(self.live.start()[0], 200)
                self.request("text", "auto", text="讲个笑话")
                opened = self.receive("session.update")["session"]["instructions"]
                for told in (opened, self.receive("response.create")["response"]["instructions"], opened + _ANSWER):
                    self.assertIn(named, told)
                    self.assertNotRegex(told.replace(named, ""), r"user['’]s\s+language")
            self.live.stop()

    def test_a_request_that_refuses_the_internet_or_needs_a_guide_or_the_page_is_not_looked_up(self):
        from live.lookup import requested
        for text in ("What's the weather today? no internet", "今天天气怎么样，别联网", "weather now, no web search",
                     "Don’t look it up online, what is the weather in Paris?", "How do I check the weather?", "What is a weather station?", "What is the weather on this page?"):
            self.assertFalse(requested(text, EgressPolicy()), text)
        self.assertTrue(requested("What's the weather in Paris today?", EgressPolicy()))

    def test_the_masking_switch_rules_whether_a_request_with_a_secret_is_looked_up(self):
        from live.lookup import requested
        text = "What's the weather today? sk-ABCDEFGHIJKLMNOPQRSTUV"
        masks, passes = EgressPolicy(), EgressPolicy(redact=False)
        self.assertEqual((requested(text, masks), requested(text, passes)), (False, True))
        self.assertEqual((sum(masks.redactions.values()), sum(passes.redactions.values())), (1, 0))

    def choose(self, ident, line):
        request = self.receive("response.create")["response"]
        self.assertEqual([i["type"] for i in request["input"]], ["message"])
        self.reply("response.created", response={"id": ident, "metadata": request["metadata"]})
        self.reply("response.output_text.delta", response_id=ident, delta=line + "\n")
        self.reply("response.done", response={"id": ident, "status": "completed"})
        return request["input"][0]["content"][0]["text"]

    def panel(self):
        return self.live.input(dict(phase="panel", mode="ask", session_id=self.live.state()["session_id"]), None)[1]

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_result_text_cannot_open_another_app_or_commit_a_click(self, launch):
        self.begin()
        self.request("text", "auto", text="北京天气", request_id="test")
        self.choose("choose", '["tool","browser"]' + '\n' + '["click","Continue"]')
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        launch.assert_not_called()
        self.assertNotIn("review", [d.get("code") for e, d in self.events])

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
        req = self.receive("response.create")["response"]
        self.assertEqual([item["type"] for item in req["input"]], ["message"])
        self.assertIn("示例工具", req["input"][0]["content"][0]["text"])
        self.reply("response.created", response={"id": "web", "metadata": req["metadata"]})
        self.reply("response.output_text.delta", response_id="web", delta='["site","tool.example.org"]\n')
        self.reply("response.done", response={"id": "web", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("https://tool.example.org/", website=True)
        self.assertTrue(any(label and "tool.example.org" in label and "未核实" in label for label in named), named)
        self.assertNotIn("tool.example.org", str(self.events))
        self.assertNotIn("review", [d.get("code") for _, d in self.events])

    def test_frames_stay_local_during_generation_until_the_next_request(self):
        self.begin()
        self.frame(1)
        self.request("text", text="看看这个")
        self.response(1, "first")
        self.reply("response.output_text.delta", response_id="first", delta='["say","看到了"]\n')
        self.assertTrue(support.wait_for(lambda: any(n == "line" for n, _ in self.events)))
        self.frame(2)
        self.frame(3)
        self.assertTrue(self.inbox.empty())
        self.request("text", text="加粗在哪")
        self.assertEqual(self.receive("response.cancel")["response_id"], "first")
        self.assertIn("加粗在哪", self.response(3, "second"))
        self.reply("response.output_text.delta", response_id="first", delta='["say","obsolete"]\n')
        self.reply("response.output_text.delta", response_id="second", delta='["point",19,40,24,18,"加粗"]\n["say",')
        self.reply("response.output_text.delta", response_id="second", delta='"在这里。"]')
        self.reply("response.done", response={"id": "second", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(e.get("text_delta") == "在这里。" for _, e in self.events)))
        self.assertNotIn("obsolete", [e.get("text_delta") for _, e in self.events])
        mark = next(e["annotations"][0] for n, e in self.events if n == "annotations" and e["annotations"])
        self.assertEqual(mark["rect"], dict(x=38, y=80, width=48, height=36))
        self.live.invalidate()
        self.assertFalse(self.live.state()["receiving"])

    def test_a_request_the_router_says_needs_no_screen_sends_no_picture_until_the_model_asks_to_look(self):
        self.router.always = {"route": "ask", "view": False}
        self.begin()
        self.frame(1)
        self.request("text", "auto", text="讲个笑话")
        req = self.receive("response.create")["response"]
        self.assertEqual(self.images(req), [])
        self.assertIn('["look"]', req["instructions"])
        self.reply("response.created", response={"id": "joke", "metadata": req["metadata"]})
        self.reply("response.output_text.delta", response_id="joke", delta='["look"]\n')
        self.reply("response.done", response={"id": "joke", "status": "completed"})
        again = self.response(1, "seen")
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
                patch.object(realtime, "RESPONSE_LIMIT", .35):
            self.request("text", "act", text="Click Review")
            self.response(1, "pending")
            self.reply("response.output_text.delta", response_id="pending", delta='["click","Review"]\n')
            self.assertTrue(support.wait_for(lambda: send.called))
            self.interrupted("response_timeout")
            self.assertEqual(self.receive("response.cancel")["response_id"], "pending")
            self.reply("response.output_text.delta", response_id="pending", delta='["click","Review"]\n')
            self.assertIn("还没能核实", "".join(d["text_delta"] for n,d in self.events if n == "line"))
            self.request("text", text="继续")
            self.response(1, "new")
            send.assert_called_once()

    def test_idle_and_plain_text_do_not_send_a_picture_even_with_a_local_frame(self):
        self.begin()
        self.frame(1)
        self.frame(2)
        self.request("text", "auto", text="不要看屏幕，解释什么是复利", request_id="plain")
        req = self.receive("response.create")["response"]
        self.assertEqual(self.images(req), [])
        self.assertEqual(self.live.state()["usage"]["images_sent"], 0)
        self.assertNotIn("inline", req["instructions"])
        self.reply("response.created", response={"id": "plain", "metadata": req["metadata"]})
        self.reply("response.output_text.delta", response_id="plain", delta='["say","解释。"]\n')
        self.reply("response.done", response={"id": "plain", "status": "completed", "usage": {
            "input_tokens": 20, "output_tokens": 6, "input_token_details": {"cached_tokens": 4}}})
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
        request = self.receive("response.create")["response"]
        self.reply("response.created", response={"id": ident, "metadata": request["metadata"]})
        return request["input"][-1]["content"][0]["text"]

    def answer(self, ident, text):
        self.reply("response.output_text.delta", response_id=ident, delta=json.dumps(["say", text]) + "\n")
        self.reply("response.done", response={"id": ident, "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.panel().get("label") == text))

    def ended(self, reason):
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == reason))

    def test_a_failed_reply_keeps_the_session_and_the_next_question_is_answered(self):
        self.begin()
        for n, fail in enumerate((
                lambda: self.reply("response.done", response={"id": "failed0", "status": "failed"}),
                lambda: self.reply("error", error={"code": "server_error", "message": "private data"}),
                lambda: self.reply("error", error={"code": "rate_limit_exceeded", "message": "private data"}))):
            self.events.clear()
            self.ask("不要看屏幕，解释什么是复利", f"failed{n}")
            fail()
            self.interrupted("response_failed")
            if n:
                self.receive("response.cancel")
            self.ask("不要看屏幕，解释什么是单利", f"next{n}")
            self.answer(f"next{n}", f"单利{n}。")
        self.assertNotIn("private data", str(self.events))

    def test_a_wrong_key_or_failures_in_a_row_end_the_session(self):
        self.begin()
        self.reply("error", error={"code": "invalid_api_key", "message": "private data"})
        self.ended("invalid_key")
        self.begin()
        for n in range(realtime.FAILURES):
            self.ask("不要看屏幕，解释什么是复利", f"failed{n}")
            self.reply("response.done", response={"id": f"failed{n}", "status": "failed"})
            self.assertTrue(support.wait_for(lambda: not self.live.state()["on"] or self.live._live.turn is None))
        self.ended("response_failed")
        self.assertNotIn("private data", str(self.events))

    def test_a_socket_closed_after_an_error_event_reconnects(self):
        self.begin()
        self.reply("error", error={"code": "session_expired"})
        self.socket.close()
        self.receive("session.update")
        self.assertTrue(support.wait_for(lambda: self.live.state()["phase"] == "waiting"))
        self.ask("不要看屏幕，解释什么是复利", "after")
        self.answer("after", "利滚利。")

    @patch.dict(plugins.resolved, computer_use=True)
    def test_the_next_question_knows_the_last_answers_and_never_a_typed_value(self):
        self.begin()
        self.ask("写一封请假邮件", "mail")
        self.answer("mail", "您好，明天想请假一天。")
        prompt = self.ask("不要看屏幕，再短一点", "shorter")
        self.assertIn("写一封请假邮件", prompt)
        self.assertIn("您好，明天想请假一天。", prompt)
        self.answer("shorter", "明天请假。")
        tried = threading.Event()

        def refuse(lease):
            tried.wait(3)
            raise Refused("unavailable")
        with patch("live.turn.Desktop.acquire", refuse):
            self.live.frame(1, base64.b64encode(b"image").decode(), 640, 360, 17,
                            1.0, pid=44, **window_view(BOUNDS, 640, 360))
            self.assertIn("明天请假。", self.ask("输入「小明」", "act1", "act"))
            tried.set()
            self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
            self.receive("response.cancel")
        prompt = self.ask("不要看屏幕，解释什么是复利", "last")
        self.assertIn("(not done)", prompt)
        self.assertNotIn("小明", prompt)
