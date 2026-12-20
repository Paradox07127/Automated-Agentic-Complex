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
from types import SimpleNamespace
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
from infra.service_ensure import NEGATIVE, ServiceEnsurer  # noqa: E402
from voice.voice_provider import IDLE, NoVoice, EngineVoice  # noqa: E402
from voice.providers.gsv_cpp_proc import READY, STARTING, GsvCppStatus  # noqa: E402
from support import saved_config, serve_in_thread  # noqa: E402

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


class Clock:
    def __init__(self):
        self.now = 100.0

    def __call__(self):
        return self.now


class DiagTtsTest(unittest.TestCase):
    def setUp(self):
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), \
                patch.object(AgentdServer, '_tick_loop'):
            self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.addCleanup(self.server.server_close)

    def tts(self):
        return self.server._diag_connections()["tts"]

    def test_transition_published_once(self):
        clock = Clock()
        relay = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh")
        self.server.voice = EngineVoice(relay, clock=clock)
        before = self.server.feed.seq
        for kind, attrs in (("speech.failed", {"reason": "unreachable"}),
                            ("speech.failed", {"reason": "unreachable"}),
                            ("speech.finished", {"total_samples": 10}),
                            ("speech.finished", {"total_samples": 10})):
            self.server.on_speech_event(kind, "fixture", attrs)
        events = [e['data'] for e in self.server.feed.since(before) if e['event'] == 'voice_state']
        self.assertEqual([{k:v for k,v in e.items() if k != 'seq'} for e in events], [
            {"provider":"remote-ws", "state":"unreachable", "reason":"unreachable", "retry_after_s":None},
            {"provider":"remote-ws", "state":"ready", "reason":None, "retry_after_s":None}])
        clock.now += IDLE + 1
        self.server.voice.state()
        self.server.voice.state()
        states = [e['data']['state'] for e in self.server.feed.since(before) if e['event'] == 'voice_state']
        self.assertEqual(states, ['unreachable', 'ready', 'cold'])

    def test_default_server_has_no_voice_and_keeps_the_legacy_keys(self):
        self.assertIsInstance(self.server.voice, NoVoice)
        self.assertEqual(self.tts(), {"configured": False, "result": None, "at": None, "provider": "none",
                                      "state": "off", "reason": "not_configured", "retry_after_s": None,
                                      "token_set": False, "processes": {"server": None, "sidecar": None},
                                      "breeze_model": None, "unloaded": False})

    def test_token_set_follows_the_saved_reference(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tts-token"
            credential = TtsCredential(path, MemorySecrets())
            api = TtsCredential(Path(tmp) / "tts_api-token", MemorySecrets())
            self.server.tts_credentials = {"tts": credential, "tts_api": api}
            self.server.voice_kind = "gsv_remote"
            self.assertFalse(self.tts()["token_set"])
            credential.put("secret")
            self.assertTrue(self.tts()["token_set"])
            credential.ref.rename(path.with_suffix(".revoked"))  # the shell revokes it on an address change
            self.assertFalse(self.tts()["token_set"])
            api.put("api-secret")
            self.assertFalse(self.tts()["token_set"], "another interface's token")
            self.server.voice_kind = "gsv_api"
            self.assertTrue(self.tts()["token_set"])
            self.server.voice_kind = "gsv_cpp"
            self.assertFalse(self.tts()["token_set"], "the local engine takes no token")

    def test_speech_events_reach_the_provider_and_the_legacy_result(self):
        relay = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh")
        self.server.voice, self.server.speech = EngineVoice(relay), relay
        self.assertEqual(self.tts(), {"configured": True, "result": None, "at": None, "provider": "remote-ws",
                                      "state": "unknown", "reason": None, "retry_after_s": None, "token_set": False,
                                      "processes": {"server": None, "sidecar": None}, "breeze_model": None,
                                      "unloaded": False})
        self.server.on_speech_event("speech.failed", "s1", {"reason": "unreachable"})
        tts = self.tts()
        self.assertEqual((tts["result"], tts["state"], tts["reason"]), ("unreachable", "unreachable", "unreachable"))
        self.server.on_speech_event("speech.finished", "s2", {"total_samples": 10})
        tts = self.tts()
        self.assertEqual((tts["result"], tts["state"], tts["reason"]), ("complete", "ready", None))

    def test_processes_are_the_local_engines_running_pids(self):
        class Processes:
            status = None

            def stop(self):
                pass
        processes = Processes()
        relay = SpeechRelay(None, epoch=1, character="voice_a", language="zh")
        self.server.voice, self.server.speech = EngineVoice(relay, processes=processes), relay
        processes.status = lambda: GsvCppStatus(READY, None, "http://127.0.0.1:9", "t", "cpu", 41, 42)
        self.assertEqual(self.tts()["processes"], {"server": 41, "sidecar": 42})
        processes.status = lambda: GsvCppStatus(STARTING, None, None, None, "cpu", None, 42)
        self.assertEqual(self.tts()["processes"], {"server": None, "sidecar": 42})

    def test_breeze_shows_its_server_its_current_model_and_whether_it_is_unloaded(self):
        from voice.providers.breeze_cpp_proc import BreezeCppStatus, STOPPED
        processes = SimpleNamespace(status=lambda: BreezeCppStatus(READY, None, "http://127.0.0.1:9", "t", None, 41, None),
                                    stop=lambda: None)
        relay = SpeechRelay(None, epoch=1, character="voice_a", language="zh")
        self.server.voice, self.server.speech = EngineVoice(relay, processes=processes), relay
        self.server.voice_kind = "breeze_cpp"
        self.server.breeze_models = SimpleNamespace(state=lambda: {"current": "q8_0"})
        tts = self.tts()
        self.assertEqual((tts["processes"], tts["breeze_model"], tts["unloaded"]),
                         ({"server": 41, "sidecar": None}, "q8_0", False))
        processes.status = lambda: BreezeCppStatus(STOPPED, "unloaded", None, None, None, None, None)
        self.server.vram_handoff = SimpleNamespace(unloaded=lambda: True)
        tts = self.tts()
        self.assertEqual((tts["processes"], tts["unloaded"]), ({"server": None, "sidecar": None}, True))
        self.server.voice_kind = "gsv_cpp"
        self.assertIsNone(self.tts()["breeze_model"], "another engine's diagnostics")

    def test_retry_after_counts_down_the_ensurers_negative_cache(self):
        clock = Clock()
        ensurer = ServiceEnsurer("tts", "ws", "script", clock=clock)
        relay = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh", ensurer=ensurer)
        self.server.voice = EngineVoice(relay, ensurer, clock=clock)
        ensurer.on_change("ensure_failed", "fail ssh", clock.now + NEGATIVE)
        clock.now += 30
        tts = self.tts()
        self.assertEqual((tts["state"], tts["reason"], tts["retry_after_s"]),
                         ("unreachable", "ensure:fail ssh", NEGATIVE - 30))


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


class Recording(EngineVoice):
    """EngineVoice whose reset and probe are recorded; probe touches no network."""
    def __init__(self, relay, calls):
        super().__init__(relay)
        self.calls = calls

    def reset(self, why):
        self.calls.append(("reset", why))
        super().reset(why)

    def probe(self):
        self.calls.append(("probe",))


class VoiceResetTest(unittest.TestCase):
    def setUp(self):
        self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.addCleanup(self.server.server_close)
        thread = serve_in_thread(self.server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port

    def test_resets_then_probes_and_returns_the_wire(self):
        relay = SpeechRelay("http://127.0.0.1:9", epoch=1, character="voice_a", language="zh")
        calls = []
        self.server.voice = Recording(relay, calls)
        self.server.voice.on_speech("speech.failed", {"reason": "unreachable"})
        status, body = request(self.port, "POST", "/voice/reset", "ui-token")
        self.assertEqual(status, 200)
        self.assertEqual(calls, [("reset", "user"), ("probe",)])
        self.assertEqual(body, {"tts": {"provider": "remote-ws", "state": "unknown", "reason": None,
                                        "retry_after_s": None}})

    def test_no_voice_answers_off(self):
        status, body = request(self.port, "POST", "/voice/reset", "ui-token")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"tts": {"provider": "none", "state": "off", "reason": "not_configured",
                                        "retry_after_s": None}})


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

    def test_voice_settings_require_ui_token(self):
        for path in ("/voice/test", "/voice/token", "/voice/reset"):
            for token in (None, "hook-token"):
                with self.subTest(path=path, token=token):
                    self.assertEqual(self.request(path, {"token": "new-token"}, token)[0], 401)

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

    def test_a_character_without_a_voice_is_not_tested_and_says_so(self):
        self.server.character_voice_enabled = False
        with patch("api.speech.check", create=True) as check:
            self.assertEqual(self.request("/voice/test", {}),
                             (200, {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "no_voice"}))
        check.assert_not_called()
        self.assertFalse(self.server.diag_state()["mouth_voice"]["character_voice"])
        self.server.character_voice_enabled = True
        self.assertTrue(self.server.diag_state()["mouth_voice"]["character_voice"])

    def test_voice_test_overrides_are_not_saved(self):
        relay = self.server.speech
        reply = {"ok": False, "first_audio_ms": None, "total_ms": None, "reason": "http_401"}
        with patch("api.speech.check", create=True, return_value=reply) as check:
            self.assertEqual(self.request("/voice/test", {"url": "http://tts.example/override", "token": "test-token"}),
                             (200, reply))
        check.assert_called_once_with("http://tts.example/override", "test-token", "voice_a", "zh")
        self.assertEqual((relay.base, relay.token), ("/tts", "old-token"))

    def test_the_saved_token_goes_only_to_the_relay_address(self):
        with patch("api.speech.check", create=True, return_value={"ok": False}) as check:
            for url in ("http://tts.example/tts", "http://127.0.0.1:81/tts", "https://127.0.0.1/tts", "http://",
                        "http://127.0.0.1/other", "http://127.0.0.1:80/tts"):
                self.request("/voice/test", {"url": url})
        self.assertEqual([call.args[1] for call in check.call_args_list],
                         [None, None, None, None, "old-token", "old-token"])

    def test_voice_test_rejects_non_string_fields(self):
        for body in ([], {"url": 7}):
            with self.subTest(body=body):
                self.assertEqual(self.request("/voice/test", body)[0], 400)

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

    def test_voice_token_rejects_empty_and_non_string_tokens(self):
        relay = self.server.speech
        with tempfile.TemporaryDirectory() as tmp:
            credential = self.server.tts_credentials["tts"] = TtsCredential(Path(tmp) / "tts-token", MemorySecrets())
            credential.put("old-token")
            for body in ({}, {"token": "  "}, {"token": 7}, {"token": "t", "service": "tts"},
                         {"token": "t", "service": "motion"}, {"token": "t", "service": None}):
                with self.subTest(body=body):
                    self.assertEqual(self.request("/voice/token", body)[0], 400)
                    self.assertEqual(credential.get(), "old-token")
                    self.assertEqual(relay.token, "old-token")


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

    def test_without_tts_url_the_voice_is_not_configured(self):
        degraded, tts = self.start("--voice-provider", "gsv_remote")
        self.assertEqual(degraded, [])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "not_configured"))

    def test_breeze_cpp_is_the_default_provider(self):
        degraded, tts = self.start("--tts-url", "http://127.0.0.1:9")
        self.assertEqual(degraded, [])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "not_configured:breeze_cpp"))

    def test_with_the_voice_plugin_off_the_voice_is_off_and_says_so(self):
        degraded, tts = self.start("--voice-provider", "gsv_remote", "--tts-url", "http://127.0.0.1:9",
                                   "--plugin-off", "voice")
        self.assertEqual(degraded, [])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "plugin_off"))

    def test_the_voice_plugin_speaks_without_light_ai(self):
        degraded, tts = self.start("--voice-provider", "gsv_remote", "--tts-url", "http://127.0.0.1:9",
                                   "--plugin-off", "light_ai")
        self.assertEqual(degraded, [])
        self.assertEqual((tts["configured"], tts["provider"]), (True, "remote-ws"))

    def test_with_tts_url_the_voice_is_remote_ws_and_probed(self):
        degraded, tts = self.start("--voice-provider", "gsv_remote", "--tts-url", "http://127.0.0.1:9",
                                   "--tts-ensure-host", "ws", "--tts-ensure-script", "/srv/tts/ondemand.sh")
        self.assertEqual(degraded, [])
        deadline = time.monotonic() + 10
        while tts["state"] == "probing" and time.monotonic() < deadline:
            time.sleep(.02)
            tts = self.tts()
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (True, "remote-ws", "cold", "probe:unreachable"))

    def test_a_start_failure_is_degraded_and_text_only(self):
        degraded, tts = self.start("--tts-url", "http://127.0.0.1:9", TEST_BREAK_VOICE="1")
        self.assertEqual(degraded, ["speech"])
        self.assertEqual((tts["configured"], tts["provider"], tts["state"], tts["reason"]),
                         (False, "none", "off", "start_failed"))
        self.stop()
        self.assertIn("voice start fixture", self.output)


if __name__ == "__main__":
    unittest.main()
