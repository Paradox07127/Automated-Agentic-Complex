"""POST /voice/test: which key goes to which address."""
from argparse import Namespace
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import support  # noqa: E402
from support import fetch, serve_in_thread  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from test_gsv_api_engine import FakeService as FakeGsv  # noqa: E402
from test_openai_speech_engine import FakeService, VOICE  # noqa: E402
from test_speech import FakeTTS, ServiceEngine  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402
from voice.voice_provider import make_provider  # noqa: E402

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
        return fetch(self.server, "POST", "/voice/test", body)


class TypedTokenRouteTest(Case):
    """POST /voice/test with only a token tests the running service with that token; the saved one stays."""

    def setUp(self):
        super().setUp()
        self.tts = self.serve(FakeTTS())
        self.server.speech = support.speech_relay(f"http://127.0.0.1:{self.tts.server_port}", epoch=1, token="saved-token", engine=ServiceEngine)

    def test_the_token_on_screen_is_the_one_tested(self):
        status, reply = self.request({"token": "typed-token"})
        self.assertEqual((status, reply["ok"]), (200, True), reply)
        self.assertEqual(set(self.tts.auth), {"Bearer typed-token"})
        self.assertEqual(self.server.speech.token, "saved-token")
        self.request({})
        self.assertEqual(self.tts.auth[-1], "Bearer saved-token")


class OpenAiRouteTest(Case):
    """POST /voice/test under openai_speech, built as main() builds it, before she has a voice there: no relay runs."""

    def setUp(self):
        super().setUp()
        self.service = self.serve(FakeService())
        self.url = f"http://127.0.0.1:{self.service.server_port}/kokoro"
        bindings = Namespace(voice_provider="openai_speech", voice_url=self.url, voice=lambda c: ("voice_a", "zh"), package=lambda c: c, repository=None,
                             interface=lambda c, name: None)
        voice = make_provider(Namespace(), bindings, "aster", 1, "saved-token")
        self.server.bindings, self.server.character, self.server.voice = bindings, "aster", voice
        self.server.speech = voice.relay()
        self.server.character_voice_enabled = True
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
        self.assertEqual(self.service.requests, [])

    def test_another_character_can_be_heard_while_she_has_no_voice_there(self):
        self.server.bindings.interface = lambda c, name: {"birch": VOICE}.get(c)
        self.server.voice_tuning = VoiceTuning(self.enterContext(tempfile.TemporaryDirectory()))
        status, reply = fetch(self.server, "POST", "/voice/preview", {"character": "birch", "text": "你好", "tuning": self.server.voice_tuning.get("birch")})
        self.assertEqual((status, reply.get("ok")), (200, True), reply)
        self.assertEqual([(body["voice"], key) for _, path, body, key in self.service.requests if path.endswith("speech")],
                         [(VOICE["voice"], "Bearer saved-token")])


class GsvApiRouteTest(Case):
    """POST /voice/test under gsv_api before she has a voice there: no relay runs."""

    def test_a_missing_voice_is_named_once_the_service_answers_and_an_address_nobody_answers_before_it(self):
        service = self.serve(FakeGsv())
        self.server.character, self.server.character_voice_enabled = "aster", True
        self.server.tts_credentials = {"tts_api": Namespace(get=lambda: None)}
        for own in (("voice_a", "zh"), None):  # her package's voice, which this service cannot use; none at all
            for port, reason in ((service.server_port, "unsupported:no_api_voice"), (9, "unreachable")):
                with self.subTest(own=own, port=port):
                    bindings = Namespace(voice_provider="gsv_api", voice_url=f"http://127.0.0.1:{port}", voice=lambda c: own,
                                         interface=lambda c, name: None)
                    self.server.bindings, self.server.voice = bindings, make_provider(Namespace(), bindings, "aster", 1, None)
                    self.server.speech = self.server.voice.relay()
                    status, reply = self.request({})
                    self.assertEqual((status, reply.get("ok"), reply.get("reason")), (200, False, reason))
