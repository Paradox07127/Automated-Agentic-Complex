"""agentd builds its voice through make_provider and shows the provider's state in /diag/state connections.tts."""
import http.client
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.secrets import MemorySecrets
from voice.credential import TtsCredential
from api.handler import Handler  # noqa: E402
from voice.providers.base import AudioChunk, ClauseStream, EngineError  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from support import saved_config  # noqa: E402

TOKENS = {"hook_token": "hook-token", "ui_token": "ui-token", "events_token": "events-token"}

# Runs main(); TEST_BREAK_VOICE makes building the voice provider raise.
MAIN = """
import os, sys
sys.path.insert(0, os.environ["TEST_AGENTD"])
import server
import daemon.main
if os.environ.get("TEST_BREAK_VOICE"):
    def broken(*args, **kwargs):
        raise RuntimeError("voice start fixture")
    daemon.main.make_provider = broken
from infra.secrets import MemorySecrets
server.main(MemorySecrets())
"""


def request(port, method, path, token=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request(method, path, None, {"Authorization": f"Bearer {token}"} if token else {})
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


class SpokenEngine:
    """An engine whose every clause is two samples at 24 kHz, or fails with `fail`; it records the requests."""
    kind, provider, wire_provider = "remote", "gsv_api", "gsv-api"

    def __init__(self):
        self.requests, self.fail = [], None

    def health(self):
        return True, None

    def synthesize_clause(self, request):
        self.requests.append(request)
        if self.fail:
            return Failing(self.fail)
        return Chunks([AudioChunk(b"\x01\x00\x02\x00", 24000)])


class Chunks(ClauseStream):
    def __init__(self, items):
        self.items = iter(items)

    def __next__(self):
        return next(self.items)

    def close(self):
        return True


class Failing(Chunks):
    def __init__(self, code):
        self.code = code

    def __next__(self):
        raise EngineError(self.code)


class VoiceSettingsTest(unittest.TestCase):
    def setUp(self):
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), \
                patch.object(AgentdServer, '_tick_loop'):
            self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.addCleanup(self.server.server_close)
        self.server.speech = SpeechRelay("http://127.0.0.1/tts", epoch=1, character="voice_a", language="zh",
                                         token="old-token")
        self.server.voice_kind = "gsv_remote"
        self.server.tts_credentials = {service: TtsCredential(Path(self.enterContext(tempfile.TemporaryDirectory()))
                                                              / f"{service}-token", MemorySecrets())
                                       for service in ("tts", "tts_api", "tts_openai", "tts_breeze")}

    def request(self, path, body, token="ui-token"):
        payload = json.dumps(body).encode()
        auth = f"Authorization: Bearer {token}\r\n" if token else ""
        raw = (f"POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n{auth}Content-Type: application/json\r\n"
               f"Content-Length: {len(payload)}\r\n\r\n").encode() + payload
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def test_voice_test_speaks_through_the_running_engine_without_publishing_audio(self):
        relay = self.server.speech
        relay.engine = engine = SpokenEngine()
        self.server.character = "aster"
        before = relay.lines.stream_state()
        with patch("api.speech.check", create=True) as check:
            status, reply = self.request("/voice/test", {})
        check.assert_not_called()
        self.assertEqual((status, reply["ok"], reply["reason"]), (200, True, None), reply)
        [request] = engine.requests
        self.assertEqual((request.text, request.voice, request.language, request.character),
                         ("你好。", "voice_a", "zh", "aster"))
        self.assertEqual(relay.lines.stream_state(), before)
        self.assertEqual(relay.lines.since(0), [])
        engine.fail = "http_401"
        self.assertEqual(self.request("/voice/test", {}),
                         (200, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "http_401"}))

    def test_the_saved_token_goes_only_to_the_relay_address(self):
        with patch("api.speech.check", create=True, return_value={"ok": False}) as check:
            for url in ("http://tts.example/tts", "http://127.0.0.1:81/tts", "https://127.0.0.1/tts", "http://",
                        "http://127.0.0.1/other", "http://127.0.0.1:80/tts"):
                self.request("/voice/test", {"url": url})
        self.assertEqual([call.args[1] for call in check.call_args_list],
                         [None, None, None, None, "old-token", "old-token"])

    @unittest.skipIf(sys.platform == "win32", "POSIX mode bits, uid or FIFO; on Windows the state directory's DACL protects these files")
    def test_voice_token_is_private_and_replaces_relay_token(self):
        relay = self.server.speech
        with tempfile.TemporaryDirectory() as tmp:
            credential = self.server.tts_credentials["tts"] = TtsCredential(Path(tmp) / "tts-token", MemorySecrets())
            credential.put("old-token")
            self.assertEqual(self.request("/voice/token", {"token": "new-token"}),
                             (200, {"ok": True}))
            self.assertEqual(credential.get(), "new-token")
            self.assertEqual(credential.ref.stat().st_mode & 0o777, 0o600)
            self.assertEqual(relay.token, "new-token")
            self.server.speech = None
            self.assertEqual(self.request("/voice/token", {"token": " next-token\n"}), (200, {"ok": True}))
            self.assertEqual(credential.get(), "next-token")
            self.server.speech = relay
            relay.token = "new-token"
            with patch("api.speech.check", create=True, return_value={"ok": True}) as check:
                self.assertEqual(self.request("/voice/test", {"url": "http://127.0.0.1/tts"}), (200, {"ok": True}))
            check.assert_called_once_with("http://127.0.0.1/tts", "new-token", "voice_a", "zh")

    @unittest.skipIf(sys.platform == "win32", "POSIX mode bits, uid or FIFO; on Windows the state directory's DACL protects these files")
    def test_each_interface_keeps_its_own_token_and_the_running_one_takes_its_own(self):
        relay, credentials = self.server.speech, self.server.tts_credentials
        self.assertEqual(self.request("/voice/token", {"token": "api-token", "service": "tts_api"}), (200, {"ok": True}))
        self.assertEqual(self.request("/voice/token", {"token": "openai-token", "service": "tts_openai"}),
                         (200, {"ok": True}))
        self.assertEqual(self.request("/voice/token", {"token": "breeze-token", "service": "tts_breeze"}),
                         (200, {"ok": True}))
        self.assertEqual([credentials[s].get() for s in ("tts", "tts_api", "tts_openai", "tts_breeze")],
                         [None, "api-token", "openai-token", "breeze-token"])
        self.assertEqual(relay.token, "old-token", "the running relay speaks to the lip-sync service")
        self.server.voice_kind = "openai_speech"
        self.assertEqual(self.request("/voice/token", {"token": "next-openai", "service": "tts_openai"}),
                         (200, {"ok": True}))
        self.assertEqual((credentials["tts_openai"].get(), relay.token), ("next-openai", "next-openai"))
        self.assertEqual(self.request("/voice/token", {"token": "lip-sync"}), (200, {"ok": True}))
        self.assertEqual((credentials["tts"].get(), relay.token), ("lip-sync", "next-openai"))
        self.server.voice_kind = "breeze_api"
        self.assertEqual(self.request("/voice/token", {"token": "next-breeze", "service": "tts_breeze"}),
                         (200, {"ok": True}))
        self.assertEqual((credentials["tts_breeze"].get(), relay.token), ("next-breeze", "next-breeze"))


class VoiceStartupTest(unittest.TestCase):
    def start(self, *extra, **env):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / ".claude").mkdir()
        self.state = home / "state"
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(self.state),
             *saved_config(home, proactive_speech=False, mute=True), "--plugin-off", "screen_awareness",
             "--ledger-root", str(home / "no-ledger"), *extra],
            env={**os.environ, "HOME": str(home), "TEST_AGENTD": str(AGENTD),
                 "AAC_TTS_TOKEN_FILE": str(home / "no-tts.token"), **env},
            # Windows agentd stops at its stdin's EOF: the shell gives it a pipe it closes to stop it.
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.addCleanup(self.stop)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and self.process.poll() is None:
            try:
                runtime = json.loads((self.state / "ui-runtime.json").read_text(encoding="utf-8"))
                self.port, self.ui = int(runtime["base_url"].rsplit(":", 1)[1]), runtime["ui_token"]
                status, body = request(self.port, "GET", "/health")
                if body["status"] == "ok":
                    return body["degraded"], self.tts()
            except OSError:
                pass
            time.sleep(.02)
        self.process.kill()
        self.fail("agentd did not become ready:\n" + self.process.communicate()[0].decode(errors="replace"))

    def tts(self):
        return request(self.port, "GET", "/diag/state", self.ui)[1]["connections"]["tts"]

    def stop(self):
        if self.process.poll() is None:
            if sys.platform == "win32": self.process.stdin.close()
            else: self.process.terminate()
        try:
            self.output = self.process.communicate(timeout=10)[0].decode(errors="replace")
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.output = self.process.communicate()[0].decode(errors="replace")

    def test_with_the_voice_plugin_off_the_voice_is_off_and_says_so(self):
        degraded, tts = self.start("--voice-provider", "gsv_remote", "--tts-url", "http://127.0.0.1:9",
                                   "--plugin-off", "voice")
        self.assertEqual(degraded, [])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "plugin_off"))

    def test_a_start_failure_is_degraded_and_text_only(self):
        degraded, tts = self.start("--tts-url", "http://127.0.0.1:9", TEST_BREAK_VOICE="1")
        self.assertEqual(degraded, ["speech"])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "start_failed"))
        self.stop()
        self.assertIn("voice start fixture", self.output)


if __name__ == "__main__":
    unittest.main()
