from argparse import Namespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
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
from voice.providers.local_proc import READY, STOPPED  # noqa: E402
from voice import voice_provider  # noqa: E402
from voice.base_model import Manifest, ManifestFile, State  # noqa: E402
from voice.voice_provider import (NoVoice, EngineVoice, VoiceState, make_provider, step, unsupported)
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


class StepTest(unittest.TestCase):
    def test_off_ignores_every_event(self):
        off = VoiceState("none", "off", "not_configured", 0.0, None, None)
        for event in EVENTS:
            with self.subTest(event=event):
                self.assertEqual(step(off, event, 5.0, reason="x", retry_after=9.0), off)


class Repository:
    def __init__(self, voices, voice_provider="gsv_remote", api=None, openai=None):
        self.voices, self.voice_provider = voices, voice_provider
        self.api, self.openai = api or {}, openai or {}

    def voice(self, character):
        return self.voices.get(character)

    def package(self, character):
        return character if character in self.voices else None

    def interface(self, character, name):
        return {"gsv_api": self.api, "openai_speech": self.openai}[name].get(character)


def args(tts_url="http://127.0.0.1:9888", host=None, script=None, **interfaces):
    """tts_url, its ensure host and script; interfaces: the tts_api_*, tts_openai_* and tts_breeze_* arguments, None when
    not given."""
    return Namespace(tts_url=tts_url, tts_ensure_host=host, tts_ensure_script=script, breeze_server=None,
                     **{**{f"{service}_{name}": None for service in ("tts_api", "tts_openai", "tts_breeze")
                           for name in ("url", "ensure_host", "ensure_script")}, **interfaces})


API_VOICE = {"gpt_weights": "a.ckpt", "sovits_weights": "b.pth", "ref_audio_path": "/r.wav", "prompt_text": "你好",
             "prompt_lang": "zh"}
OPENAI_VOICE = {"model": "kokoro", "voice": "af_heart"}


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


class MakeProviderTest(unittest.TestCase):
    def test_an_empty_library_says_there_is_no_voice_not_a_missing_lip_sync_address(self):
        from voice.voice_provider import without_character
        cases = (("breeze_cpp", "unsupported:no_voice"), ("breeze_api", "unsupported:no_voice"),
                 ("gsv_api", "unsupported:no_voice"), ("openai_speech", "unsupported:no_voice"),
                 ("gsv_remote", "unsupported:no_voice"), ("gsv_cpp", "not_configured:gsv_cpp"))
        for provider, reason in cases:
            with self.subTest(provider=provider):
                given = Namespace(voice_provider=provider, gsv_server=None, gsv_sidecar_python=None, gsv_sidecar_script=None)
                self.assertEqual(without_character(given).state().reason, reason)

    def test_a_voice_language_the_engine_does_not_speak_is_unsupported(self):
        cases = (("breeze_cpp", "ja", "unsupported:language_unsupported"), ("gsv_remote", "en", None))
        for provider, language, reason in cases:
            with self.subTest(provider=provider, language=language):
                self.assertEqual(unsupported(Repository({"aster": ("voice_a", language)}, provider), "aster"),
                                 reason)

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
                voice = make_provider(given, Repository({"aster": ("voice_a", "zh")}, provider,
                                                        {"aster": API_VOICE}, {"aster": OPENAI_VOICE}), "aster", 7, "token")
                relay = voice.relay()
                self.assertIsInstance(relay.engine, engine)
                self.assertEqual((relay.port, relay.base, relay.token), (port, base, "token"))
                self.assertEqual((voice.ensurer.service, voice.ensurer.host, voice.ensurer.script), ensure)
                self.assertIs(relay.ensurer, voice.ensurer)
                self.assertEqual(voice.state().wire(0.0)["provider"], wire)


class FakeBase:
    """A BaseModel double whose state the test sets, which calls on_change; start() counts and begins a download at
    0."""
    manifest = Manifest("v1", (ManifestFile("a.bin", "https://huggingface.co/a", "0" * 64, 1000),))
    on_change = None

    def __init__(self, name="absent"):
        self.now, self.starts = State(name), 0

    @property
    def now(self):
        return self._now

    @now.setter
    def now(self, state):
        self._now = state
        if self.on_change is not None:
            self.on_change()

    def state(self):
        return self.now

    def start(self, source=None):
        self.starts += 1
        self.now = State("downloading", fraction=0.0)


class LocalEngineTest(unittest.TestCase):
    """EngineVoice over the local gsv.cpp engine: processes is not None, no ensurer."""

    def voice(self, health, base=None, clock=None):
        engine = GsvCppEngine(base, object(), None, "v5turbo")
        engine.health = lambda: health
        return EngineVoice(Namespace(engine=engine), clock=clock or Clock(), base=base, processes=object())

    def test_a_hung_engine_probes_unreachable(self):
        voice = self.voice((False, "engine_unresponsive"))
        voice.probe().join(5)
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "probe:engine_unresponsive"),
                         "start() cannot restart a server that runs but does not answer")

    def test_a_provider_built_on_a_failed_base_shows_the_failure_through_a_probe_and_a_reset(self):
        base = FakeBase()
        base.now = State("failed", reason="disk_space")
        voice = self.voice((False, "base_not_ready"), base)
        voice.probe().join(5)
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "base_failed:disk_space"))
        voice.reset()
        voice.probe().join(5)
        self.assertEqual((voice.state().state, voice.state().reason), ("unreachable", "base_failed:disk_space"))


class Processes:
    """A GsvCppProcesses double that counts start() and stop(), close() as a stop; ready after more starts than
    stops, else stopped."""

    def __init__(self, *args, **kwargs):
        self.starts = self.stops = 0

    def start(self):
        self.starts += 1

    def stop(self):
        self.stops += 1

    close = stop

    def status(self):
        return Namespace(state="ready" if self.starts > self.stops else "stopped")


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
        bindings = Namespace(voice_provider="gsv_cpp", voice=lambda c: voice, package=lambda c: c,
                             repository=model_repository(tmp / "library" / "current.json"))
        self.warm = self.enterContext(mock.patch.object(GsvCppEngine, "warm"))
        with mock.patch.object(voice_provider, "BaseModel", lambda root, manifest, hf_source: base), \
                mock.patch.object(voice_provider, "GsvCppProcesses", Processes):
            return make_provider(args, bindings, "aster", 7, None, muted=muted, local_idle=local_idle)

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
                with mock.patch.object(GsvCppEngine, "health", return_value=(True, None)):
                    base.now = State("ready")
                    support.until(self, lambda: voice.state().state == "ready")
                self.assertEqual(voice.processes.starts, 1)
                support.until(self, lambda: self.warm.call_args_list == [mock.call("voice_a", "zh", "aster")])

    def test_a_character_without_a_voice_is_text_only_and_starts_nothing(self):
        voice = self.provider(FakeBase("ready"), voice=None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual((voice.state().reason, self.warm.called), ("unsupported:no_voice", False))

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
        voice = self.provider(FakeBase("ready"), local_idle=0.5)
        self.addCleanup(voice.close)
        self.assertEqual(voice.processes.starts, 1)
        engine = voice.relay().engine
        engine._stream_entered()
        time.sleep(1.0)
        self.assertEqual(voice.processes.stops, 0, "active stream blocks idle stop")
        engine._stream_exited()
        support.until(self, lambda: voice.processes.stops == 1)
        self.assertEqual((voice.state().state, voice.state().reason), ("cold", "probe:idle"))


class BreezeProcesses(Processes):
    """A BreezeCppProcesses double: Processes that keeps its arguments and counts unload() and load()."""

    def __init__(self, server, model_path, state_dir):
        super().__init__()
        self.server, self.model_path, self.state_dir = server, model_path, state_dir
        self.unloads = self.loads = 0

    def unload(self):
        self.unloads += 1
        self.stops += 1

    def load(self):
        self.loads += 1


FIXTURE = Path(__file__).resolve().parents[3] / "protocol" / "character-library" / "fixtures" / "voice-model-package"


class MakeBreezeProviderTest(unittest.TestCase):
    """Local and remote Breeze over a library whose "voiced" package carries two zh clips and "plain" none."""

    def setUp(self):
        from brain.characters import Repository as Characters
        from character.binding import Bindings
        from character_library import Library
        from voice.providers.breeze_cpp import BreezeCppEngine
        from voice.tuning import VoiceTuning
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        library = Library(self.dir / "library")
        library.install(support.pack(FIXTURE, self.dir / "voiced.acchar"))
        plain = self.dir / "plain"
        shutil.copytree(FIXTURE, plain)
        definition = json.loads((plain / "character.json").read_text(encoding="utf-8"))
        definition["id"] = definition["components"]["voice"]["character"] = "plain"
        definition["source_identity"]["character_id"] = "plain"
        del definition["components"]["voice"]["model"]
        (plain / "character.json").write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")
        library.install(support.pack(plain))
        self.state_dir = self.dir / "state"
        self.state_dir.mkdir()
        self.bindings = Bindings(self.state_dir, Characters(library.root / "current.json"), lambda: "game",
                                 voice_provider="breeze_cpp")
        self.tuning = VoiceTuning(self.state_dir)
        self.models = Namespace(root=self.dir / "models", state=lambda: {"current": "q8_0"})
        self.warm = self.enterContext(mock.patch.object(BreezeCppEngine, "warm"))
        self.enterContext(mock.patch.object(voice_provider, "BreezeCppProcesses", BreezeProcesses))

    def args(self, breeze_server="/opt/breeze-server"):
        return Namespace(tts_url=None, tts_ensure_host=None, tts_ensure_script=None, gsv_server=None,
                         gsv_sidecar_python=None, gsv_sidecar_script=None, breeze_server=breeze_server,
                         state_dir=str(self.state_dir), gsv_variant="v5turbo")

    def provider(self, cid="voiced", args=None, models="given", **kwargs):
        voice = make_provider(args or self.args(), self.bindings, cid, 7, None,
                              models=self.models if models == "given" else models, tuning=self.tuning, **kwargs)
        self.addCleanup(voice.close)
        return voice

    def test_breeze_api_uses_its_own_service_and_the_selected_reference_without_a_local_model(self):
        from character.binding import Bindings
        bindings = Bindings(self.state_dir, self.bindings.repository, lambda: "game", voice_provider="breeze_api")
        given = args(tts_url="http://127.0.0.1:9888")
        absent = make_provider(given, bindings, "voiced", 7, None, tuning=self.tuning)
        self.assertEqual(absent.state().reason, "not_configured:breeze_api")
        given.tts_breeze_url = "http://127.0.0.1:8090/zs"
        given.tts_breeze_ensure_host, given.tts_breeze_ensure_script = "zs-host", "zs.sh"
        voice = make_provider(given, bindings, "voiced", 7, "token", tuning=self.tuning)
        self.addCleanup(voice.close)
        self.assertIsNone(voice.processes)
        relay = voice.relay()
        self.assertEqual((relay.port, relay.base, relay.token), (8090, "/zs", "token"))
        self.assertEqual((relay.ensurer.service, relay.ensurer.host, relay.ensurer.script),
                         ("tts_breeze", "zs-host", "zs.sh"))
        self.tuning.put_breeze("voiced", {**self.tuning.breeze("voiced"), "reference_id": "reference-2"})
        self.assertEqual(relay.engine.reference("voiced", "voiced", "zh")[0].name, "reference-2.wav")
        self.warm.assert_not_called()
        plain = make_provider(given, bindings, "plain", 7, None, tuning=self.tuning)
        self.assertEqual(plain.state().reason, "unsupported:no_reference")

    def test_hiding_her_stops_the_engine_and_her_first_voiced_line_starts_it(self):
        voice = self.provider()
        processes = voice.processes
        voice.set_hidden(True)
        support.until(self, lambda: processes.stops == 1)
        self.assertEqual((voice.state().state, voice.state().reason), ("cold", "probe:hidden"))
        voice.warm()
        self.assertEqual(processes.starts, 1, "no warm-up while she is hidden")
        voice.wake()
        self.assertEqual(processes.starts, 2, "a voiced line starts it")
        voice.set_hidden(False)
        self.assertEqual((processes.starts, processes.stops), (2, 1), "showing her starts nothing")

    def test_a_hidden_engine_stops_once_her_line_has_ended(self):
        voice = self.provider()
        processes, engine = voice.processes, voice.relay().engine
        engine._stream_entered()
        voice.set_hidden(True)
        time.sleep(0.1)
        self.assertEqual(processes.stops, 0, "her line plays on")
        with mock.patch.object(voice_provider, "HIDDEN_IDLE", 0.05):
            engine._stream_exited()
        support.until(self, lambda: processes.stops == 1)
        self.assertEqual(voice.state().reason, "probe:hidden")

    def test_a_provider_built_while_she_is_hidden_starts_nothing(self):
        voice = self.provider(hidden=True)
        self.assertEqual(voice.processes.starts, 0)
        self.warm.assert_not_called()


def supervised(test):
    """A BreezeCppProcesses whose supervisor runs no program: ready at once until it is stopped; spawned counts runs."""
    from voice.providers.breeze_cpp_proc import BreezeCppProcesses
    tmp = tempfile.mkdtemp()
    test.addCleanup(shutil.rmtree, tmp, True)
    processes = BreezeCppProcesses("/opt/breeze-server", Path(tmp) / "model.gguf", tmp)
    processes.spawned = 0

    def supervise(stop):
        processes.spawned += 1
        processes._set(state=READY, url="http://127.0.0.1:1", token="t", server_pid=1)
        stop.wait()
    processes._supervise = supervise
    return processes


def breeze_speech():
    """A SpeechRelay double for an EngineVoice over Breeze processes."""
    engine = Namespace(wire_provider="local-breeze", on_activity=None, warm=lambda *args: None,
                       health=lambda: (False, "engine_stopped"))
    return Namespace(engine=engine, character="voice", language="zh", package="cid",
                     cancel=lambda reason="client_cancel", immediate=False: False)


def small_card():
    from voice.providers.breeze_cpp_proc import Device
    return [Device("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)]


class BreezeRuntimeTest(unittest.TestCase):
    """EngineVoice over BreezeCppProcesses that run no program: hand-offs, idle stops and mute."""

    def voice(self, **kwargs):
        processes = supervised(self)
        voice = EngineVoice(breeze_speech(), processes=processes, **kwargs)
        self.addCleanup(voice.close)
        return voice, processes

    def ready(self, processes):
        self.assertIsNotNone(processes.wait_for(lambda s: s.state == READY, 2), processes.status())

    def test_a_hold_waits_for_the_clause_being_synthesized_before_it_unloads(self):
        voice, processes = self.voice()
        voice.warm()
        self.ready(processes)
        handoff = voice_provider.VramHandoff(lambda: voice, small_card, lambda: True)
        voice._on_engine_activity(True)  # a clause streams
        released = []
        holding = threading.Thread(target=lambda: released.append(handoff.hold(30)))
        holding.start()
        time.sleep(0.2)
        self.assertEqual(processes.status().state, READY, "the clause streams on")
        voice._on_engine_activity(False)
        holding.join(5)
        self.assertEqual(processes.status()[:2], (STOPPED, "unloaded"))
        released[0]()
        self.ready(processes)
        voice._on_engine_activity(True)  # a clause that does not end
        with mock.patch.object(voice_provider, "HANDOFF_WAIT", 0.2):
            began = time.monotonic()
            release = handoff.hold(30)
        self.assertLess(time.monotonic() - began, 2.0, "bounded")
        self.assertEqual(processes.status()[:2], (STOPPED, "unloaded"))
        release()


class VramHandoffTest(unittest.TestCase):
    """VramHandoff over a voice double that counts unload() and load()."""

    def handoff(self, devices):
        from voice.providers.breeze_cpp_proc import Device as Listed
        self.voice = Namespace(unloads=0, loads=0)
        self.voice.unload = lambda: setattr(self.voice, "unloads", self.voice.unloads + 1) or True
        self.voice.load = lambda: setattr(self.voice, "loads", self.voice.loads + 1)
        self.listed = 0

        def listing():
            self.listed += 1
            return [Listed(*device) for device in devices]
        return voice_provider.VramHandoff(lambda: self.voice, listing, lambda: True)

    def test_a_hold_ends_by_itself_after_its_limit(self):
        handoff = self.handoff([("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)])
        handoff.hold(0.05)
        support.until(self, lambda: self.voice.loads == 1)
        self.assertFalse(handoff.unloaded())

    def test_a_hold_lists_and_unloads_nothing_while_the_voice_plug_in_is_off(self):
        from daemon import main
        from infra import plugins
        from voice.providers.breeze_cpp_proc import Device as Listed
        given = Namespace(motion_url="http://127.0.0.1:48830", motion_ssh_host=None, voice_provider="breeze_cpp",
                          breeze_server="/opt/breeze-server", state_dir="/state")
        voice = Namespace(unload=mock.Mock(return_value=True), load=mock.Mock())
        listing = [Listed("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)]
        with mock.patch.object(main, "MODEL_MEMORY", "win_vram_gib"), \
                mock.patch.object(main, "list_devices", return_value=listing) as listed, \
                mock.patch.dict(plugins.resolved, {"voice": False}):
            handoff = main.vram_handoff(given, Namespace(voice=voice), True)
            handoff.hold(30)()
            self.assertEqual((listed.call_count, voice.unload.call_count), (0, 0))
            plugins.resolved["voice"] = True  # turned on since: the next hold reads it
            handoff.hold(30)()
            self.assertEqual((listed.call_count, voice.unload.call_count, voice.load.call_count), (1, 1, 1))

    def test_handoff_loads_outside_its_lock(self):
        from voice.providers.breeze_cpp_proc import Device as Listed
        lock_held_on_load = []
        voice = Namespace(unloads=0, loads=0)
        voice.unload = lambda: setattr(voice, "unloads", voice.unloads + 1) or True
        handoff = voice_provider.VramHandoff(
            lambda: voice,
            lambda: [Listed("GPU", "Vulkan0", "RTX 3070", 7.0, 8.0)],
            lambda: True,
        )
        voice.load = lambda: (lock_held_on_load.append(handoff._lock.locked()),
                              setattr(voice, "loads", voice.loads + 1))
        release = handoff.hold(30)
        self.assertEqual((voice.unloads, handoff.unloaded()), (1, True))
        release()
        self.assertEqual((voice.loads, lock_held_on_load), (1, [False]))


if __name__ == "__main__":
    unittest.main()
