"""Focused unit tests for agentd HTTP caps, redirect auth stripping, CLI URL validation, and bounded caches."""
import asyncio
import http.client
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.harness.claude_runner import ClaudeRunner, MAX_SEEN_TOOL_IDS, TOOL_PREFIX  # noqa: E402
from character_agent.harness.pi_transport import RUNNER as PI_RUNNER  # noqa: E402
from character_agent.harness.transport import MAX_SEEN_IDS, ManagedRunnerSession  # noqa: E402
from daemon.agentd_server import _BoundedSet  # noqa: E402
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
            for bad in ("ftp://voice.example", "http://user:pw@127.0.0.1:9880", "https://voice.example?token=1"):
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


class BoundedMemoryTests(unittest.TestCase):
    def test_bounded_set_evicts_oldest_past_cap(self):
        seen = _BoundedSet(maxsize=4)
        for i in range(6):
            seen.add(f"t{i}")
        self.assertEqual(len(seen), 4)
        self.assertNotIn("t0", seen)
        self.assertNotIn("t1", seen)
        self.assertIn("t5", seen)
        seen.discard("t5")
        self.assertNotIn("t5", seen)
        seen.clear()
        self.assertEqual(len(seen), 0)

    def test_claude_runner_bounds_seen_tool_ids_and_pops_empty_buckets(self):
        runner = ClaudeRunner()
        runner.allowed_names.add("ping")
        run = {"id": "r1", "text_items": [], "text": [], "errors": []}
        for i in range(MAX_SEEN_TOOL_IDS + 20):
            runner.assistant(run, {"id": f"m{i}", "content": [
                {"type": "tool_use", "id": f"tu-{i}", "name": TOOL_PREFIX + "ping", "input": {"n": i}}]}, None)
        self.assertEqual(len(runner.seen_tool_ids), MAX_SEEN_TOOL_IDS)
        self.assertNotIn("tu-0", runner.seen_tool_ids)
        self.assertIn(f"tu-{MAX_SEEN_TOOL_IDS + 19}", runner.seen_tool_ids)
        # Calling mcp_call pops the empty key from tool_ids.
        runner.tool = lambda name, args, tid: asyncio.sleep(0, result={"ok": True})
        runner.tool_ids.clear()
        runner.assistant(run, {"id": "m-pop", "content": [
            {"type": "tool_use", "id": "tu-pop", "name": TOOL_PREFIX + "ping", "input": {"k": "v"}}]}, None)
        self.assertEqual(len(runner.tool_ids), 1)
        asyncio.run(runner.mcp_call("ping", {"k": "v"}))
        self.assertEqual(runner.tool_ids, {})

    def test_transport_bounds_seen_tools_and_permissions(self):
        class DummyConfig:
            def wire(self): return {}
        session = ManagedRunnerSession(DummyConfig(), runner_path=PI_RUNNER)
        for i in range(MAX_SEEN_IDS + 25):
            session._remember_seen(session._seen_tools, ("r1", f"c{i}"))
            session._remember_seen(session._seen_permissions, ("r1", f"p{i}"))
        self.assertEqual(len(session._seen_tools), MAX_SEEN_IDS)
        self.assertEqual(len(session._seen_permissions), MAX_SEEN_IDS)
        self.assertNotIn(("r1", "c0"), session._seen_tools)
        self.assertNotIn(("r1", "p0"), session._seen_permissions)


if __name__ == "__main__":
    unittest.main()
