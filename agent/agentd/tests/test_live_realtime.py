"""A real local WebSocket peer. No credentials, actual screen, or external request."""
import base64
import json
from pathlib import Path
import queue
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from infra import plugins
from live import provider, realtime
from live.session import LiveSessions
from test_live_session import arm
from character.guide import Guide
from websockets.sync.server import serve


class LiveWireTest(unittest.TestCase):
    def setUp(self):
        self.inbox = queue.Queue()
        self.events = []
        self.socket = None
        self.live = LiveSessions(Guide(self.emit), self.emit, lambda: False,
                                 lambda: provider.REALTIME, lambda: "zh-Hans", lambda: None,
                                 api_key=lambda: "offline_test", character=lambda: "Aster")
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
            dict(x=0, y=20, width=1280, height=720), 1.0, .5)[1]["taken"])

    def images(self, request):
        images = [item for item in request["input"] if item["type"] == "message"]
        return [base64.b64decode(content["image_url"].split(",")[1]) for item in images
                for content in item["content"] if content["type"] == "input_image"]

    def response(self, seq, ident):
        request = self.receive("response.create")["response"]
        self.assertEqual(self.images(request), [b"image" + bytes([seq])])
        self.reply("response.created", response={"id": ident, "metadata": request["metadata"]})
        return request["input"][-1]["content"][0]["text"]

    def test_a_request_that_refuses_the_internet_or_needs_a_guide_or_the_page_is_not_looked_up(self):
        from live.lookup import requested
        for text in ("What's the weather today? no internet", "今天天气怎么样，别联网", "weather now, no web search",
                     "Don’t look it up online, what is the weather in Paris?", "How do I check the weather?", "What is a weather station?", "What is the weather on this page?"):
            self.assertFalse(requested(text), text)
        self.assertTrue(requested("What's the weather in Paris today?"))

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
    def test_user_takeover_before_final_transcript_revokes_even_a_local_launch(self, launch):
        self.begin()
        self.request("begin", "auto")
        self.request("pcm", "auto", pcm=base64.b64encode(bytes(9600)).decode())
        self.receive("session.update")
        self.receive("input_audio_buffer.append")
        self.request("commit", "auto")
        self.receive("input_audio_buffer.commit")
        self.reply("input_audio_buffer.committed", item_id="aborted")
        panel = self.live.input(dict(phase="panel", mode="ask", session_id=self.live.state()["session_id"]), None)[1]
        self.assertIn("token", panel)
        self.request("interrupt", "act", token=panel["token"])
        self.reply("conversation.item.input_audio_transcription.completed", item_id="aborted", transcript="打开 example.org。")
        self.assertEqual(self.receive("conversation.item.delete")["item_id"], "aborted")
        self.request("text", "ask", text="继续讲解")
        self.assertIn("继续讲解", self.receive("response.create")["response"]["input"][-1]["content"][0]["text"])
        launch.assert_not_called()

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    @patch("live.sites.lookup", return_value={"tool.example.org": "Sample tools"})
    def test_searched_site_is_bound_to_one_review(self, lookup, launch):
        self.begin()
        self.frame(1)

        self.request("text", "auto", text="帮我打开示例工具官网")
        req = self.receive("response.create")["response"]
        self.assertEqual([item["type"] for item in req["input"]], ["message"])
        self.assertIn("示例工具", req["input"][0]["content"][0]["text"])
        self.reply("response.created", response={"id": "web", "metadata": req["metadata"]})
        self.reply("response.output_text.delta", response_id="web", delta='["site","tool.example.org"]\n')
        self.reply("response.done", response={"id": "web", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(d.get("code") == "review" for _, d in self.events)))
        launch.assert_not_called()
        review = self.live.input(dict(session_id=self.live.state()["session_id"], phase="panel", mode="auto"), None)[1]
        self.assertIn("https://tool.example.org/", review["label"])
        self.request("confirm", "auto", token=review["token"])
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("https://tool.example.org/", website=True)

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
        self.assertEqual([e["annotations"] for name, e in self.events if name == "annotations"][-1], [])

    def test_discard_during_a_blocked_audio_send_retires_the_rest_of_the_batch(self):
        self.begin()
        audio, resume_audio = threading.Event(), threading.Event()
        send = realtime.send

        def slow(ws, kind, **payload):
            send(ws, kind, **payload)
            if kind == "input_audio_buffer.append":
                audio.set()
                resume_audio.wait(3)

        with patch.object(realtime, "send", slow):
            try:
                self.frame(1)

                self.request("begin")
                for n in (202, 404, 606):
                    self.request("pcm", pcm=base64.b64encode(bytes(n)).decode())
                self.assertTrue(audio.wait(2))
                self.receive("input_audio_buffer.append")
                self.request("discard")
                resume_audio.set()
                self.receive("input_audio_buffer.clear")
            finally:
                resume_audio.set()
        self.live.stop()
        usage = self.live.state()["usage"]
        self.assertEqual((usage["audio_samples"], usage["images_sent"], usage["requests"]), (101, 0, 0))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_voice_cannot_dispatch_before_commit_or_after_target_changed(self):
        self.begin()
        self.live.frame(1, base64.b64encode(b"image\x01").decode(), 640, 360, 17, dict(x=0, y=20, width=1280, height=720), 1.0, .5, pid=44)

        def open_editor(lease):
            lease.view = {"target": lease.target, "tree": "", "elements": []}

        with patch("live.turn.Desktop.acquire", open_editor), patch("live.turn.Desktop.perform") as task:
            self.request("begin", "act")
            self.request("pcm", "act", pcm=base64.b64encode(bytes(9600)).decode())
            update = self.receive("session.update")["session"]
            self.assertEqual(update["audio"]["input"]["transcription"], {"model": "gpt-transcribe"})
            self.receive("input_audio_buffer.append")
            self.reply("conversation.item.input_audio_transcription.delta", item_id="a", delta="click")
            self.request("commit", "act")
            self.receive("input_audio_buffer.commit")
            self.reply("input_audio_buffer.committed", item_id="a")
            request = self.receive("response.create")["response"]
            self.assertEqual(request["input"][1]["id"], "a")
            self.live.invalidate()
            self.reply("conversation.item.input_audio_transcription.completed", item_id="a", transcript="click")
            self.assertTrue(support.wait_for(lambda: self.inbox.qsize() >= 1))
            task.assert_not_called()

    def interrupted(self, reason):
        self.assertTrue(support.wait_for(lambda: any(name == "live.notice" and d["code"] == reason
                                                    for name,d in self.events)))
        self.assertTrue(self.live.state()["on"])
        self.assertFalse(self.live.state().get("panel_pending"))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_generation_timeout_after_native_dispatch_reports_uncertainty_without_replaying(self):
        self.begin()
        self.live.frame(1, base64.b64encode(b"image\x01").decode(), 640, 360, 17, dict(x=0, y=20, width=1280, height=720), 1., .5, pid=44)

        def acquire(lease):
            lease.view = dict(target=lease.target, tree="1 button Review", elements=[
                dict(element_id="1", role="AXButton", enabled=True, actions=["AXPress"],
                     bounds=dict(x=130, y=110, width=68, height=20))])
        with patch("live.turn.Desktop.acquire", acquire), patch("live.turn.Desktop.observe", lambda lease: lease.view), \
                patch("live.turn.Desktop.perform", return_value=dict(action_id="one", verified=False)) as send, \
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

    def test_remote_error_does_not_pass_back_payload(self):
        self.begin()
        with self.assertLogs(None, "INFO") as logged:
            self.reply("error", error={"code": "rate_limit_exceeded", "message": "private data"})
            self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "rate_limit"))
            self.assertTrue(support.wait_for(lambda: any("live session summary" in line for line in logged.output)))
        self.assertNotIn("private data", str(self.events))
        self.assertNotIn("private data", "\n".join(logged.output))
