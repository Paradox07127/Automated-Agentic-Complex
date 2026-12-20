from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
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

    def test_unauthorized(self):
        result = self.check(self.tts(status=401).url, "wrong-token", "voice_a", "zh")
        self.assertEqual(result, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "http_401"})

    def test_invalid_lines_and_missing_complete(self):
        for lines in ([b"not json\n"], stream()[:-1], [stream()[0], {"event": "cancelled"}]):
            with self.subTest(lines=lines):
                self.assertEqual(self.check_lines(lines)["reason"], "bad_stream")

    def test_timeout(self):
        result = self.check(self.tts(blocked=True).url, "token", "voice_a", "zh", timeout=.05)
        self.assertEqual(result, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "timeout"})

    def test_an_engine_stream_passes_only_by_the_same_rule(self):
        from voice.providers.base import C2Line
        from voice.voice_test import synthesized

        class Engine:
            kind, provider = "remote", "gsv_remote"

            def __init__(self, lines):
                self.lines = lines

            def synthesize_clause(self, request):
                stream = iter(C2Line(line) for line in self.lines)
                return type("Stream", (), {"__iter__": lambda s: stream, "close": lambda s: None})()

        for lines, ok in ((stream(), True), ([{"event": "complete", "total_samples": 0}], False),
                          (stream()[:1] + stream()[2:], False)):
            with self.subTest(lines=lines):
                self.assertEqual(synthesized(Engine(lines), None)["ok"], ok)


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
