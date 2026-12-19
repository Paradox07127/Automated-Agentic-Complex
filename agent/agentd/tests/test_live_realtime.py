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
        self.live = LiveSessions(Guide(self.emit), self.emit, lambda: True, lambda: False,
                                 lambda: provider.REALTIME, lambda: "zh-Hans", lambda: None,
                                 api_key=lambda: "offline_test", character=lambda: "Aster",
                                 appearance=lambda: self.appearance)
        self.appearance = "game"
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

    def test_current_questions_are_distinct_from_teaching_or_quoted_text(self):
        from live.lookup import requested
        for question in ("今天天气怎么样", "帮忙查一下今天的天气", "明日の天気を教えて", "What is the weather today?"):
            self.assertTrue(requested(question), question)
        for text in ("怎么查天气", "如何查看天气", "解释天气预报", "把「查天气」填入表格", "不要上网查天气",
                     "在屏幕上标出气温", "How to check the weather", "Translate the weather report"):
            self.assertFalse(requested(text), text)

    def test_a_question_about_what_is_on_the_screen_is_never_looked_up(self):
        from live.lookup import eligible
        for text in ("这个窗口里有几个按钮？", "现在显示第几步？", "这个按钮是做什么的", "What does this button do?",
                     "How many buttons are in this window?", "このウィンドウのボタンはいくつ？"):
            self.assertFalse(eligible(text), text)

    def test_unconfirmed_precise_readings_do_not_reach_the_panel_or_voice(self):
        from live.lookup import checked_answer
        answer = "上海小雨，9°C/14°C。更新时间为12:40。"
        evidence = "浦东观测站 12月17日13:40更新 当地时间\n9°C/14°C"
        self.assertEqual(checked_answer(answer, evidence), "上海小雨，9°C/14°C。")
        self.assertEqual(checked_answer(answer, ""), "上海小雨，9°C/14°C。")
        self.assertEqual(checked_answer("更新时间为13:40。", evidence), "更新时间为13:40。")
        self.assertFalse(checked_answer("气温39°C。", evidence))

    def test_an_answer_left_with_no_reading_once_an_unconfirmed_time_is_dropped_is_no_answer(self):
        from live.lookup import checked_answer
        self.assertEqual(checked_answer("Source BBC. It is 12:40.", "Local time 13:40"), "")

    def test_a_request_that_refuses_the_internet_or_needs_a_guide_or_the_page_is_not_looked_up(self):
        from live.lookup import requested
        for text in ("What's the weather today? no internet", "今天天气怎么样，别联网", "weather now, no web search",
                     "How do I check the weather?", "What is a weather station?", "What is the weather on this page?"):
            self.assertFalse(requested(text), text)
        self.assertTrue(requested("What's the weather in Paris today?"))

    def test_a_reading_must_match_its_unit_and_half_of_the_day(self):
        from live.lookup import checked_answer
        self.assertFalse(checked_answer("It is 32°F.", "Paris 32°C"))
        self.assertEqual(checked_answer("It is 32°C.", "Paris 32 ℃"), "It is 32°C.")
        self.assertFalse(checked_answer("It is 3:00 PM.", "Local time 3:00 AM"))
        self.assertEqual(checked_answer("It is 3:00 PM.", "Local time 3:00 p.m."), "It is 3:00 PM.")

    def test_an_uncertain_with_arguments_is_invalid_arguments(self):
        from live.commands import Lines
        command, = Lines(1, 1, 1000, 1000, read_only=True).feed('["uncertain",1]\n', final=True)
        self.assertEqual((command.op, command.failure), ("invalid", "invalid_arguments"))

    def test_audio_counted_before_its_turn_begins_is_in_that_turns_trace(self):
        from live.metrics import Timings
        timings = Timings()
        timings.count(turn=5, audio_samples=3)
        timings.count(turn=4, audio_samples=7)
        timings.begin(5, 1)
        self.assertEqual(timings.summary(5)["counts"]["audio_samples"], 3)
        timings.count(turn=6, audio_samples=2)
        timings.count(turn=7, audio_samples=1)
        timings.begin(7, 2)
        self.assertEqual(timings.summary(7)["counts"]["audio_samples"], 1)
        self.assertEqual(timings.usage()["audio_samples"], 13)

    @patch.dict(plugins.resolved, computer_use=False)
    def test_a_configured_search_that_cannot_be_read_is_unavailable_not_disabled(self):
        from types import SimpleNamespace
        from infra.secrets import ModelError
        from live.turn import _MESSAGES

        def backend():
            raise ModelError("secret_unavailable")
        self.live._controller = lambda: SimpleNamespace(
            settings=SimpleNamespace(snapshot=lambda: dict(web_access="search")),
            web_search=SimpleNamespace(backend=backend))
        self.begin()
        self.request("text", "auto", text="Do I need an umbrella in Seattle today?", request_id="rain")
        self.choose("start", '["lookup"]')
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        self.assertEqual(self.panel()["label"], _MESSAGES["search_unavailable"][0])

    def choose(self, ident, line):
        request = self.receive("response.create")["response"]
        self.assertEqual([i["type"] for i in request["input"]], ["message"])
        self.reply("response.created", response={"id": ident, "metadata": request["metadata"]})
        self.reply("response.output_text.delta", response_id=ident, delta=line + "\n")
        self.reply("response.done", response={"id": ident, "status": "completed"})
        return request["input"][0]["content"][0]["text"]

    def panel(self):
        return self.live.input(dict(phase="panel", mode="ask", session_id=self.live.state()["session_id"]), None)[1]

    @patch.dict(plugins.resolved, computer_use=True, screen_reading=True)
    @patch("live.turn.launch")
    @patch("live.lookup.search", return_value=[])
    def test_empty_search_can_switch_to_reviewed_browser_and_only_a_new_view_can_answer(self, search, launch):
        from types import SimpleNamespace
        from urllib.parse import parse_qs, urlsplit
        self.live._controller = lambda: SimpleNamespace(
            settings=SimpleNamespace(snapshot=lambda: dict(web_access="search")),
            web_search=SimpleNamespace(backend=lambda: "service"))
        self.begin()
        self.frame(1)

        query = "帮我查一下上海今天的天气"
        self.request("text", "auto", text=query, request_id="weather")
        self.assertIn(query, self.choose("one", '["tool","search"]'))
        self.assertIn('"failed": ["search"]', self.choose("two", '["tool","browser"]'))
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "review"))
        search.assert_called_once_with("service", query, count=5)
        launch.assert_not_called()
        review = self.panel()
        self.assertIn(query, review["label"])
        self.request("confirm", "auto", token=review["token"])
        self.assertTrue(support.wait_for(lambda: launch.called))
        self.assertEqual(parse_qs(urlsplit(launch.call_args.args[0]).query), {"q": [query]})
        self.assertTrue(support.wait_for(lambda: any(d.get("hint") for e, d in self.events if e == "live.notice")))
        self.live.allow_text = lambda: True
        self.frame(2)

        self.response(2, "reading")
        read = next(d for e, d in self.events if e == "live.read")
        self.assertEqual(read["seq"], 2)
        self.request("evidence", "auto", seq=2, token=read["token"],
                     lines=[dict(text="13:40 更新", bounds=dict(x=.1, y=.1, width=.2, height=.02))])
        self.reply("response.output_text.delta", response_id="reading", delta='["say","上海今天小雨，12 至 16 度。更新于12:40。"]\n')
        self.reply("response.done", response={"id": "reading", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        self.assertEqual(self.panel(), dict(code="answer", token="weather", label="上海今天小雨，12 至 16 度。"))
        self.assertNotIn("上海", str([d for e, d in self.events if e in ("live", "live.notice")]))
        self.request("text", "auto", text=query, request_id="weather")
        self.assertEqual(launch.call_count, 1)
        self.request("text", "auto", text="下一题", request_id="next")
        self.assertNotIn("label", self.panel())

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_offline_cannot_call_search_and_declining_local_application_stops_retry(self, launch):
        self.begin()
        self.request("text", "auto", text="今天天气怎么样", request_id="test")
        prompt = self.choose("choose", '["tool","app","Weather"]')
        self.assertNotIn("search", json.loads(prompt.splitlines()[-1])["available"])
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "review"))
        self.request("decline", "auto", token=self.panel()["token"])
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        launch.assert_not_called()
        self.assertTrue(self.inbox.empty())

    @patch.dict(plugins.resolved, computer_use=False)
    @patch("live.lookup.search", return_value=[dict(url="https://forecast.example/", title="Daily forecast",
                                                    snippet="Seattle 12–16 °C, light rain")])
    def test_ask_can_request_a_source_without_any_computer_input(self, search):
        from types import SimpleNamespace
        self.live._controller = lambda: SimpleNamespace(
            settings=SimpleNamespace(snapshot=lambda: dict(web_access="search")),
            web_search=SimpleNamespace(backend=lambda: "service"))
        self.begin()
        self.request("text", "auto", text="Do I need an umbrella in Seattle today?", request_id="rain")
        self.choose("start", '["lookup"]')
        self.choose("choose", '["tool","search"]')
        prompt = self.choose("answer", '["say","Light rain, bring an umbrella."]')
        self.assertIn("forecast.example", prompt)
        self.assertTrue(support.wait_for(lambda: self.panel().get("label") == "Light rain, bring an umbrella."))
        self.assertEqual(search.call_count, 1)

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_result_text_cannot_open_another_app_or_commit_a_click(self, launch):
        self.begin()
        self.request("text", "auto", text="北京天气", request_id="test")
        self.choose("choose", '["tool","browser"]' + '\n' + '["click","Continue"]')
        self.assertTrue(support.wait_for(lambda: self.panel()["code"] == "answer"))
        launch.assert_not_called()
        self.assertNotIn("review", [d.get("code") for e, d in self.events])

    def test_two_page_annotations_stream_independently_without_scaling_the_fonts(self):
        self.appearance = "page"
        self.begin()
        self.frame(1)
        self.request("text", text="在两个区域标注")
        self.response(1, "first")
        for chunk in ('["inline","left",22,28,"West +24.0%","serif",18,400,',
                      '"#263729","#faf8f1"]\n["inline","right",320,257,"Check previous",',
                      '"mono",14,500,"#88d4a9","#17212d"]\n'):
            self.reply("response.output_text.delta", response_id="first", delta=chunk)
        self.reply("response.done", response={"id": "first", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(n == "annotations" and len(d["annotations"]) == 2
                                                    for n, d in self.events)))
        left, right = next(d["annotations"] for n, d in self.events if n == "annotations" and len(d["annotations"]) == 2)
        self.assertEqual((left["rect"]["x"], left["typography"]["size"], left["text"]), (44, 18, "West +24.0%"))
        self.assertEqual((right["rect"]["x"], right["typography"]["family"], right["typography"]["ink"]),
                         (640, "mono", "#88d4a9"))

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    def test_voice_opens_only_the_committed_destination_without_a_frame(self, launch):
        self.begin()
        self.request("begin", "auto")
        self.request("pcm", "auto", pcm=base64.b64encode(bytes(9600)).decode())
        self.receive("session.update")
        self.receive("input_audio_buffer.append")
        self.request("commit", "auto")
        self.receive("input_audio_buffer.commit")
        self.reply("input_audio_buffer.committed", item_id="launch")
        self.reply("conversation.item.input_audio_transcription.delta", item_id="launch", delta="打开")
        launch.assert_not_called()
        self.reply("conversation.item.input_audio_transcription.completed", item_id="launch", transcript="打开 example.org。")
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        launch.assert_called_once_with("https://example.org", website=True)
        self.assertEqual(self.live.state()["usage"]["requests"], 0)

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
    def test_spoken_question_gets_one_read_only_response_after_transcription(self):
        events = []
        self.live.trace = lambda kind, tid, status, attrs: events.append((tid, status, attrs))
        self.begin()
        self.live.frame(1, base64.b64encode(b"image\x01").decode(), 640, 360, 17,
                        dict(x=0, y=20, width=1280, height=720), 1., .5, capture_ms=12.3)

        self.request("begin", "auto")
        self.request("pcm", "auto", pcm=base64.b64encode(bytes(9600)).decode())
        self.receive("session.update")
        self.receive("input_audio_buffer.append")
        self.request("commit", "auto")
        self.receive("input_audio_buffer.commit")
        self.reply("input_audio_buffer.committed", item_id="speech")
        self.reply("conversation.item.input_audio_transcription.completed", item_id="speech", transcript="怎么打开这个应用？")
        request = self.receive("response.create")["response"]
        self.assertIn("Active mode: guide", request["input"][-1]["content"][0]["text"])
        self.assertEqual(request["input"][1]["id"], "speech")
        self.reply("response.created", response={"id": "say", "metadata": request["metadata"]})
        self.reply("response.output_text.delta", response_id="say", delta='["say","你可以先看看这里。"]\n')
        self.reply("response.done", response={"id": "say", "status": "completed", "usage": {"output_tokens": 10}})
        self.assertTrue(support.wait_for(lambda: any(e[2]["stage"] == "end" for e in events)))
        self.assertEqual(len({e[0] for e in events}), 1)
        summary, = [e[2] for e in events if e[2]["stage"] == "end"]
        self.assertEqual(summary["counts"]["requests"], 1)
        self.assertEqual(summary["counts"]["pending_usage"], 0)
        self.assertEqual(summary["counts"]["missing_usage"], 1)  # ASR receipt omitted
        self.assertGreaterEqual(summary["timings_ms"]["capture_to_upload"], 12.3)
        self.assertIn("submit_to_transcript", summary["timings_ms"])
        self.assertEqual(summary["counts"]["images_sent"], 1)
        timings = summary["timings_ms"]
        self.assertGreaterEqual(timings["request_to_first_token"], timings["send_to_first_token"])
        self.assertNotIn("怎么打开", str(events))
        self.assertNotIn("看看这里", str(events))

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

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    @patch("live.sites.lookup", return_value={"a.example.org": "Unrelated"})
    def test_site_without_a_candidate_searches_only_for_the_original_words(self, lookup, launch):
        self.begin()
        self.request("text", "auto", text="请打开示例项目官网")
        req = self.receive("response.create")["response"]
        self.reply("response.created", response={"id": "uncertain", "metadata": req["metadata"]})
        self.reply("response.output_text.delta", response_id="uncertain", delta='["site",""]\n')
        self.reply("response.done", response={"id": "uncertain", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["launches"] == 1))
        from urllib.parse import urlsplit, parse_qs
        self.assertEqual(parse_qs(urlsplit(launch.call_args.args[0]).query), {"q": ["示例项目官网"]})

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.launch")
    @patch("live.sites.lookup", return_value={"example.org": "Sample"})
    def test_site_proposal_with_a_path_never_executes(self, lookup, launch):
        self.begin()
        self.request("text", "auto", text="open Sample official site")
        req = self.receive("response.create")["response"]
        self.reply("response.created", response={"id": "invalid-site", "metadata": req["metadata"]})
        self.reply("response.output_text.delta", response_id="invalid-site", delta='["site","example.org/path"]\n')
        self.reply("response.done", response={"id": "invalid-site", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(d.get("code") == "invalid" for _, d in self.events)))
        launch.assert_not_called()

    def test_question_can_be_answered_before_any_window_is_shared(self):
        self.begin()
        self.request("text", "auto", text="你能做什么？")
        request = self.receive("response.create")["response"]
        self.assertEqual([item["type"] for item in request["input"]], ["message"])
        self.reply("response.created", response={"id": "no-frame", "metadata": request["metadata"]})
        self.reply("response.output_text.delta", response_id="no-frame", delta='["say","可以提问。"]\n')
        self.assertTrue(support.wait_for(lambda: any(n == "line" for n, _ in self.events)))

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

    def test_a_cut_reply_is_cancelled_and_the_same_request_asked_again_on_the_new_picture(self):
        self.begin()
        self.frame(1)
        self.request("text", text="看看这个")
        self.response(1, "first")
        session, revision = self.live._live.session, self.live._live.revision
        session.cut(revision)
        self.assertEqual(self.receive("response.cancel")["response_id"], "first")
        self.frame(2)
        session.feedback(revision, [{"skipped": "user_input", "note": "Look again."}], resume=True)
        text = self.response(2, "second")
        self.assertIn("看看这个", text)
        self.assertIn("same request on the new picture", text)
        self.assertIn('{"skipped":"user_input","note":"Look again."}', text)

    def test_receipts_sent_ahead_of_the_request_on_a_new_connection_go_with_it(self):
        self.begin()
        self.frame(1)
        session, revision = self.live._live.session, self.live._live.revision
        session.feedback(revision, [{"op": "click", "sent": True, "verified": False}], resume=True)
        threading.Event().wait(.1)
        session.text("点击保存", "act")
        text = self.response(1, "first")
        self.assertIn("点击保存", text)
        self.assertIn("same request on the new picture", text)
        self.assertIn('{"op":"click","sent":true,"verified":false}', text)

    def test_cancel_late_generation_by_identity_and_reject_a_malformed_reply_without_losing_the_session(self):
        self.begin()
        self.frame(1)

        self.request("text", text="上一题")
        old = self.receive("response.create")["response"]
        self.request("text", text="新问题")
        new = self.receive("response.create")["response"]
        for name, reply in [("new", new), ("old", old)]:
            self.reply("response.created", response={"id": name, "metadata": reply["metadata"]})
        self.assertEqual(self.receive("response.cancel")["response_id"], "old")
        self.reply("response.output_text.delta", response_id="old", delta='["say","obsolete"]\n')
        self.reply("response.output_text.delta", response_id="new", delta='unparseable\n["say","invalid"]\n')
        self.assertEqual(self.receive("response.cancel")["response_id"], "new")
        self.reply("response.done", response={"id": "new", "status": "cancelled", "usage": {"output_tokens": 4}})
        self.request("text", text="再看这里")
        self.assertIn("再看这里", self.response(1, "valid"))
        # Starting the next reply is independent of receiving the cancelled reply's bill.
        self.assertTrue(support.wait_for(lambda: self.live.measurements()["usage"]["responses"] == 1))
        self.assertEqual(self.live.measurements()["usage"]["output_tokens"], 4)
        self.assertFalse(any(d.get("text_delta") in ("obsolete", "invalid") for _, d in self.events))

    def test_a_locally_refused_write_cuts_the_generation_without_another_upload(self):
        self.begin()
        self.frame(1)

        self.request("text", "guide", text="告诉我该选哪个。")
        self.response(1, "wrong")
        self.reply("response.output_text.delta", response_id="wrong", delta='["click","Send"]\n')
        self.assertEqual(self.receive("response.cancel")["response_id"], "wrong")
        self.reply("response.done", response={"id": "wrong", "status": "cancelled"})
        self.request("text", "ask", text="这是什么？")
        self.assertIn("这是什么", self.response(1, "next"))
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["missing_usage"] == 1))

    def test_a_reply_cut_at_the_token_limit_ends_only_that_reply(self):
        self.begin()
        self.frame(1)
        self.request("text", text="讲讲这个")
        self.response(1, "long")
        self.reply("response.output_text.delta", response_id="long", delta='["say","第一句"]\n["say","第二句"]')
        self.reply("response.done", response={"id": "long", "status": "incomplete",
                                              "status_details": {"reason": "max_output_tokens"}})
        self.interrupted("response_incomplete")
        said = [d.get("text_delta") for _, d in self.events]
        self.assertNotIn("第二句", said)
        self.request("text", text="短一点说")
        self.assertIn("短一点说", self.response(1, "short"))
        self.reply("response.output_text.delta", response_id="short", delta='["say","好的"]\n')
        self.reply("response.done", response={"id": "short", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(d.get("text_delta") == "好的" for _, d in self.events)))
        self.assertTrue(self.live.state()["on"])

    def test_an_unterminated_command_in_a_cut_reply_never_runs(self):
        self.begin()
        self.frame(1)
        self.request("text", text="加粗在哪")
        self.response(1, "cut")
        self.reply("response.output_text.delta", response_id="cut", delta='["point",19,40,24,18,"加粗"]')
        self.reply("response.done", response={"id": "cut", "status": "incomplete"})
        self.interrupted("response_incomplete")
        self.assertFalse(any(n == "annotations" and e["annotations"] for n, e in self.events))

    def test_a_reply_this_client_cancelled_ends_silently(self):
        self.begin()
        self.frame(1)
        self.request("text", text="上一题")
        self.response(1, "old")
        self.request("text", text="新问题")
        # The new question can overtake response.created; the old reply is then cancelled once its ID arrives.
        cancel, create = sorted((self.inbox.get(timeout=3), self.inbox.get(timeout=3)), key=lambda m: m["type"] != "response.cancel")
        self.assertEqual((cancel["type"], cancel["response_id"], create["type"]), ("response.cancel", "old", "response.create"))
        self.assertEqual(self.images(create["response"]), [b"image\x01"])
        self.reply("response.created", response={"id": "new", "metadata": create["response"]["metadata"]})
        self.assertIn("新问题", create["response"]["input"][-1]["content"][0]["text"])
        self.reply("response.done", response={"id": "old", "status": "cancelled"})
        self.reply("response.output_text.delta", response_id="new", delta='["say","新答案"]\n')
        self.reply("response.done", response={"id": "new", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(d.get("text_delta") == "新答案" for _, d in self.events)))
        self.assertEqual({d["code"] for n, d in self.events if n == "live.notice"} - {"responding", "ready"}, set())
        self.assertTrue(self.live.state()["on"])

    def test_a_failed_reply_still_ends_the_session(self):
        self.begin()
        self.frame(1)
        self.request("text", text="看看这个")
        self.response(1, "broken")
        self.reply("response.done", response={"id": "broken", "status": "failed"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "response_failed"))

    def test_a_question_flushes_only_the_newest_idle_picture(self):
        self.begin()
        self.frame(1)
        self.request("text", text="看看这个")
        self.response(1, "first")
        self.reply("response.output_text.delta", response_id="first", delta='["say","ready"]\n')
        self.reply("response.done", response={"id": "first", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: any(e.get("final") for _, e in self.events)))
        self.frame(2)
        self.frame(3)
        self.request("text", text="刚才变成什么了")

        self.assertIn("刚才变成什么了", self.response(3, "followup"))

    def test_explicit_voice_turn_references_streamed_audio_and_image_without_an_automatic_greeting(self):
        self.begin()
        self.frame(1)

        with self.assertRaises(queue.Empty):
            self.inbox.get(timeout=.12)
        self.request("begin")
        pcm = base64.b64encode(bytes(9600)).decode()
        self.request("pcm", pcm=pcm)
        self.assertEqual(self.receive("input_audio_buffer.append")["audio"], pcm)
        self.request("commit")
        self.receive("input_audio_buffer.commit")
        self.reply("input_audio_buffer.committed", item_id="spoken")
        request = self.receive("response.create")["response"]
        self.assertEqual(self.images(request), [b"image\x01"])
        self.assertEqual(request["input"][1]["id"], "spoken")

    def test_discard_during_a_blocked_audio_send_retires_the_rest_of_the_batch(self):
        self.begin()
        audio, resume_audio = threading.Event(), threading.Event()
        send = realtime.Realtime._send

        def slow(peer, kind, **payload):
            send(peer, kind, **payload)
            if kind == "input_audio_buffer.append":
                audio.set()
                resume_audio.wait(3)

        with patch.object(realtime.Realtime, "_send", slow):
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

    def test_audio_keeps_priority_over_changes_and_commit_includes_only_latest(self):
        self.begin()
        self.frame(1)

        self.request("begin")
        self.request("pcm", pcm=base64.b64encode(bytes(9600)).decode())
        self.receive("input_audio_buffer.append")
        self.frame(2)
        self.frame(3)
        self.request("commit")
        self.receive("input_audio_buffer.commit")
        self.reply("input_audio_buffer.committed", item_id="latest-voice")

        self.response(3, "current")
        self.reply("response.output_text.delta", response_id="current", delta='["say","看到了"]\n')
        self.reply("response.done", response={"id": "current", "status": "completed", "usage": {
            "input_tokens": 45, "output_tokens": 3,
            "input_token_details": {"cached_tokens": 4, "image_tokens": 27, "audio_tokens": 9}}})
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))
        self.live.stop()
        usage = self.live.state()["usage"]
        self.assertEqual((usage["frames_received"], usage["images_sent"], usage["image_pixels"]), (3, 1, 640 * 360))
        self.assertEqual((usage["image_tokens"], usage["audio_tokens"], usage["output_tokens"]), (27, 9, 3))
        self.assertEqual((usage["requests"], usage["audio_samples"]), (1, 4800))
        self.assertNotIn("latest-voice", json.dumps(usage))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_focus_then_navigation_validates_a_visual_cue_and_each_independent_button_step(self):
        self.begin()
        self.live.frame(1, base64.b64encode(b"image\x01").decode(), 640, 360, 17,
                        dict(x=0, y=20, width=1280, height=720), 1., .5, pid=44)

        buttons = []
        def view(lease):
            lease.view = dict(target=lease.target, tree=f"1 button Next\n2 static text, Value: Step {1+len(buttons)} of 3",
                              elements=[dict(element_id="1", role="AXButton", enabled=True, actions=["AXPress"],
                                             bounds=dict(x=1000, y=550, width=68, height=22)),
                                        dict(element_id="2", role="AXStaticText")], user_inputs=0)
            return lease.view
        def press(lease, action):
            buttons.append(action.params["element_id"])
            return dict(view(lease), action_id=str(len(buttons)))
        with patch("live.turn.Desktop.acquire", view), patch("live.turn.Desktop.observe", view), patch("live.turn.Desktop.perform", press):
            self.request("text", "auto", text="点击 Next 两次。操作前先指向图表中的最高点。禁止发送或保存。")
            req = self.receive("response.create")["response"]
            self.assertEqual(self.images(req), [b"image\x01"])
            self.assertNotIn("insert", req["instructions"])
            self.reply("response.created", response={"id": "mixed", "metadata": req["metadata"]})
            for index, command in enumerate(['["move",100,90]', '["click","Next"]', '["click","Next"]']):
                self.reply("response.output_text.delta", response_id="mixed", event_id=str(index), delta=command+"\n")
            self.reply("response.done", response={"id": "mixed", "status": "completed"})
            self.assertTrue(support.wait_for(lambda: self.live._live.turn is None))
            self.assertEqual(buttons, ["1", "1"])
            self.assertEqual([r["verified"] for r in self.live.measurements()["receipts"]], [True, True])
            cue = next(a for n, d in self.events if n == "annotations" for a in d["annotations"] if a["kind"] == "pointer")
            rect = cue["rect"]
            self.assertEqual((rect["x"] + rect["width"]/2, rect["y"] + rect["height"]/2), (200, 180))

    def test_guidance_uses_only_the_shared_view_even_without_a_controllable_window(self):
        self.begin()
        self.frame(1)

        with patch("live.turn.Desktop.perform") as task:
            self.request("text", "guide", text="帮我操作保存")
            self.assertIn("帮我操作保存", self.response(1, "guide"))
            self.reply("response.output_text.delta", response_id="guide", delta='["say","看这里"]\n')
            self.assertTrue(support.wait_for(lambda: any(n == "line" for n, _ in self.events)))
            self.request("begin", "guide")
            self.request("pcm", "guide", pcm=base64.b64encode(bytes(9600)).decode())
            self.receive("response.cancel")
            self.receive("input_audio_buffer.append")
            self.request("commit", "guide")
            self.receive("input_audio_buffer.commit")
            self.reply("input_audio_buffer.committed", item_id="voice-guide")
            request = self.receive("response.create")["response"]
            self.assertEqual(self.images(request), [b"image\x01"])
            self.assertEqual(request["input"][1]["id"], "voice-guide")
            task.assert_not_called()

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

    def test_stop_during_a_successful_send_keeps_the_last_session_count_without_waiting_for_the_socket(self):
        sent, release, resumed = threading.Event(), threading.Event(), threading.Event()
        original = realtime.Realtime._send

        def hold_after_write(connection, kind, **fields):
            original(connection, kind, **fields)
            if kind == "response.create":
                sent.set()
                release.wait(3)
                resumed.set()

        self.begin()
        self.frame(1)
        with patch.object(realtime.Realtime, "_send", hold_after_write):
            try:
                self.request("text", text="描述画面")
                self.assertTrue(sent.wait(2))
                self.assertEqual(self.images(self.receive("response.create")["response"]), [b"image\x01"])
                self.live.stop()
                self.assertFalse(self.live.state()["on"])
                self.assertFalse(resumed.is_set())
            finally:
                release.set()
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["requests"] == 1, timeout=1))
        usage = self.live.state()["usage"]
        self.assertEqual((usage["images_sent"], usage["responses"]), (1, 0))
        self.begin()
        self.assertEqual(self.live.state()["usage"]["requests"], 0)

    @patch.dict(plugins.resolved, computer_use=True)
    def test_named_form_keeps_pixels_local_and_accounts_for_a_repeated_suffix_before_the_readback(self):
        from live.desktop import Refused
        steps = []
        self.live.trace = lambda kind, tid, status, attrs: steps.append(attrs)
        self.begin()
        self.live.frame(1, "anBlZw==", 640, 360, 17, dict(x=0, y=20, width=1280, height=720), 1., .5, pid=44)
        release = threading.Event()

        def acquiring(lease):
            release.wait(4)
            raise Refused("target_changed")

        with patch("live.turn.Desktop.acquire", acquiring), patch("live.turn.Desktop.perform") as action:
            try:
                self.request("text", "act", text="在代号填入「BLUE」，点击审核，最后显示「完成」。")
                req = self.receive("response.create")["response"]
                self.assertEqual(self.images(req), [])
                user = req["input"][-1]["content"][0]["text"]
                self.assertIn("审核", user)
                self.assertNotIn("BLUE", user)
                self.assertNotIn("完成", user)
                self.reply("response.created", response={"id": "form", "metadata": req["metadata"]})
                self.reply("response.output_text.delta", response_id="form",
                           delta='["fill"]\n["click","审核"]\n["check","完成"]["fill","BLUE"]\n')
                self.assertEqual(self.receive("response.cancel")["response_id"], "form")
                self.reply("response.done", response={"id": "form", "status": "cancelled",
                                                       "usage": {"input_tokens": 124, "output_tokens": 22}})
                self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["responses"] == 1))
            finally:
                release.set()
            self.assertTrue(support.wait_for(lambda: any(s["stage"] == "end" for s in steps)))
            action.assert_not_called()
        self.assertEqual([s["op"] for s in steps if s["stage"] == "command"], ["fill", "click"])
        end = next(s for s in steps if s["stage"] == "end")
        self.assertEqual(end["reason"], "target_changed")
        self.assertEqual(end["counts"]["input_tokens"], 124)
        self.assertEqual(end["counts"]["pending_usage"], 0)
        self.assertNotIn("capture_to_upload", end["timings_ms"])

    def test_static_voice_commit_only_references_the_current_picture(self):
        self.begin()
        self.frame(1)

        self.request("begin")
        self.request("pcm", pcm=base64.b64encode(bytes(9600)).decode())
        self.receive("input_audio_buffer.append")
        self.live.frame(2, base64.b64encode(b"image\x01").decode(), 640, 360, 17,
                        dict(x=0, y=20, width=1280, height=720), 2.0, 0)
        self.request("commit")
        self.receive("input_audio_buffer.commit")
        self.reply("input_audio_buffer.committed", item_id="voice")
        request = self.receive("response.create")["response"]
        self.assertEqual(self.images(request), [b"image\x01"])
        self.assertEqual(request["input"][1]["id"], "voice")
        self.assertIn("Frame 2,", request["input"][-1]["content"][0]["text"])
        # The loopback peer can receive the bytes before send() returns and records this request.
        self.assertTrue(support.wait_for(lambda: self.live.state()["usage"]["requests"] == 1))
        self.assertEqual(self.live.state()["usage"]["images_sent"], 1)

    @patch.dict(plugins.resolved, computer_use=True)
    @patch("live.turn.time.time", new=lambda: 1797464265.1)
    def test_verified_wait_compares_only_the_two_relevant_views(self):
        import time
        self.begin()
        def screen(n):
            self.live.frame(n, base64.b64encode(b"image" + bytes([n])).decode(), 640, 360, 17,
                            dict(x=0, y=20, width=1280, height=720), time.time(), .5, pid=44)
        def acquire(lease):
            lease.view = dict(target=lease.target, tree="1 button Review", elements=[
                dict(element_id="1", role="AXButton", enabled=True, actions=["AXPress"],
                     bounds=dict(x=130, y=110, width=68, height=20))])
        def observe(lease):
            return lease.view
        with patch("live.turn.Desktop.acquire", acquire), patch("live.turn.Desktop.observe", observe), \
                patch("live.turn.Desktop.perform", return_value=dict(action_id="one", verified=True)) as perform:
            screen(1)

            self.request("text", "act", text="Click Review then click Details")
            self.response(1, "open")
            self.reply("response.output_text.delta", response_id="open", delta='["click","Review"]\n["wait"]\n')
            self.reply("response.done", response={"id": "open", "status": "completed"})
            self.assertTrue(support.wait_for(lambda: perform.called))
            screen(2)

            request = self.receive("response.create")["response"]
            self.assertEqual(self.images(request), [b"image\x01", b"image\x02"])
            perform.assert_called_once()

    def interrupted(self, reason):
        self.assertTrue(support.wait_for(lambda: any(name == "live.notice" and d["code"] == reason
                                                    for name,d in self.events)))
        self.assertTrue(self.live.state()["on"])
        self.assertFalse(self.live.state().get("panel_pending"))

    @patch.dict(plugins.resolved, computer_use=True)
    def test_generation_timeout_after_native_dispatch_reports_uncertainty_without_replaying(self):
        events = []
        self.live.trace = lambda kind, tid, status, attrs: events.append(attrs)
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
            summary, = [e for e in events if e["stage"] == "end"]
            self.assertEqual(summary["reason"], "response_timeout")
            self.assertEqual(summary["counts"]["pending_usage"], 1)
            self.assertEqual((summary["dispatched"], summary["verified"]), (1, 0))
            self.reply("response.output_text.delta", response_id="pending", delta='["click","Review"]\n')
            self.assertIn("还没能核实", "".join(d["text_delta"] for n,d in self.events if n == "line"))
            self.request("text", text="继续")
            self.response(1, "new")
            send.assert_called_once()

    def test_short_description_closes_local_capture_before_the_first_token(self):
        self.begin()
        self.request("text", "auto", text="用一句话概括当前画面", request_id="caption")
        capture = self.live.state()["capture_id"]
        self.frame(1)
        response = self.receive("response.create")["response"]
        self.assertEqual(len(self.images(response)), 1)
        self.assertNotIn("capture_id", self.live.state())
        self.assertFalse(self.live.state()["receiving"])
        stale = self.live.frame(2, "dGVzdA==", 640, 360, 17, dict(x=0, y=20, width=1280, height=720),
                                2.0, .5, capture_id=capture)
        self.assertEqual(stale[1]["reason"], "stale_capture")
        self.reply("response.created", response={"id": "summary", "metadata": response["metadata"]})
        self.reply("response.output_text.delta", response_id="summary", delta='["say","这是一个审批表。"]\n')
        self.reply("response.done", response={"id": "summary", "status": "completed"})
        self.assertTrue(support.wait_for(lambda: self.panel().get("label") == "这是一个审批表。"))
        self.assertEqual(self.live.state()["usage"]["frames_received"], 1)
        self.request("text", "auto", text="圈出这张表格的标题")
        self.assertNotEqual(self.live.state()["capture_id"], capture)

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

    def test_late_creation_after_reply_timeout_cannot_cancel_the_next_answer(self):
        self.begin()
        with patch.object(realtime, "RESPONSE_LIMIT", .12):
            self.request("text", text="旧任务")
            expired = self.receive("response.create")["response"]
            self.interrupted("response_timeout")
        self.request("text", text="接着讲")
        fresh = self.receive("response.create")["response"]
        self.reply("response.created", response={"metadata":fresh["metadata"], "id":"fresh"})
        self.reply("response.created", response={"metadata":expired["metadata"], "id":"expired"})
        self.assertEqual(self.receive("response.cancel")["response_id"], "expired")
        for ident in ("expired", "fresh", "fresh"):
            self.reply("response.output_text.delta", response_id=ident, event_id=ident, delta=f'["say","{ident}"]\n')
        self.reply("response.done", response={"id":"fresh","status":"completed"})
        self.assertTrue(support.wait_for(lambda: any(d.get("text_delta") == "fresh" for _,d in self.events)))
        lines = [d["text_delta"] for n,d in self.events if n=="line"]
        self.assertEqual(lines.count("fresh"), 1)
        self.assertNotIn("expired", lines)
        self.assertEqual(self.live.measurements()["usage"]["requests"], 2)

    def auto_commit(self, first=True):
        self.request("begin", "auto")
        self.request("pcm", "auto", pcm=base64.b64encode(bytes(9600)).decode())
        if first:
            self.receive("session.update")
        self.receive("input_audio_buffer.append")
        self.request("commit", "auto")
        self.receive("input_audio_buffer.commit")

    @patch("live.turn.launch")
    def test_missing_commit_disables_only_voice_and_never_attributes_old_audio_to_another_request(self, launch):
        self.begin()
        with patch.object(realtime, "ACK_LIMIT", .12):
            self.auto_commit()
            self.interrupted("audio_reconnect")
        self.receive("input_audio_buffer.clear")
        with self.assertRaisesRegex(provider.ProviderError, "audio_reconnect"):
            self.request("begin", "auto")
        self.receive("input_audio_buffer.clear")
        self.reply("input_audio_buffer.committed", item_id="late")
        self.reply("conversation.item.input_audio_transcription.completed", item_id="late", transcript="打开 example.org")
        self.assertEqual(self.receive("conversation.item.delete")["item_id"], "late")
        self.request("text", text="继续打字")
        self.assertIn("继续打字", self.receive("response.create")["response"]["input"][-1]["content"][0]["text"])
        launch.assert_not_called()

    def test_next_recording_commits_once_the_audio_buffer_resynchronizes(self):
        self.begin()
        with patch.object(realtime, "ACK_LIMIT", .12):
            self.auto_commit()
            self.interrupted("audio_reconnect")
        self.receive("input_audio_buffer.clear")
        # The server answers in order: the lost commit's acknowledgement can only precede the clear's.
        self.reply("input_audio_buffer.committed", item_id="late")
        self.assertEqual(self.receive("conversation.item.delete")["item_id"], "late")
        self.reply("input_audio_buffer.cleared")
        self.assertTrue(support.wait_for(lambda: not self.live._live.session._mic_stalled))
        self.auto_commit(first=False)
        self.reply("input_audio_buffer.committed", item_id="second")
        self.reply("conversation.item.input_audio_transcription.completed", item_id="second", transcript="怎样编辑文档？")
        self.assertIn("编辑文档", self.receive("response.create")["response"]["input"][-1]["content"][0]["text"])

    @patch("live.turn.launch")
    def test_known_audio_id_timeout_drops_late_transcript_but_next_recording_works(self, launch):
        self.begin()
        with patch.object(realtime, "ACK_LIMIT", .2):
            self.auto_commit()
            self.reply("input_audio_buffer.committed", item_id="first")
            self.interrupted("audio_timeout")
        self.assertEqual(self.receive("conversation.item.delete")["item_id"], "first")
        self.auto_commit(first=False)
        self.reply("input_audio_buffer.committed", item_id="second")
        self.reply("conversation.item.input_audio_transcription.completed", item_id="first", transcript="打开 example.org")
        self.reply("conversation.item.input_audio_transcription.completed", item_id="second", transcript="怎样编辑文档？")
        req = self.receive("response.create")["response"]
        # The final transcript suffices for a nonvisual question. Neither recording is resent.
        self.assertEqual([item["type"] for item in req["input"]], ["message"])
        self.assertIn("编辑文档", req["input"][-1]["content"][0]["text"])
        launch.assert_not_called()

    def test_connection_check_only_negotiates_then_closes(self):
        self.assertEqual(self.live.test_connection(), (200, {"ok": True}))
        self.receive("session.update")
        self.assertTrue(support.wait_for(lambda: self.socket.close_code is not None))
        self.assertTrue(self.inbox.empty())
        self.assertFalse(self.live.state()["on"])
        self.assertFalse(self.events)

    def test_no_key_never_opens_a_socket(self):
        self.live._api_key = lambda: ""
        self.assertEqual(self.live.start(), (409, {"error": "missing_api_key"}))
        self.assertIsNone(self.socket)

    def test_remote_error_does_not_pass_back_payload(self):
        self.begin()
        self.reply("error", error={"code": "rate_limit_exceeded", "message": "private data"})
        self.assertTrue(support.wait_for(lambda: self.live.state()["ended"] == "rate_limit"))
        self.assertNotIn("private data", str(self.events))

    def connected(self):
        """A bare client with its event loop drained on a thread. Returns (client, received events, drain thread)."""
        client = realtime.Realtime(provider.Config("system", 640, "en", api_key="offline_test"))
        self.receive("session.update")
        received = []
        drain = threading.Thread(target=lambda: received.extend(client.events()), daemon=True)
        drain.start()
        return client, received, drain

    def test_a_request_queued_while_idle_is_sent_at_once(self):
        import time
        client, received, drain = self.connected()
        self.addCleanup(client.close)
        send, sent = client._send, {}
        # The time the request is written to the socket; the loopback peer's own thread hops add noise.
        client._send = lambda kind, **payload: (sent.setdefault(kind, time.monotonic()), send(kind, **payload))
        delays = []
        for n in range(5):
            threading.Event().wait(.03)
            sent.clear()
            started = time.monotonic()
            client.text(f"question {n}", "plain")
            request = self.receive("response.create")["response"]
            delays.append(sent["response.create"] - started)
            self.reply("response.created", response={"id": f"r{n}", "metadata": request["metadata"]})
            self.reply("response.done", response={"id": f"r{n}", "status": "completed"})
            self.assertTrue(support.wait_for(lambda: sum(isinstance(e, provider.Say) and e.final for e in received) == n + 1))
        self.assertLess(sorted(delays)[2], .003, delays)

    def test_an_action_reply_whose_last_line_cannot_be_read_has_no_end(self):
        client, received, drain = self.connected()
        self.addCleanup(client.close)
        for mode, ends in (("act", 0), ("plain", 1)):
            client.text("click Next", mode)
            request = self.receive("response.create")["response"]
            self.reply("response.created", response={"id": mode, "metadata": request["metadata"]})
            self.reply("response.output_text.delta", response_id=mode, delta='I will click it.["click","Next"]')
            self.reply("response.done", response={"id": mode, "status": "completed"})
            self.assertTrue(support.wait_for(lambda: sum(getattr(e, "op", "") == "invalid" for e in received) == ends + 1))
            threading.Event().wait(.05)
            self.assertEqual(sum(isinstance(e, provider.Say) and e.final for e in received), ends)

    def created(self):
        """The next response.create, past the cancels of the replies cut before it."""
        while True:
            event = self.inbox.get(timeout=3)
            if event["type"] == "response.create":
                return event["response"]

    def test_the_next_question_carries_only_what_the_user_heard_of_an_answer_cut_short(self):
        answer = "一二三四五六七八九十"
        # (the answer's text was complete, what the user heard of it, what the next prompt has, what it has not)
        for completed, heard, kept, dropped in ((True, "一二三四五", "一二三四五", "六七八九十"),
                                               (False, "一二三四五", "一二三四五", "六七八九十"),
                                               (True, "", "这是什么", "一二三"),
                                               (True, None, answer, None)):
            with self.subTest(completed=completed, heard=heard):
                client, received, drain = self.connected()
                self.addCleanup(client.close)
                client.text("这是什么", "ask")
                request = self.created()
                self.reply("response.created", response={"id": "first", "metadata": request["metadata"]})
                self.reply("response.output_text.delta", response_id="first",
                           delta=json.dumps(["say", answer], ensure_ascii=False) + "\n")
                self.assertTrue(support.wait_for(lambda: any(getattr(e, "op", "") == "say" for e in received)))
                if completed:
                    self.reply("response.done", response={"id": "first", "status": "completed"})
                    self.assertTrue(support.wait_for(lambda: any(isinstance(e, provider.Say) and e.final for e in received)))
                client.interrupt(heard)
                client.text("那旁边那个呢", "ask")
                prompt = self.created()["input"][-1]["content"][0]["text"]
                client.close()
                self.assertIn("Prior context", prompt)
                self.assertIn(kept, prompt)
                if dropped:
                    self.assertNotIn(dropped, prompt)

    def test_close_leaves_no_thread_of_the_client(self):
        before = set(threading.enumerate())
        client, received, drain = self.connected()
        self.assertTrue(support.wait_for(lambda: any(t.name == "live-read" for t in threading.enumerate())))
        client.close()
        drain.join(1)
        self.assertFalse(drain.is_alive())
        self.assertTrue(support.wait_for(lambda: not set(threading.enumerate()) - before, timeout=1),
                        set(threading.enumerate()) - before)
