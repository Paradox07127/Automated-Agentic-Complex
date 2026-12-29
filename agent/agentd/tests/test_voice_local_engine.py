"""A local engine's refusal: the log line it writes masks a credential in the server's body and keeps the rest."""
from http.client import HTTPResponse
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402
from voice.providers.base import EngineError  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine  # noqa: E402
from voice.providers.local_engine import refused  # noqa: E402
from voice.providers.local_proc import READY  # noqa: E402


class RefusedTest(unittest.TestCase):
    def test_a_post_refusal_does_not_log_a_key_cut_in_the_middle(self):
        body = b" " * 770 + b"retry later sk-proj-abcdefghijklmnopqrstuvwxyz0123"
        relay = support.speech_relay("http://localhost", 1,
                                     engine=lambda r: BreezeApiEngine(r, Mock(), lambda *_: (Path(__file__), "ref", Path(__file__))))
        processes = Mock()
        processes.wait_for.return_value = Mock(state=READY, url="http://localhost", token=None)
        local = GsvCppEngine(Mock(), processes, None)
        with patch("voice.providers.gsv_cpp.voice_clip", return_value=(Path(__file__), "ref")), \
                patch("voice.providers.gsv_cpp.register"), patch("voice.providers.gsv_cpp.get", return_value=Mock(status=200)):
            for engine in (relay.engine, local):
                with self.subTest(engine=engine.provider), patch("voice.providers.local_engine.connect") as connect:
                    sock = Mock()
                    sock.makefile.return_value = io.BytesIO(b"HTTP/1.1 500 Error\r\n\r\n" + body)
                    response = HTTPResponse(sock)
                    response.begin()
                    connect.return_value.getresponse.return_value = response
                    stream = engine.synthesize_clause(relay.request("你好。"))
                    self.addCleanup(stream.close)
                    with self.assertLogs("voice.providers.local_engine") as logs, self.assertRaisesRegex(EngineError, "http_500"):
                        next(stream)
                    self.assertIn("retry later", logs.output[0])
                    self.assertNotIn("abcdefgh", logs.output[0])

    def test_the_logged_reason_masks_a_credential_and_keeps_plain_words(self):
        for body, logged, hidden in ((b"invalid token sk-proj-abcdefghijklmnopqrstuvwxyz0123\nretry later",
                                      "invalid token [", "abcdefghijklmnopqrstuvwxyz0123"),
                                     (b"model not loaded:\n  voice_b2 (port 9880, 3 retries)",
                                      "model not loaded: voice_b2 (port 9880, 3 retries)", None),
                                     (b" " * 770 + b"retry later sk-proj-abcdefghijklmnopqrstuvwxyz0123",
                                      "retry later", "abcdefgh")):
            with self.subTest(body=body[:20]), self.assertLogs("voice.providers.local_engine") as logs:
                self.assertEqual(refused("gsv_server", "POST", "/tts?x=1", 500, body).code, "http_500")
            [line] = logs.output
            self.assertIn(f"gsv_server POST /tts: http_500 {logged}", line)
            if hidden is not None:
                self.assertNotIn(hidden, line)
                self.assertIn("retry later", line)
