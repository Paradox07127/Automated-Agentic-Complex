"""POST /voice/test: which key goes to which address, and a check that ends when the service does not answer."""
from argparse import Namespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import serve_in_thread  # noqa: E402
from api.handler import Handler  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from test_openai_speech_engine import FakeService  # noqa: E402
from voice.speech import SpeechRelay, endpoint  # noqa: E402
from voice.voice_provider import make_provider  # noqa: E402
from voice.voice_test import check  # noqa: E402

STREAM = [{"event": "speech.begin", "schema": "endfield-speech-timeline-v2",
           "clock": {"sample_rate": 48000}, "format": "pcm_s16le", "channels": 1},
          {"event": "audio", "start_sample": 0, "samples": 4, "pcm_base64": "AAAAAAAAAAA="},
          {"event": "audio", "start_sample": 4, "samples": 4, "pcm_base64": "AAAAAAAAAAA="},
          {"event": "complete", "total_samples": 8}]


class FakeTTS(ThreadingHTTPServer):
    def __init__(self):
        self.blocked = False  # its speech reply waits for release
        self.auth = []  # each request's Authorization
        self.release = threading.Event()
        super().__init__(("127.0.0.1", 0), _TTSHandler)
        self.url = f"http://127.0.0.1:{self.server_port}/tts"


class _TTSHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.server.auth.append(self.headers.get("Authorization"))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"status":"running"}')

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.server.auth.append(self.headers.get("Authorization"))
        if self.server.blocked:
            self.server.release.wait(2)
        try:
            self.send_response(200)
            self.end_headers()
            for line in STREAM:
                self.wfile.write((json.dumps(line) + "\n").encode())
        except OSError:
            pass


class Case(unittest.TestCase):
    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), "hook-token", "ui-token", events_token="events-token")
        self.addCleanup(self.server.server_close)

    def serve(self, service):
        thread = serve_in_thread(service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(service.server_close)
        self.addCleanup(service.shutdown)
        return service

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


class TypedTokenRouteTest(Case):
    """POST /voice/test with only a token tests the running service with that token; the saved one stays."""

    def setUp(self):
        super().setUp()
        self.tts = self.serve(FakeTTS())
        self.addCleanup(self.tts.release.set)
        self.server.speech = SpeechRelay(self.tts.url, epoch=1, character="voice_a", language="zh",
                                         token="saved-token")

    def test_the_token_on_screen_is_the_one_tested(self):
        status, reply = self.request({"token": "typed-token"})
        self.assertEqual((status, reply["ok"]), (200, True), reply)
        self.assertEqual(set(self.tts.auth), {"Bearer typed-token"})
        self.assertEqual(self.server.speech.token, "saved-token")
        self.request({})
        self.assertEqual(self.tts.auth[-1], "Bearer saved-token")

    def test_a_service_that_does_not_answer_ends_as_a_timeout(self):
        self.tts.blocked = True
        self.assertEqual(check(endpoint(self.tts.url, "token"), "voice_a", "zh", timeout=.05),
                         {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "timeout"})


class OpenAiRouteTest(Case):
    """POST /voice/test under openai_speech, built as main() builds it, before she has a voice there: no relay runs."""

    def setUp(self):
        super().setUp()
        self.service = self.serve(FakeService())
        self.url = f"http://127.0.0.1:{self.service.server_port}/kokoro"
        bindings = Namespace(voice_provider="openai_speech", voice=lambda c: ("voice_a", "zh"), package=lambda c: c,
                             interface=lambda c, name: None)
        voice = make_provider(Namespace(tts_openai_url=self.url), bindings, "aster", 1, "saved-token")
        self.server.bindings, self.server.character, self.server.voice = bindings, "aster", voice
        self.server.speech = voice.relay()
        self.server.character_voice_enabled = True
        self.server.tts_urls = {"tts_openai": self.url}
        self.save("saved-token")

    def save(self, token):
        self.server.tts_credentials = {"tts_openai": Namespace(get=lambda: token)}

    def test_a_key_that_cannot_be_a_header_is_refused_without_quoting_it(self):
        secret = "sk-SECRETKEYVALUE"
        for key in (f"sk-abc\n{secret}", f"sk-abc\r{secret}", f"sk-abc\x00{secret}", f"sk-中{secret}"):
            for typed in (True, False):
                with self.subTest(key=key, typed=typed):
                    self.save("saved-token" if typed else key)
                    stderr = io.StringIO()
                    with patch("sys.stderr", stderr), self.assertNoLogs(level="DEBUG"):
                        reply = self.request({"token": key} if typed else {})
                    self.assertEqual(reply, (200, {"ok": False, "first_audio_ms": None, "total_ms": None,
                                                   "reason": "invalid_token"}))
                    self.assertNotIn(secret, json.dumps(reply, ensure_ascii=False) + stderr.getvalue())
        self.assertEqual(check(endpoint(self.url, f"sk-abc\n{secret}"), "voice_a", "zh")["reason"], "invalid_token")
        self.assertEqual(self.service.requests, [])

    def test_the_saved_key_does_not_go_to_another_address(self):
        other = self.serve(FakeService())
        self.assertEqual(self.request({"url": f"http://127.0.0.1:{other.server_port}/kokoro"}),
                         (503, {"error": "no_tts"}))
        self.assertEqual((other.requests, self.service.requests), ([], []))


if __name__ == "__main__":
    unittest.main()
