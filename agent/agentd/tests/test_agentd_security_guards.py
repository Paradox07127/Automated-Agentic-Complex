"""Focused unit tests for agentd HTTP caps, redirect auth stripping, CLI URL validation, and bounded caches."""
import http.client
import io
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon.main import parse_args  # noqa: E402
from mocap.service import MAX_HEALTH_BYTES, MocapClient, ServiceError, _MocapRedirect  # noqa: E402
from voice import voice_test  # noqa: E402
from voice.providers import gsv_api  # noqa: E402
from voice.speech import MAX_BODY  # noqa: E402


class MocapClientSecurityTests(unittest.TestCase):
    def test_cross_origin_redirect_strips_authorization_and_same_origin_keeps_it(self):
        handler = _MocapRedirect()
        req = urllib.request.Request("https://a.example/v1/health", headers={"Authorization": "Bearer secret"})
        cross = handler.redirect_request(req, None, 302, "Found", {}, "https://b.example/v1/health")
        self.assertIsNone(cross.get_header("Authorization"))
        same = handler.redirect_request(req, None, 302, "Found", {}, "https://a.example/v2/health")
        self.assertEqual(same.get_header("Authorization"), "Bearer secret")

    def test_health_response_size_is_capped(self):
        client = MocapClient()
        oversized = io.BytesIO(b"{" + b" " * (MAX_HEALTH_BYTES + 16))
        with patch.object(client._opener, "open", return_value=oversized), \
                self.assertRaises(ServiceError) as caught:
            client.health("https://mocap.example", "tok")
        self.assertEqual(caught.exception.reason, "mocap_response_too_large")


class CliUrlValidationTests(unittest.TestCase):
    def test_tts_flags_reject_malformed_urls(self):
        import contextlib
        for option in ("--tts-url", "--tts_api-url", "--tts_openai-url", "--tts_breeze-url"):
            for bad in ("ftp://voice.example", "http://voice.example:9880", "http://user:pw@127.0.0.1:9880",
                        "https://voice.example?token=1"):
                with self.subTest(option=option, bad=bad), contextlib.redirect_stderr(io.StringIO()), \
                        self.assertRaises(SystemExit):
                    parse_args([option, bad])


class VoiceResponseCapTests(unittest.TestCase):
    def test_voice_test_check_rejects_oversized_line(self):
        class FakeResp:
            status = 200
            def readline(self, limit=-1):
                return b"a" * (limit if limit > 0 else 10)
        class FakeConn:
            def close(self): pass
        with patch.object(voice_test, "connect", return_value=FakeConn()), \
                patch.object(voice_test, "health", return_value=200), \
                patch.object(voice_test, "request_stream", return_value=FakeResp()):
            res = voice_test.check("http://127.0.0.1:9888", None, "c", "zh")
        self.assertFalse(res["ok"])
        self.assertEqual(res["reason"], voice_test.BAD_STREAM)

    def test_gsv_api_status_caps_body_read(self):
        class FakeResp:
            status = 200
            def read(self, amt=None):
                return b"x" * (MAX_BODY + 1 if amt is None else amt)
        class FakeConn:
            def request(self, *a, **k): pass
            def getresponse(self): return FakeResp()
        with self.assertRaises(http.client.HTTPException):
            gsv_api._status(FakeConn(), "", None, "/health")


if __name__ == "__main__":
    unittest.main()
