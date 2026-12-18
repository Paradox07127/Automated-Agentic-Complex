from argparse import Namespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.speech import SpeechRelay  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine  # noqa: E402
from voice.providers.gsv_remote import GsvRemoteEngine  # noqa: E402
from infra.service_ensure import NEGATIVE, ServiceEnsurer  # noqa: E402
from voice import voice_provider  # noqa: E402
from voice.base_model import Manifest, ManifestFile, State  # noqa: E402
from voice.voice_provider import (IDLE, STATES, NoVoice, EngineVoice, VoiceProvider,  # noqa: E402
                            VoiceState, make_provider, observe, step, unsupported, without_character)
import support  # noqa: E402
from support import serve_in_thread

EVENTS = ("ensure_started", "ensure_ready", "ensure_failed", "speech_complete", "speech_cancelled",
          "speech_failed", "reset", "probe_started", "probe_ready", "probe_cold", "probe_unreachable")


def state(name="unknown", reason=None, since=0.0, last_ok=None, retry_after=None):
    return VoiceState("remote-ws", name, reason, since, last_ok, retry_after)


class Clock:
    def __init__(self, now=100.0):
        self.now = now

    def __call__(self):
        return self.now


class Probe(VoiceProvider):
    name = "probe"


class StepTest(unittest.TestCase):
    def test_table_from_every_state_but_off(self):
        expected = {"ensure_started": "probing", "ensure_ready": "ready", "speech_complete": "ready",
                    "speech_cancelled": "ready", "ensure_failed": "unreachable", "speech_failed": "unreachable",
                    "reset": "unknown", "probe_started": "probing", "probe_ready": "ready", "probe_cold": "cold",
                    "probe_unreachable": "unreachable"}
        for start in STATES:
            if start == "off":
                continue
            for event, to in expected.items():
                with self.subTest(start=start, event=event):
                    self.assertEqual(step(state(start), event, 5.0, reason="x").state, to)

    def test_off_ignores_every_event(self):
        off = VoiceState("none", "off", "not_configured", 0.0, None, None)
        for event in EVENTS:
            with self.subTest(event=event):
                self.assertEqual(step(off, event, 5.0, reason="x", retry_after=9.0), off)

    def test_ensure_failed_takes_retry_after_from_the_ensurer(self):
        s = step(state("probing"), "ensure_failed", 5.0, reason="fail ssh", retry_after=95.0)
        self.assertEqual((s.state, s.reason, s.retry_after, s.since), ("unreachable", "ensure:fail ssh", 95.0, 5.0))

    def test_ensure_failed_without_reported_retry_keeps_none(self):
        self.assertIsNone(step(state(), "ensure_failed", 5.0, reason="timeout").retry_after)

    def test_speech_failed_reason_is_the_code(self):
        s = step(state("ready", last_ok=1.0), "speech_failed", 5.0, reason="http_503")
        self.assertEqual((s.state, s.reason, s.last_ok), ("unreachable", "http_503", 1.0))

    def test_success_records_last_ok_and_clears_reason(self):
        for event in ("ensure_ready", "speech_complete", "speech_cancelled"):
            with self.subTest(event=event):
                s = step(state("unreachable", reason="unreachable"), event, 7.0)
                self.assertEqual((s.state, s.reason, s.last_ok), ("ready", None, 7.0))

    def test_retry_after_follows_the_ensurer_window(self):
        failed = state("unreachable", reason="ensure:timeout", retry_after=95.0)
        self.assertEqual(step(failed, "speech_complete", 6.0).retry_after, 95.0)
        self.assertEqual(step(failed, "speech_failed", 6.0, reason="unreachable").retry_after, 95.0)
        for event in ("ensure_started", "ensure_ready", "reset"):
            with self.subTest(event=event):
                self.assertIsNone(step(failed, event, 6.0).retry_after)

    def test_probe_events_keep_retry_after(self):
        failed = state("unreachable", reason="ensure:timeout", retry_after=95.0)
        for event in ("probe_started", "probe_ready", "probe_cold", "probe_unreachable"):
            with self.subTest(event=event):
                self.assertEqual(step(failed, event, 6.0, reason="x").retry_after, 95.0)

    def test_probe_failure_reason(self):
        for event, to in (("probe_cold", "cold"), ("probe_unreachable", "unreachable")):
            with self.subTest(event=event):
                s = step(state("probing"), event, 6.0, reason="ConnectionRefusedError")
                self.assertEqual((s.state, s.reason, s.since), (to, "probe:ConnectionRefusedError", 6.0))
        ready = step(state("probing", reason="x"), "probe_ready", 6.0)
        self.assertEqual((ready.state, ready.reason, ready.last_ok), ("ready", None, 6.0))

    def test_reset_goes_to_unknown(self):
        s = step(state("unreachable", reason="ensure:timeout", last_ok=2.0, retry_after=95.0), "reset", 6.0)
        self.assertEqual((s.state, s.reason, s.retry_after, s.since), ("unknown", None, None, 6.0))

    def test_since_moves_only_on_a_state_change(self):
        ready = step(state(), "ensure_ready", 5.0)
        again = step(ready, "speech_complete", 9.0)
        self.assertEqual((again.since, again.last_ok), (5.0, 9.0))


class ObserveTest(unittest.TestCase):
    def test_ready_turns_cold_after_idle(self):
        ready = state("ready", since=10.0, last_ok=10.0)
        self.assertEqual(observe(ready, 10.0 + IDLE), ready)
        cold = observe(ready, 10.0 + IDLE + 1)
        self.assertEqual((cold.state, cold.since, cold.last_ok), ("cold", 10.0 + IDLE, 10.0))

    def test_only_ready_turns_cold(self):
        for name in ("unknown", "probing", "unreachable", "cold"):
            with self.subTest(state=name):
                self.assertEqual(observe(state(name, last_ok=0.0), IDLE * 3).state, name)

    def test_retry_after_clears_once_past(self):
        failed = state("unreachable", reason="ensure:timeout", retry_after=95.0)
        self.assertEqual(observe(failed, 95.0), failed)
        later = observe(failed, 95.5)
        self.assertEqual((later.state, later.reason, later.retry_after), ("unreachable", "ensure:timeout", None))


class WireTest(unittest.TestCase):
    def test_wire_keys_and_countdown(self):
        failed = state("unreachable", reason="ensure:timeout", retry_after=95.0)
        self.assertEqual(failed.wire(50.0), {"provider": "remote-ws", "state": "unreachable",
                                              "reason": "ensure:timeout", "retry_after_s": 45.0})

    def test_wire_without_or_past_retry(self):
        self.assertIsNone(state().wire(1.0)["retry_after_s"])
        self.assertIsNone(state(retry_after=5.0).wire(6.0)["retry_after_s"])


class NoVoiceTest(unittest.TestCase):
    def test_events_leave_it_off(self):
        voice, changes = NoVoice(clock=Clock()), []
        voice.on_change = changes.append
        before = voice.state()
        voice.on_speech("speech.finished", {})
        voice.on_speech("speech.failed", {"reason": "unreachable"})
        voice.reset("user")
        self.assertEqual(voice.state(), before)
        self.assertEqual(changes, [])


class ProviderTest(unittest.TestCase):
    def test_starts_unknown_with_its_name(self):
        s = Probe(clock=Clock(3.0)).state()
        self.assertEqual((s.provider, s.state, s.since), ("probe", "unknown", 3.0))

    def test_on_speech_maps_relay_events(self):
        clock = Clock()
        voice = Probe(clock=clock)
        voice.on_speech("speech.failed", {"reason": "bad_stream"})
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "bad_stream"))
        voice.on_speech("speech.finished", {"cancelled": True})
        self.assertEqual((voice.state().state, voice.state().last_ok), ("ready", 100.0))
        clock.now = 200.0
        voice.on_speech("speech.finished", {"total_samples": 10})
        self.assertEqual(voice.state().last_ok, 200.0)
        voice.on_speech("speech.first_audio", {})
        self.assertEqual(voice.state().state, "ready")

    def test_on_change_once_per_change(self):
        clock = Clock()
        voice, changes = Probe(clock=clock), []
        voice.on_change = changes.append
        voice.on_speech("speech.finished", {})
        voice.on_speech("speech.finished", {})
        self.assertEqual([c.state for c in changes], ["ready"])
        clock.now = 100.0 + IDLE + 1
        voice.state()
        voice.state()
        self.assertEqual([c.state for c in changes], ["ready", "cold"])
        voice.reset("user")
        self.assertEqual([c.state for c in changes], ["ready", "cold", "unknown"])


class EnsureRun:
    """Stands in for subprocess.run under ServiceEnsurer: answers `stdout` with `code` and counts its calls."""
    def __init__(self, stdout, code):
        self.stdout, self.code, self.calls = stdout, code, 0

    def __call__(self, command, **kwargs):
        self.calls += 1
        return subprocess.CompletedProcess(command, self.code, self.stdout, "")


class Repository:
    def __init__(self, voices, providers=None, api=None, openai=None):
        self.voices, self.providers = voices, providers or {}
        self.api, self.openai = api or {}, openai or {}

    def voice(self, character):
        return self.voices.get(character)

    def package(self, character):
        return character if character in self.voices else None

    def provider(self, character):
        return self.providers.get(character, "gsv_remote")

    def api_voice(self, character):
        return self.api.get(character)

    def openai_voice(self, character):
        return self.openai.get(character)


def args(tts_url="http://127.0.0.1:9888", host=None, script=None, **interfaces):
    """tts_url, its ensure host and script; interfaces: the tts_api_* and tts_openai_* arguments, None when not given."""
    return Namespace(tts_url=tts_url, tts_ensure_host=host, tts_ensure_script=script,
                     **{**{f"{service}_{name}": None for service in ("tts_api", "tts_openai")
                           for name in ("url", "ensure_host", "ensure_script")}, **interfaces})


API_VOICE = {"gpt_weights": "a.ckpt", "sovits_weights": "b.pth", "ref_audio_path": "/r.wav", "prompt_text": "你好",
             "prompt_lang": "zh"}
OPENAI_VOICE = {"model": "kokoro", "voice": "af_heart"}


def remote_relay():
    """A relay double with the remote service's engine, which it never asks."""
    return Namespace(engine=GsvRemoteEngine(None))


class EngineVoiceTest(unittest.TestCase):
    def test_ensure_outcomes_drive_the_state(self):
        clock = Clock()
        ensurer = ServiceEnsurer("tts", "tts-host", "ensure.sh", run=EnsureRun("fail down\n", 1), clock=clock)
        voice, changes = EngineVoice(remote_relay(), ensurer, clock=clock), []
        voice.on_change = changes.append
        ensurer.request()
        self.assertFalse(ensurer.wait_ready(5))
        self.assertEqual([c.state for c in changes], ["probing", "unreachable"])
        self.assertEqual(voice.state().wire(clock.now), {"provider": "remote-ws", "state": "unreachable",
                                                         "reason": "ensure:fail down", "retry_after_s": 90.0})
        clock.now = 130.0
        self.assertEqual(voice.state().wire(clock.now)["retry_after_s"], 60.0)

    def test_ensure_ready_is_ready(self):
        clock = Clock()
        ensurer = ServiceEnsurer("tts", "tts-host", "ensure.sh", run=EnsureRun("ready 3\n", 0), clock=clock)
        voice = EngineVoice(remote_relay(), ensurer, clock=clock)
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual((voice.state().state, voice.state().last_ok), ("ready", 100.0))

    def test_reset_clears_the_negative_cache(self):
        clock, run = Clock(), EnsureRun("fail down\n", 1)
        ensurer = ServiceEnsurer("tts", "tts-host", "ensure.sh", run=run, clock=clock)
        voice = EngineVoice(remote_relay(), ensurer, clock=clock)
        ensurer.request()
        ensurer.wait_ready(5)
        voice.reset("user")
        self.assertEqual((voice.state().state, voice.state().retry_after), ("unknown", None))
        ensurer.request()
        ensurer.wait_ready(5)
        self.assertEqual(run.calls, 2)

    def test_relay_and_ensurer(self):
        relay = remote_relay()
        voice = EngineVoice(relay, clock=Clock())
        self.assertEqual((voice.name, voice.relay(), voice.ensurer), ("remote-ws", relay, None))
        voice.reset("user")
        self.assertEqual(voice.state().state, "unknown")


class Health(BaseHTTPRequestHandler):
    status = 200
    seen = []

    def do_GET(self):
        self.seen.append((self.path, self.headers.get("Authorization")))
        self.send_response(self.status)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass


class ProbeTest(unittest.TestCase):
    def tts(self, status):
        handler = type("H", (Health,), {"status": status, "seen": []})
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        serve_in_thread(httpd)
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return f"http://127.0.0.1:{httpd.server_address[1]}/tts", handler.seen

    def voice(self, url, ensurer=None):
        relay = SpeechRelay(url, epoch=1, character="voice_a", language="zh", token="secret")
        voice, changes = EngineVoice(relay, ensurer, clock=Clock()), []
        voice.on_change = changes.append
        return voice, changes

    def test_success_is_ready_and_sends_the_token(self):
        url, seen = self.tts(200)
        voice, changes = self.voice(url)
        voice.probe().join(5)
        self.assertEqual([c.state for c in changes], ["probing", "ready"])
        self.assertEqual((voice.state().state, voice.state().last_ok), ("ready", 100.0))
        self.assertEqual(seen, [("/tts/health", "Bearer secret")])

    def test_failure_with_an_ensurer_is_cold(self):
        url, _ = self.tts(503)
        voice, changes = self.voice(url, ServiceEnsurer("tts", "tts-host", "ensure.sh", run=EnsureRun("ready 1\n", 0)))
        voice.probe().join(5)
        self.assertEqual([c.state for c in changes], ["probing", "cold"])
        self.assertEqual(voice.state().reason, "probe:http_503")

    def test_failure_without_an_ensurer_is_unreachable(self):
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            port = closed.getsockname()[1]
        voice, changes = self.voice(f"http://127.0.0.1:{port}")
        voice.probe().join(5)
        self.assertEqual([c.state for c in changes], ["probing", "unreachable"])
        self.assertEqual(voice.state().reason, "probe:unreachable", "the code the other interfaces give")

    def test_probe_keeps_retry_after(self):
        url, _ = self.tts(503)
        clock = Clock()
        ensurer = ServiceEnsurer("tts", "tts-host", "ensure.sh", run=EnsureRun("fail down\n", 1), clock=clock)
        voice = EngineVoice(SpeechRelay(url, epoch=1, character="voice_a", language="zh"), ensurer, clock=clock)
        ensurer.request()
        ensurer.wait_ready(5)
        voice.probe().join(5)
        self.assertEqual((voice.state().state, voice.state().retry_after), ("cold", 100.0 + NEGATIVE))

    def test_a_failed_probe_writes_no_negative_cache(self):
        url, _ = self.tts(503)
        run = EnsureRun("ready 1\n", 0)
        ensurer = ServiceEnsurer("tts", "tts-host", "ensure.sh", run=run)
        voice, _ = self.voice(url, ensurer)
        voice.probe().join(5)
        ensurer.request()
        self.assertTrue(ensurer.wait_ready(5))
        self.assertEqual(run.calls, 1)


class MakeProviderTest(unittest.TestCase):
    def test_no_tts_url_is_not_configured(self):
        for url in ("", None):
            with self.subTest(url=url):
                voice = make_provider(args(tts_url=url), Repository({}), "aster", 7, None)
                self.assertIsInstance(voice, NoVoice)
                self.assertEqual(voice.state().reason, "not_configured")

    def test_tts_url_builds_the_relay_without_ensurer(self):
        voice = make_provider(args(), Repository({"aster": ("voice_a", "ja")}), "aster", 7, "secret")
        self.assertIsInstance(voice, EngineVoice)
        relay = voice.relay()
        self.assertIsInstance(relay, SpeechRelay)
        self.assertEqual((relay.port, relay.epoch, relay.character, relay.language, relay.token, relay.ensurer),
                         (9888, "7", "voice_a", "ja", "secret", None))
        self.assertIsNone(voice.ensurer)

    def test_the_binding_provider_picks_the_engine(self):
        voice = make_provider(args(), Repository({"aster": ("voice_a", "ja")}, {"aster": "gsv_remote"}), "aster", 7,
                              None)
        self.assertIsInstance(voice, EngineVoice)
        self.assertIsInstance(voice.relay().engine, GsvRemoteEngine)

    def test_an_unknown_provider_is_text_only(self):
        voice = make_provider(args(host="tts-host", script="ensure.sh"),
                              Repository({"aster": ("voice_a", "ja")}, {"aster": "piper"}), "aster", 7, None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual((voice.relay(), voice.ensurer), (None, None))
        self.assertEqual(voice.state().wire(0.0), {"provider": "none", "state": "off",
                                                   "reason": "unknown_provider:piper", "retry_after_s": None})

    def test_breeze_without_its_engine_is_not_configured(self):
        voice = make_provider(args(), Repository({"aster": ("voice_a", "zh")}, {"aster": "breeze_cpp"}), "aster", 7, None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual(voice.state().reason, "not_configured:breeze_cpp")
        self.assertEqual(without_character(Namespace(voice_provider="breeze_cpp")).state().reason,
                         "not_configured:breeze_cpp")

    def test_the_shell_s_breeze_server_path_parses(self):
        from daemon.main import parse_args
        self.assertEqual(parse_args(["--breeze-server", "/app/voice.breeze/payload/bin/breeze-server"]).breeze_server,
                         "/app/voice.breeze/payload/bin/breeze-server")
        self.assertIsNone(parse_args([]).breeze_server)

    def test_a_voice_language_the_engine_does_not_speak_is_unsupported(self):
        cases = (("breeze_cpp", "ja", "unsupported:language_unsupported"), ("breeze_cpp", "zh", None),
                 ("gsv_remote", "en", None))
        for provider, language, reason in cases:
            with self.subTest(provider=provider, language=language):
                self.assertEqual(unsupported(Repository({"aster": ("voice_a", language)}, {"aster": provider}), "aster"),
                                 reason)

    def test_a_character_without_a_voice_is_text_only(self):
        voice = make_provider(args(), Repository({}), "birch", 7, None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual((voice.relay(), voice.state().reason), (None, "unsupported:no_voice"))

    def test_ensure_host_and_script_add_the_ensurer(self):
        voices = Repository({"aster": ("voice_a", "ja")})
        voice = make_provider(args(host="tts-host", script="ensure.sh"), voices, "aster", 7, None)
        self.assertIsInstance(voice.ensurer, ServiceEnsurer)
        self.assertEqual((voice.ensurer.host, voice.ensurer.script), ("tts-host", "ensure.sh"))
        self.assertIs(voice.relay().ensurer, voice.ensurer)
        self.assertIsNone(make_provider(args(host="tts-host"), voices, "aster", 7, None).ensurer)

    def test_every_engine_names_its_provider_and_wire_provider(self):
        self.assertEqual({provider: (engine.provider, engine.wire_provider)
                          for provider, engine in voice_provider.ENGINES.items()},
                         {"gsv_cpp": ("gsv_cpp", "local-gsv"), "gsv_api": ("gsv_api", "gsv-api"),
                          "openai_speech": ("openai_speech", "openai-speech"), "gsv_remote": ("gsv_remote", "remote-ws")})

    def test_an_interface_without_its_url_is_not_configured(self):
        for provider in ("gsv_api", "openai_speech"):
            with self.subTest(provider=provider):
                voice = make_provider(args(), Repository({"aster": ("voice_a", "zh")}, {"aster": provider},
                                                         {"aster": API_VOICE}, {"aster": OPENAI_VOICE}), "aster", 7, None)
                self.assertIsInstance(voice, NoVoice)
                self.assertEqual(voice.state().reason, f"not_configured:{provider}")

    def test_a_character_without_her_interface_voice_is_unsupported(self):
        cases = (("gsv_api", {"tts_api_url": "http://127.0.0.1:9880"}, "unsupported:no_api_voice"),
                 ("openai_speech", {"tts_openai_url": "http://127.0.0.1:8880"}, "unsupported:no_openai_voice"))
        for provider, urls, reason in cases:
            for api, openai in ((None, None), ({**API_VOICE, "ref_audio_path": ""}, {**OPENAI_VOICE, "voice": ""})):
                with self.subTest(provider=provider, api=api):
                    voice = make_provider(args(tts_url=None, **urls),
                                          Repository({"aster": ("voice_a", "zh")}, {"aster": provider},
                                                     {"aster": api}, {"aster": openai}), "aster", 7, None)
                    self.assertIsInstance(voice, NoVoice)
                    self.assertEqual(voice.state().reason, reason)

    def test_each_interface_speaks_at_its_own_url_with_its_own_ensurer(self):
        from voice.providers.gsv_api import GsvApiEngine
        from voice.providers.openai_speech import OpenAiSpeechEngine
        given = args(tts_url="http://127.0.0.1:9888", host="tts-host", script="tts.sh",
                     tts_api_url="http://127.0.0.1:9880/gsv", tts_api_ensure_host="api-host", tts_api_ensure_script="api.sh",
                     tts_openai_url="http://127.0.0.1:8880", tts_openai_ensure_host="ai-host", tts_openai_ensure_script="ai.sh")
        cases = (("gsv_api", GsvApiEngine, 9880, "/gsv", ("tts_api", "api-host", "api.sh"), "gsv-api"),
                 ("openai_speech", OpenAiSpeechEngine, 8880, "", ("tts_openai", "ai-host", "ai.sh"), "openai-speech"),
                 ("gsv_remote", GsvRemoteEngine, 9888, "", ("tts", "tts-host", "tts.sh"), "remote-ws"))
        for provider, engine, port, base, ensure, wire in cases:
            with self.subTest(provider=provider):
                voice = make_provider(given, Repository({"aster": ("voice_a", "zh")}, {"aster": provider},
                                                        {"aster": API_VOICE}, {"aster": OPENAI_VOICE}), "aster", 7, "token")
                relay = voice.relay()
                self.assertIsInstance(relay.engine, engine)
                self.assertEqual((relay.port, relay.base, relay.token), (port, base, "token"))
                self.assertEqual((voice.ensurer.service, voice.ensurer.host, voice.ensurer.script), ensure)
                self.assertIs(relay.ensurer, voice.ensurer)
                self.assertEqual(voice.state().wire(0.0)["provider"], wire)

    def test_an_interface_engine_reads_the_character_s_voice_at_each_clause(self):
        voices = Repository({"aster": ("voice_a", "zh")}, {"aster": "openai_speech"}, openai={"aster": OPENAI_VOICE})
        engine = make_provider(args(tts_openai_url="http://127.0.0.1:8880"), voices, "aster", 7, None).relay().engine
        voices.openai["birch"] = {"model": "kokoro", "voice": "zf_xiaoxiao"}
        self.assertEqual(engine.voice_of("birch"), {"model": "kokoro", "voice": "zf_xiaoxiao"})


class FakeBase:
    """A BaseModel double whose state the test sets; start() counts and begins a download at 0."""
    manifest = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", "0" * 64, 1000),))

    def __init__(self, name="absent"):
        self.now, self.starts = State(name), 0

    def state(self):
        return self.now

    def start(self):
        self.starts += 1
        self.now = State("downloading", fraction=0.0)


class LocalEngineTest(unittest.TestCase):
    """EngineVoice over the local gsv.cpp engine: processes is not None, no ensurer."""

    def voice(self, health, base=None, clock=None):
        engine = GsvCppEngine(base, object(), None, "v5turbo")
        engine.health = lambda: health
        voice = EngineVoice(Namespace(engine=engine), clock=clock or Clock(), base=base, processes=object())
        voice.base_poll = 0.01
        return voice

    def test_its_name_is_local_gsv(self):
        voice = self.voice((True, None))
        self.assertEqual((voice.name, voice.state().provider), ("local-gsv", "local-gsv"))

    def test_an_idle_hour_leaves_it_ready(self):
        clock = Clock()
        voice = self.voice((True, None), clock=clock)
        voice.on_speech("speech.finished", {"total_samples": 10})
        clock.now += IDLE + 1
        self.assertEqual(voice.state().state, "ready", "its processes stay loaded: no remote idle stop")

    def test_a_probe_before_its_first_line_is_cold(self):
        for why, expected in (("base_not_ready", "cold"), ("engine_stopped", "cold"),
                              ("engine_failed", "unreachable")):
            with self.subTest(why=why):
                voice = self.voice((False, why))
                voice.probe().join(5)
                self.assertEqual((voice.state().state, voice.state().reason), (expected, f"probe:{why}"))

    def starting(self):
        """A voice whose processes start, and those processes; health follows their state."""
        procs = StartingProcesses()
        engine = GsvCppEngine(None, procs, None, "v5turbo")
        engine.health = lambda: (True, None) if procs.state == "ready" else (False, f"engine_{procs.state}")
        return EngineVoice(Namespace(engine=engine), clock=Clock(), processes=procs), procs

    def test_a_probe_while_its_processes_start_is_probing(self):
        voice, _ = self.starting()
        voice.probe().join(5)
        self.assertEqual(voice.state().state, "probing")

    def test_a_probe_that_found_them_starting_settles_when_they_stop_starting(self):
        for ended, expected in (("ready", ("ready", None)), ("failed", ("unreachable", "probe:engine_failed")),
                                ("stopped", ("cold", "probe:engine_stopped"))):
            with self.subTest(ended=ended):
                voice, procs = self.starting()
                voice.probe().join(5)
                procs.set(ended)
                support.until(self, lambda: (voice.state().state, voice.state().reason) == expected,
                              message=f"still {voice.state().state}")

    def test_a_closed_voice_does_not_settle(self):
        voice, procs = self.starting()
        voice.probe().join(5)
        voice.close()
        support.until(self, lambda: not procs.waiting)
        self.assertEqual(voice.state().state, "probing")

    def test_a_probe_leaves_a_base_reason_alone(self):
        base = FakeBase()
        voice = self.voice((False, "base_not_ready"), base)
        voice.probe().join(5)
        self.assertEqual(voice.state().reason, "base_absent")
        voice.reset("user")
        self.assertEqual(voice.state().reason, "base_absent", "a reset still asks for the download")
        voice.retry_base()
        support.until(self, lambda: voice.state().reason == "base_downloading")
        voice.probe().join(5)
        self.assertEqual(voice.state().reason, "base_downloading")
        base.now = State("failed", reason="download:a.bin")
        support.until(self, lambda: voice.state().reason == "base_failed:download:a.bin")
        voice.probe().join(5)
        self.assertEqual(voice.state().reason, "base_failed:download:a.bin")

    def test_a_failed_base_stays_failed_until_retry_base(self):
        clock, base = Clock(), FakeBase()
        voice = self.voice((False, "base_not_ready"), base, clock)
        voice.retry_base()
        base.now = State("failed", reason="download:a.bin")
        support.until(self, lambda: voice.state().reason == "base_failed:download:a.bin")
        self.assertFalse(voice.voiced())
        clock.now += 3600
        self.assertFalse(voice.voiced())
        self.assertEqual((base.starts, voice.state().reason), (1, "base_failed:download:a.bin"))
        voice.retry_base()
        self.assertEqual(base.starts, 2)

    def test_a_provider_built_on_a_failed_base_shows_the_failure_through_a_probe_and_a_reset(self):
        base = FakeBase()
        base.now = State("failed", reason="disk_space")
        voice = self.voice((False, "base_not_ready"), base)
        voice.probe().join(5)
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "base_failed:disk_space"))
        voice.reset("user")
        voice.probe().join(5)
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "base_failed:disk_space"))

    def test_a_retry_is_not_dropped_while_the_watcher_reports_the_failure(self):
        base = FakeBase()
        voice = self.voice((False, "base_not_ready"), base)
        reporting, go = threading.Event(), threading.Event()

        def on_change(state):
            if state.reason == "base_failed:download:a.bin" and not go.is_set():
                reporting.set()
                go.wait(5)
        voice.on_change = on_change
        voice.retry_base()
        base.now = State("failed", reason="download:a.bin")
        self.assertTrue(reporting.wait(5))
        voice.retry_base()
        go.set()
        self.assertEqual(base.starts, 2)
        support.until(self, lambda: voice.state().reason == "base_downloading")


class Processes:
    """A GsvCppProcesses double that counts start() and stop(); ready after more starts than stops, else stopped."""

    def __init__(self, *args, **kwargs):
        self.starts = self.stops = 0

    def start(self):
        self.starts += 1

    def stop(self):
        self.stops += 1

    def status(self):
        return Namespace(state="ready" if self.starts > self.stops else "stopped")


class StartingProcesses:
    """A GsvCppProcesses double that is starting until the test sets its state; stop() sets it stopped."""

    def __init__(self):
        self.state, self.waiting, self._cond = "starting", 0, threading.Condition()

    def status(self):
        return Namespace(state=self.state)

    def wait_for(self, predicate, timeout):
        with self._cond:
            self.waiting += 1
            try:
                return self.status() if self._cond.wait_for(lambda: predicate(self.status()), timeout) else None
            finally:
                self.waiting -= 1

    def set(self, state):
        with self._cond:
            self.state = state
            self._cond.notify_all()

    def stop(self):
        self.set("stopped")


def model_repository(catalog):
    """A character Repository double at catalog whose every package's voice component carries a model gsv.cpp speaks."""
    return Namespace(catalog=catalog, package=lambda c: Namespace(voice_model_usable=True))


class MakeLocalProviderTest(unittest.TestCase):
    def provider(self, base, voice=("voice_a", "zh"), *, muted=False, local_idle=voice_provider.LOCAL_IDLE):
        """make_provider for a gsv_cpp character over base, with a Processes double."""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        base.root = tmp / "base"
        args = Namespace(character="aster", tts_url=None, tts_ensure_host=None, tts_ensure_script=None,
                         gsv_server="/opt/gsv_server", gsv_sidecar_python="/opt/python3",
                         gsv_sidecar_script="/opt/text_sidecar.py", state_dir=str(tmp / "state"), gsv_variant="v5turbo")
        bindings = Namespace(provider=lambda c: "gsv_cpp", voice=lambda c: voice, package=lambda c: c,
                             repository=model_repository(tmp / "library" / "current.json"))
        self.warm = self.enterContext(mock.patch.object(GsvCppEngine, "warm"))
        with mock.patch.object(voice_provider, "BaseModel", lambda root, manifest: base), \
                mock.patch.object(voice_provider, "GsvCppProcesses", Processes):
            provider = make_provider(args, bindings, "aster", 7, None, muted=muted, local_idle=local_idle)
        provider.base_poll = 0.01
        return provider

    def test_a_ready_base_starts_the_processes_once_the_provider_is_built(self):
        voice = self.provider(FakeBase("ready"))
        self.assertEqual(voice.processes.starts, 1)
        support.until(self, lambda: self.warm.call_args_list == [mock.call("voice_a", "zh", "aster")])
        voice.close()
        self.assertEqual(voice.processes.stops, 1)

    def test_no_start_while_the_base_downloads_and_one_once_it_is_ready(self):
        for name in ("absent", "failed"):
            with self.subTest(base=name):
                base = FakeBase(name)
                voice = self.provider(base)
                self.assertEqual(voice.processes.starts, 0)
                self.assertFalse(voice.voiced())
                self.assertEqual(base.starts, 0)
                voice.retry_base()
                support.until(self, lambda: voice.state().reason == "base_downloading")
                self.assertEqual(voice.processes.starts, 0)
                base.now = State("ready")
                support.until(self, lambda: voice.processes.starts == 1)
                voice._base_watch.join(5)
                self.assertEqual(voice.processes.starts, 1)
                support.until(self, lambda: self.warm.call_args_list == [mock.call("voice_a", "zh", "aster")])

    def rebuilt(self):
        """Two make_provider calls for one root, as a character switch away and back makes them; the first has
        started the base's download, which runs at 0.4."""
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        args = Namespace(character="aster", tts_url=None, tts_ensure_host=None, tts_ensure_script=None,
                         gsv_server="/opt/gsv_server", gsv_sidecar_python="/opt/python3",
                         gsv_sidecar_script="/opt/text_sidecar.py", state_dir=str(tmp / "state"), gsv_variant="v5turbo")
        bindings = Namespace(provider=lambda c: "gsv_cpp", voice=lambda c: ("voice_a", "zh"), package=lambda c: c,
                             repository=model_repository(tmp / "library" / "current.json"))

        def base(root, manifest):
            made = FakeBase()
            made.root = root
            return made
        with mock.patch.object(voice_provider, "BaseModel", base), \
                mock.patch.object(voice_provider, "GsvCppProcesses", Processes):
            first = make_provider(args, bindings, "aster", 7, None, muted=True)
            first.base_poll = 0.01
            first.retry_base()
            first.base.now = State("downloading", fraction=0.4)
            support.until(self, lambda: first.state().fraction == 0.4)
            watcher = first._base_watch
            first.close()
            second = make_provider(args, bindings, "aster", 7, None, muted=True)
        self.addCleanup(second.close)
        return first, watcher, second

    def test_a_provider_rebuilt_on_the_same_root_shows_the_running_download(self):
        first, _, second = self.rebuilt()
        self.assertIs(second.base, first.base)
        support.until(self, lambda: (second.state().reason, second.state().fraction) == ("base_downloading", 0.4))
        self.assertEqual(first.base.starts, 1, "no second download")

    def test_a_closed_provider_stops_watching_the_download(self):
        _, watcher, _ = self.rebuilt()
        watcher.join(5)
        self.assertFalse(watcher.is_alive())

    def test_a_character_without_a_voice_is_text_only_and_starts_nothing(self):
        voice = self.provider(FakeBase("ready"), voice=None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual((voice.state().reason, self.warm.called), ("unsupported:no_voice", False))

    def test_a_closed_provider_does_not_start_when_the_base_turns_ready(self):
        base = FakeBase()
        voice = self.provider(base)
        voice.retry_base()
        support.until(self, lambda: voice.state().reason == "base_downloading")
        watcher = voice._base_watch
        voice.close()
        base.now = State("ready")
        watcher.join(5)
        self.assertEqual((voice.processes.starts, voice.processes.stops, self.warm.called), (0, 1, False))

    def test_the_sidecar_gets_the_frontend_paths_under_the_base(self):
        tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, tmp, True)
        args = Namespace(character="aster", tts_url=None, tts_ensure_host=None, tts_ensure_script=None,
                         gsv_server="/opt/gsv_server", gsv_sidecar_python="/opt/python3",
                         gsv_sidecar_script="/opt/text_sidecar.py", state_dir=str(tmp / "state"), gsv_variant="v5turbo")
        bindings = Namespace(provider=lambda c: "gsv_cpp", voice=lambda c: ("voice_a", "zh"), package=lambda c: c,
                             repository=model_repository(tmp / "library" / "current.json"))
        with mock.patch.object(voice_provider.paths, "local_support_dir", lambda state_dir: tmp):
            voice = make_provider(args, bindings, "aster", 7, None)
        root = voice.base.root
        self.assertEqual(voice.processes.env, {
            "GSV_G2PW_MODEL": str(root / "frontend" / "g2pw"),
            "GSV_BERT_DIR": str(root / "frontend" / "bert_tokenizer"),
            "NLTK_DATA": str(root / "nltk_data"),
            "GSV_FAST_LANGDETECT": str(root / "frontend" / "fast_langdetect"),
            "OPEN_JTALK_DICT_DIR": str(root / "frontend" / "open_jtalk_dic_utf_8-1.11")})
        self.assertEqual(voice.name, "local-gsv")

    def test_muted_start_skips_processes_and_mute_toggle_stops_and_rewarms(self):
        voice = self.provider(FakeBase("ready"), muted=True)
        self.addCleanup(voice.close)
        self.assertEqual((voice.processes.starts, voice.processes.stops, self.warm.called), (0, 0, False))
        voice.set_muted(False)
        support.until(self, lambda: voice.processes.starts == 1)
        support.until(self, lambda: self.warm.call_count == 1)
        voice.set_muted(True)
        support.until(self, lambda: voice.processes.stops == 1)
        self.assertEqual(voice.state().state, "cold")
        self.assertEqual(voice.state().reason, "probe:muted")
        voice.set_muted(False)
        support.until(self, lambda: voice.processes.starts == 2)

    def test_idle_timeout_stops_local_processes_only_when_no_stream_is_active(self):
        voice = self.provider(FakeBase("ready"), local_idle=0.05)
        self.addCleanup(voice.close)
        self.assertEqual(voice.processes.starts, 1)
        engine = voice.relay().engine
        engine._stream_entered()
        time.sleep(0.12)
        self.assertEqual(voice.processes.stops, 0, "active stream blocks idle stop")
        engine._stream_exited()
        support.until(self, lambda: voice.processes.stops == 1)
        self.assertEqual((voice.state().state, voice.state().reason), ("cold", "probe:idle"))


if __name__ == "__main__":
    unittest.main()
