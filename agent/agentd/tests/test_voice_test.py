from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import socket
import sys
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import serve_in_thread  # noqa: E402
from api.handler import Handler  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from test_gsv_cpp_engine import Case  # noqa: E402
from test_voice_gsv_cpp_proc import DGPU_AND_IGPU, FAKE_SERVER, FAKE_SIDECAR, FakeProcesses  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402


def stream():
    return [
        {"event": "speech.begin", "schema": "endfield-speech-timeline-v2",
         "clock": {"sample_rate": 48000}, "format": "pcm_s16le", "channels": 1},
        {"event": "audio", "start_sample": 0, "samples": 4, "pcm_base64": "AAAAAAAAAAA="},
        {"event": "audio", "start_sample": 4, "samples": 4, "pcm_base64": "AAAAAAAAAAA="},
        {"event": "complete", "total_samples": 8},
    ]


class FakeTTS(ThreadingHTTPServer):
    def __init__(self, lines=None, status=200, health_status=200, blocked=False, health_stalls=False):
        self.lines = stream() if lines is None else lines
        self.status, self.health_status, self.blocked = status, health_status, blocked
        self.health_stalls = health_stalls  # its health body never comes
        self.requests = []
        self.release = threading.Event()
        super().__init__(("127.0.0.1", 0), _TTSHandler)
        self.url = f"http://127.0.0.1:{self.server_port}/tts"


class _TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.server.requests.append(("GET", self.path, self.headers.get("Authorization"), None))
        self.send_response(self.server.health_status)
        if self.server.health_stalls:
            self.send_header("Content-Length", "1000000")
            self.end_headers()
            self.wfile.flush()
            self.server.release.wait(2)
            return
        self.end_headers()
        self.wfile.write(b'{"status":"running"}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path, self.headers.get("Authorization"), body))
        if self.server.blocked:
            self.server.release.wait(2)
        try:
            self.send_response(self.server.status)
            self.end_headers()
            if self.server.status == 200:
                for line in self.server.lines:
                    self.wfile.write(line if isinstance(line, bytes) else (json.dumps(line) + "\n").encode())
                    self.wfile.flush()
        except OSError:
            pass


class VoiceCheckTest(unittest.TestCase):
    def test_audio_without_pcm_fails_before_first_audio(self):
        for pcm in (None, "", "AA=="):
            with self.subTest(pcm=pcm):
                lines = stream()
                if pcm is None:
                    del lines[1]["pcm_base64"]
                else:
                    lines[1]["pcm_base64"] = pcm
                self.assertEqual(self.check_lines(lines),
                                 {"ok": False, "reason": "bad_stream", "first_audio_ms": None, "total_ms": None})

    def setUp(self):
        from voice.voice_test import check
        self.check = check

    def tts(self, **options):
        tts = FakeTTS(**options)
        self.addCleanup(tts.server_close)
        thread = serve_in_thread(tts)
        self.addCleanup(thread.join, 2)
        self.addCleanup(tts.shutdown)
        self.addCleanup(tts.release.set)
        return tts

    def check_lines(self, lines):
        health, response = io.BytesIO(b'{}'), io.BytesIO(b"".join(
            line if isinstance(line, bytes) else (json.dumps(line) + "\n").encode() for line in lines))
        health.status = response.status = 200
        with patch("voice.voice_test.http.client.HTTPConnection") as connection:
            connection.return_value.getresponse.side_effect = [health, response]
            return self.check("http://127.0.0.1:9", "token", "voice_a", "zh")

    def test_valid_v2_stream_and_clause_request(self):
        tts = self.tts()
        before = int(time.time() * 1000)
        result = self.check(tts.url + "/", "test-token", "voice_b", "ja")
        self.assertEqual(set(result), {"ok", "first_audio_ms", "total_ms", "reason"})
        self.assertTrue(result["ok"])
        self.assertIsNone(result["reason"])
        self.assertIsInstance(result["first_audio_ms"], int)
        self.assertGreaterEqual(result["first_audio_ms"], 0)
        self.assertGreaterEqual(result["total_ms"], result["first_audio_ms"])
        self.assertEqual([(method, path) for method, path, _, _ in tts.requests],
                         [("GET", "/tts/health"), ("POST", "/tts/speech_stream")])
        self.assertEqual(tts.requests[-1][2], "Bearer test-token")
        body = tts.requests[-1][3]
        self.assertEqual(set(body), {"character", "language", "text", "accelerated",
                                    "session_epoch", "turn_id", "speech_id", "expires_at_ms", "utterance_id",
                                    "clause_id", "clause_index", "spoken_text_revision", "voice_profile_id",
                                    "interrupt_policy", "turn_generation", "trace_id"})
        self.assertEqual((body["character"], body["language"]), ("voice_b", "ja"))
        self.assertTrue(body["text"])
        self.assertLessEqual(len(body["text"]), 50)
        self.assertIs(body["accelerated"], True)
        self.assertEqual((body["clause_index"], body["spoken_text_revision"], body["turn_generation"]), (0, 1, 0))
        self.assertEqual(body["interrupt_policy"], "immediate")
        self.assertEqual(body["voice_profile_id"], "voice_b.ja.default")
        self.assertGreater(body["expires_at_ms"], before)
        for field in ("session_epoch", "turn_id", "speech_id", "utterance_id", "clause_id", "trace_id"):
            self.assertIsInstance(body[field], str)
            self.assertTrue(body[field])

    def test_v1_stream_with_optional_segment_and_cues(self):
        lines = stream()
        lines[0]["schema"] = "endfield-speech-timeline-v1"
        lines.insert(1, {"event": "segment"})
        lines.insert(-1, {"event": "cues"})
        self.assertTrue(self.check_lines(lines)["ok"])

    def test_unauthorized(self):
        result = self.check(self.tts(status=401).url, "wrong-token", "voice_a", "zh")
        self.assertEqual(result, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "http_401"})

    def test_http_errors_from_health_and_speech(self):
        for options in ({"status": 503}, {"health_status": 503}):
            with self.subTest(options=options):
                tts = self.tts(**options)
                self.assertEqual(self.check(tts.url, "token", "voice_a", "zh")["reason"], "http_503")
                if "health_status" in options:
                    self.assertEqual(len(tts.requests), 1)

    def test_a_health_error_is_its_status_without_waiting_for_its_body(self):
        tts = self.tts(health_status=502, health_stalls=True)
        self.assertEqual(self.check(tts.url, "token", "voice_a", "zh", timeout=.5)["reason"], "http_502")

    def test_audio_gap(self):
        lines = stream()
        lines[2]["start_sample"] = 5
        result = self.check(self.tts(lines=lines).url, "token", "voice_a", "zh")
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "bad_stream")
        self.assertIsInstance(result["first_audio_ms"], int)
        self.assertIsNone(result["total_ms"])

    def test_invalid_url(self):
        for url in ("ftp://x", "http://localhost:invalid", "https://user:pw@tts.example"):
            with self.subTest(url=url):
                self.assertEqual(self.check(url, "token", "voice_a", "zh"),
                                 {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "invalid_url"})

    def test_closed_port_is_unreachable(self):
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        result = self.check(f"http://127.0.0.1:{port}", "token", "voice_a", "zh")
        self.assertEqual(result, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "unreachable"})

    def test_invalid_begin(self):
        for change in ({"event": "audio"}, {"clock": {"sample_rate": 24000}}):
            with self.subTest(change=change):
                lines = stream()
                lines[0].update(change)
                self.assertEqual(self.check_lines(lines)["reason"], "bad_stream")

    def test_invalid_lines_and_missing_complete(self):
        for lines in ([b"not json\n"], stream()[:-1], [stream()[0], {"event": "cancelled"}]):
            with self.subTest(lines=lines):
                self.assertEqual(self.check_lines(lines)["reason"], "bad_stream")

    def test_invalid_sample_counts(self):
        for index, change in ((1, {"samples": -4}), (3, {"total_samples": 7})):
            with self.subTest(index=index, change=change):
                lines = stream()
                lines[index].update(change)
                self.assertEqual(self.check_lines(lines)["reason"], "bad_stream")

    def test_timeout(self):
        result = self.check(self.tts(blocked=True).url, "token", "voice_a", "zh", timeout=.05)
        self.assertEqual(result, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "timeout"})

    def test_sample_sentence_follows_language(self):
        for lang, expected in (("en", "Hello."), ("ja", "こんにちは。"), ("zh", "你好。"), ("zh-Hans", "你好。")):
            with self.subTest(lang=lang):
                health, response = io.BytesIO(b"{}"), io.BytesIO(
                    b"".join((json.dumps(line) + "\n").encode() for line in stream()))
                health.status = response.status = 200
                with patch("voice.voice_test.http.client.HTTPConnection") as connection:
                    connection.return_value.getresponse.side_effect = [health, response]
                    self.assertTrue(self.check("http://127.0.0.1:9", "token", "voice_a", lang)["ok"])
                    sent = [c.args[2] for c in connection.return_value.request.call_args_list if c.args[0] == "POST"][0]
                    self.assertEqual(json.loads(sent)["text"], expected)


class LocalEngineRouteTest(Case):
    """POST /voice/test with the local gsv.cpp engine synthesizes its test line through that engine."""

    def setUp(self):
        super().setUp()
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), "hook-token", "ui-token", events_token="events-token")
        self.addCleanup(self.server.server_close)

    def local(self, **env):
        procs = FakeProcesses(FAKE_SERVER, sys.executable, FAKE_SIDECAR, models_dir=self.base.root,
                              library_dir=self.repository.catalog.parent, state_dir=self.state_dir,
                              env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": DGPU_AND_IGPU, **env})
        self.addCleanup(procs.stop)
        self.server.speech = SpeechRelay(None, epoch=1, character="voiced", language="zh", token="saved-token",
                                         package="voiced",
                                         engine=lambda relay: GsvCppEngine(self.base, procs, self.repository, "v5turbo"))
        return procs

    def records(self, who):
        if not self.record.exists():
            return []
        return [r for r in map(json.loads, self.record.read_text(encoding="utf-8").splitlines()) if r["who"] == who]

    def request(self, body):
        payload = json.dumps(body).encode()
        raw = (f"POST /voice/test HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ui-token\r\n"
               f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n\r\n").encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def test_the_test_line_is_synthesized_by_the_local_engine(self):
        self.local()
        status, reply = self.request({})
        self.assertEqual(status, 200, reply)
        self.assertEqual(set(reply), {"ok", "first_audio_ms", "total_ms", "reason"})
        self.assertTrue(reply["ok"], reply)
        self.assertIsNone(reply["reason"])
        self.assertIsInstance(reply["first_audio_ms"], int)
        self.assertGreaterEqual(reply["total_ms"], reply["first_audio_ms"])
        [tts] = self.records("tts")
        self.assertEqual((tts["body"]["text"], tts["body"]["voice"]), ("你好。", self.voice_name()))
        self.assertEqual(self.server.speech.lines.since(0), [], "the test line never reaches the renderer")

    def test_a_base_model_not_on_disk_is_the_reason(self):
        self.local()
        self.base.name = "absent"
        self.assertEqual(self.request({}), (200, {"ok": False, "first_audio_ms": None, "total_ms": None,
                                                  "reason": "base_not_ready"}))
        self.assertEqual(self.records("server"), [], "nothing starts without the base model")

    def test_an_engine_failure_is_the_reason(self):
        self.local(FAKE_GSV_TTS_STATUS="503")
        self.assertEqual(self.request({}), (200, {"ok": False, "first_audio_ms": None, "total_ms": None,
                                                  "reason": "http_503"}))

    def test_a_given_address_is_tested_without_the_saved_token(self):
        self.local()
        reply = {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "unreachable"}
        with patch("api.speech.check", return_value=reply) as check:
            self.assertEqual(self.request({"url": "http://tts.example/tts"}), (200, reply))
        check.assert_called_once_with("http://tts.example/tts", None, "voiced", "zh")


class TypedTokenRouteTest(unittest.TestCase):
    """POST /voice/test with only a token tests the running service with that token; the saved one stays."""

    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), "hook-token", "ui-token", events_token="events-token")
        self.addCleanup(self.server.server_close)
        self.tts = VoiceCheckTest.tts(self)
        self.server.speech = SpeechRelay(self.tts.url, epoch=1, character="voice_a", language="zh",
                                         token="saved-token")

    request = LocalEngineRouteTest.request

    def test_the_token_on_screen_is_the_one_tested(self):
        status, reply = self.request({"token": "typed-token"})
        self.assertEqual((status, reply["ok"]), (200, True), reply)
        self.assertEqual({auth for _, _, auth, _ in self.tts.requests}, {"Bearer typed-token"})
        self.assertEqual(self.server.speech.token, "saved-token")
        self.request({})
        self.assertEqual(self.tts.requests[-1][2], "Bearer saved-token")


if __name__ == "__main__":
    unittest.main()
