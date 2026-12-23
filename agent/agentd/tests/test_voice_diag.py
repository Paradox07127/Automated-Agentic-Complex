"""A saved voice token stays private and goes only to its own service; agentd starts when its voice cannot."""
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
from voice.speech import SpeechRelay  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from support import assert_private, saved_config  # noqa: E402

TOKENS = {"hook_token": "hook-token", "ui_token": "ui-token", "events_token": "events-token"}

# Runs main() with a voice provider that cannot be built.
MAIN = """
import os, sys
sys.path.insert(0, os.environ["TEST_AGENTD"])
import server
import daemon.start_voice
def broken(*args, **kwargs):
    raise RuntimeError("voice start fixture")
daemon.start_voice.make_provider = broken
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

    def test_the_saved_token_goes_only_to_the_relay_address(self):
        with patch("api.speech.check", create=True, return_value={"ok": False}) as check:
            for url in ("http://tts.example/tts", "http://127.0.0.1:81/tts", "https://127.0.0.1/tts", "http://",
                        "http://127.0.0.1/other", "http://127.0.0.1:80/tts"):
                self.request("/voice/test", {"url": url})
        self.assertEqual([call.args[0].token for call in check.call_args_list],
                         [None, None, None, "old-token", "old-token"])

    def test_voice_token_is_private_and_replaces_relay_token(self):
        relay = self.server.speech
        with tempfile.TemporaryDirectory() as tmp:
            make_private_dir(tmp)  # as agentd makes its state directory
            credential = self.server.tts_credentials["tts"] = TtsCredential(Path(tmp) / "tts-token", MemorySecrets())
            credential.put("old-token")
            self.assertEqual(self.request("/voice/token", {"token": "new-token"}),
                             (200, {"ok": True}))
            self.assertEqual(credential.get(), "new-token")
            assert_private(self, credential.ref)
            self.assertEqual(relay.token, "new-token")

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
    def start(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        (home / ".claude").mkdir()
        self.state = home / "state"
        self.process = subprocess.Popen(
            [sys.executable, "-I", "-c", MAIN, "--port", "0", "--state-dir", str(self.state),
             *saved_config(home, proactive_speech=False, mute=True), "--plugin-off", "screen_awareness",
             "--ledger-root", str(home / "no-ledger"), "--tts-url", "http://127.0.0.1:9"],
            env={**os.environ, "HOME": str(home), "TEST_AGENTD": str(AGENTD),
                 "AAC_TTS_TOKEN_FILE": str(home / "no-tts.token")},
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
                    return body["degraded"], request(self.port, "GET", "/diag/state", self.ui)[1]["connections"]["tts"]
            except OSError:
                pass
            time.sleep(.02)
        self.process.kill()
        self.fail("agentd did not become ready:\n" + self.process.communicate()[0].decode(errors="replace"))

    def stop(self):
        if self.process.poll() is None:
            if sys.platform == "win32": self.process.stdin.close()
            else: self.process.terminate()
        try:
            self.output = self.process.communicate(timeout=10)[0].decode(errors="replace")
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.output = self.process.communicate()[0].decode(errors="replace")

    def test_a_start_failure_is_degraded_and_text_only(self):
        degraded, tts = self.start()
        self.assertEqual(degraded, ["speech"])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "start_failed"))
        self.stop()
        self.assertIn("voice start fixture", self.output)


if __name__ == "__main__":
    unittest.main()
