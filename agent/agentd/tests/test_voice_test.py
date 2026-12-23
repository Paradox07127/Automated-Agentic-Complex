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
from infra.secrets import ModelError  # noqa: E402
from test_gsv_cpp_engine import Case  # noqa: E402
from test_openai_speech_engine import FakeService, closed_port  # noqa: E402
from test_voice_gsv_cpp_proc import DGPU_AND_IGPU, FAKE_SERVER, FAKE_SIDECAR, FakeProcesses  # noqa: E402
from test_voice_provider import OPENAI_VOICE, Repository, args as provider_args  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.voice_provider import SERVICES, make_provider  # noqa: E402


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

    def test_a_token_on_screen_that_cannot_be_a_header_is_refused_without_quoting_it(self):
        secret = "sk-SECRETKEYVALUE"
        for key in (f"sk-abc\n{secret}", f"sk-abc\r{secret}", f"sk-abc\x00{secret}", f"sk-中{secret}"):
            with self.subTest(key=key):
                before, stderr = len(self.tts.requests), io.StringIO()
                with patch("sys.stderr", stderr):
                    status, reply = self.request({"token": key})
                self.assertEqual((status, reply["ok"], reply["reason"]), (200, False, "invalid_token"), reply)
                self.assertNotIn(secret, json.dumps(reply, ensure_ascii=False) + stderr.getvalue())
                self.assertEqual(len(self.tts.requests), before)


class Saved:
    def __init__(self, token):
        self.token = token

    def get(self):
        return self.token


class OpenAiRouteTest(unittest.TestCase):
    """POST /voice/test under openai_speech, built as main() builds it: without her voice there is no relay, and the
    test asks GET /v1/models at the saved address; with it the test line is synthesized."""

    def setUp(self):
        with patch.object(AgentdServer, "server_bind"), patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), "hook-token", "ui-token", events_token="events-token")
        self.addCleanup(self.server.server_close)
        self.service = self.fake()
        self.url = f"http://127.0.0.1:{self.service.server_port}/kokoro"

    def fake(self):
        service = FakeService()
        thread = serve_in_thread(service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(service.server_close)
        self.addCleanup(service.shutdown)
        return service

    def build(self, provider="openai_speech", openai=None, api=None, url=None):
        bindings = Repository({"aster": ("voice_a", "zh")}, provider, api, openai)
        url = url or self.url
        given = provider_args(tts_openai_url=url, tts_api_url=url)
        service = SERVICES[provider]
        voice = make_provider(given, bindings, "aster", 1, "saved-token")
        self.server.bindings, self.server.character, self.server.voice = bindings, "aster", voice
        self.server.speech = voice.relay()
        self.server.character_voice_enabled = True
        self.server.tts_urls = {service: url}
        self.server.tts_credentials = {service: Saved("saved-token")}

    request = LocalEngineRouteTest.request

    def unvoiced(self, reason):
        return 200, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": reason}

    def test_a_service_that_answers_without_her_voice_says_no_voice_is_chosen(self):
        self.build()
        self.assertIsNone(self.server.speech)
        self.assertEqual(self.request({}), self.unvoiced("unsupported:no_openai_voice"))
        self.assertEqual(self.service.requests, [("GET", "/kokoro/v1/models", None, "Bearer saved-token")])

    def test_a_refused_key_missing_models_and_a_dead_address_are_said_as_the_probe_names_them(self):
        for status, reason in ((401, "http_401"), (403, "http_403"), (404, "http_404"), (500, "http_500")):
            with self.subTest(status=status):
                self.build()
                self.service.statuses["/kokoro/v1/models"] = status
                self.assertEqual(self.request({}), self.unvoiced(reason))
        self.build(url=f"http://127.0.0.1:{closed_port()}")
        self.assertEqual(self.request({}), self.unvoiced("unreachable"))

    def test_the_key_on_screen_is_the_one_sent(self):
        self.build()
        self.request({"token": "typed-token"})
        self.assertEqual([auth for *_, auth in self.service.requests], ["Bearer typed-token"])

    def test_an_unreadable_saved_key_is_said_and_nothing_is_sent(self):
        self.build()

        class Locked:
            def get(self):
                raise ModelError("secret_store_unavailable")

        self.server.tts_credentials = {"tts_openai": Locked()}
        self.assertEqual(self.request({}), self.unvoiced("secret_store_unavailable"))
        self.assertEqual(self.service.requests, [])

    def test_a_key_that_cannot_be_a_header_is_refused_without_quoting_it(self):
        secret = "sk-SECRETKEYVALUE"
        for key in (f"sk-abc\n{secret}", f"sk-abc\r{secret}", f"sk-abc\x00{secret}", f"sk-中{secret}"):
            for typed in (True, False):
                with self.subTest(key=key, typed=typed):
                    self.build()
                    if not typed:
                        self.server.tts_credentials = {"tts_openai": Saved(key)}
                    stderr = io.StringIO()
                    with patch("sys.stderr", stderr), self.assertNoLogs(level="DEBUG"):
                        reply = self.request({"token": key} if typed else {})
                    self.assertEqual(reply, self.unvoiced("invalid_token"))
                    self.assertNotIn(secret, json.dumps(reply, ensure_ascii=False) + stderr.getvalue())
                    self.assertEqual(self.service.requests, [])
        from voice.voice_test import check
        self.assertEqual(check(self.url, f"sk-abc\n{secret}", "voice_a", "zh")["reason"], "invalid_token")
        self.assertEqual(self.service.requests, [])

    def test_the_saved_key_does_not_go_to_another_address(self):
        self.build()
        other = self.fake()
        self.assertEqual(self.request({"url": f"http://127.0.0.1:{other.server_port}/kokoro"}),
                         (503, {"error": "no_tts"}))
        self.assertEqual((other.requests, self.service.requests), ([], []))

    def test_with_her_voice_the_test_line_is_synthesized(self):
        self.build(openai={"aster": dict(OPENAI_VOICE)})
        status, reply = self.request({})
        self.assertEqual((status, reply["ok"], reply["reason"]), (200, True, None), reply)
        self.assertEqual([(method, path) for method, path, *_ in self.service.requests],
                         [("GET", "/kokoro/v1/models"), ("POST", "/kokoro/v1/audio/speech")])

    def test_another_interface_without_her_voice_has_no_relay_to_test(self):
        self.build("gsv_api")
        self.assertEqual(self.request({}), (503, {"error": "no_tts"}))
        self.assertEqual(self.service.requests, [])


if __name__ == "__main__":
    unittest.main()
