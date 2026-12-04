"""The local gsv.cpp engine against fake gsv_server and text sidecar processes: a package voice with a model is
registered under the base model's voices/, the first voiced line starts both processes, /tts streams into valid C2,
a cut disconnects, and server errors leave the line text only with their reason."""
from argparse import Namespace
import base64
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parents[2]
sys.path.insert(0, str(TESTS.parent))
sys.path.insert(0, str(TESTS / "fixtures"))

import support  # noqa: E402
from brain.characters import Repository  # noqa: E402
from character.binding import Bindings  # noqa: E402
from character_library import Library  # noqa: E402
import fake_gsv_server  # noqa: E402
from test_c2_writer import c2, collect  # noqa: E402
from test_voice_gsv_cpp_proc import DGPU_AND_IGPU, FAKE_SERVER, FAKE_SIDECAR, FakeProcesses  # noqa: E402
from voice import voice_provider  # noqa: E402
from voice.base_model import BaseModel, State  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine, register, voice_model  # noqa: E402
from voice.providers.gsv_cpp_proc import READY, STOPPED, GsvCppProcesses  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.voice_provider import EngineVoice, NoVoice, make_provider  # noqa: E402

FIXTURE = ROOT / "protocol" / "character-library" / "fixtures" / "voice-model-package"
BASE_FILES = {"cond": "gsv-cond-f16.gguf", "dit": "gsv-dit-f16all.gguf", "refcode": "gsv-refcode.gguf",
              "bert": "gsv-bert-f16.gguf", "hubert": "gsv-hubert-f16.gguf", "vocoder": "gsv-vocoder-f32.gguf",
              "filter": "resampy_kaiser_best.bin"}


class Base:
    """A BaseModel double: its root and a state the test sets."""

    def __init__(self, root, name="ready"):
        self.root, self.name = Path(root), name

    def state(self):
        return State(self.name)


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.library = Library(self.dir / "library")
        self.library.install(FIXTURE)
        self.repository = Repository(self.library.root / "current.json")
        self.base = Base(self.dir / "voice-base" / "v1")
        self.base.root.mkdir(parents=True)
        self.state_dir = self.dir / "state"
        self.state_dir.mkdir()
        self.record = self.dir / "record.jsonl"

    def model_entry(self):
        package = self.repository.package("voiced")
        return package, package.components["voice"]["model"]["languages"]["zh"]


class EngineTest(Case):
    def make(self, **env):
        procs = FakeProcesses(FAKE_SERVER, sys.executable, FAKE_SIDECAR, models_dir=self.base.root,
                              library_dir=self.repository.catalog.parent, state_dir=self.state_dir,
                              env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": DGPU_AND_IGPU, **env})
        self.addCleanup(procs.stop)
        relay = SpeechRelay(None, epoch=1, character="voiced", language="zh",
                            engine=lambda relay: GsvCppEngine(self.base, procs, self.repository))
        voice = EngineVoice(relay, base=self.base, processes=procs)
        relay.on_event = lambda kind, speech_id, attrs: voice.on_speech(kind, attrs)
        return procs, relay, voice

    def records(self, who):
        if not self.record.exists():
            return []
        return [r for r in map(json.loads, self.record.read_text(encoding="utf-8").splitlines()) if r["who"] == who]

    def test_the_first_voiced_line_starts_the_engine_and_streams_valid_c2(self):
        procs, relay, voice = self.make()
        self.assertEqual(procs.status().state, STOPPED, "nothing starts before a line is voiced")
        self.assertEqual(relay.engine.health(), (False, "engine_stopped"))
        utterance = relay.begin_utterance("line-1", generation=0)
        speech_id = relay.add_clause(utterance, "你好。")
        relay.end_utterance(utterance)
        lines = collect(relay, 60)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertEqual({line["speech_id"] for line in lines}, {speech_id})
        self.assertEqual(lines[0]["engine"], {"kind": "local", "provider": "gsv_cpp"})
        self.assertEqual([line["event"] for line in lines if line["event"] != "audio"],
                         ["speech.begin", "segment", "complete"], "no timing marks, so no cues")
        pcm = b"".join(base64.b64decode(line["pcm_base64"]) for line in lines if line["event"] == "audio")
        self.assertEqual(pcm, b"".join(map(fake_gsv_server.segment_pcm, range(fake_gsv_server.SEGMENTS))),
                         "the WAV header is skipped and 48 kHz audio passes unchanged")
        package, entry = self.model_entry()
        [tts] = self.records("tts")
        self.assertEqual(tts["body"], {"text": "你好。", "text_lang": "zh", "voice": "voiced-zh-1.0.0",
                                       "ref_audio_path": str(package.resolve(entry["reference"])),
                                       "prompt_text": entry["reference"]["text"], "prompt_lang": "zh", "stream": True})
        self.assertEqual(procs.status().state, READY)
        self.assertEqual(relay.engine.health(), (True, None))
        support.until(self, lambda: voice.state().state == "ready")
        self.base.name = "downloading"
        self.assertEqual(relay.engine.health(), (False, "base_not_ready"))
        voice.close()
        self.assertEqual(procs.status().state, STOPPED)

    def test_a_cut_mid_stream_disconnects(self):
        procs, relay, voice = self.make(FAKE_GSV_TTS_HOLD="1")
        relay.speak("line-1", "你好")
        support.until(self, lambda: any(item["data"]["event"] == "audio" for item in relay.lines.since(0)), 60)
        self.assertTrue(relay.cancel())
        lines = collect(relay, 10)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "client_cancel"))
        support.until(self, lambda: self.records("tts-disconnected"), 10)

    def failed(self, reason, **env):
        procs, relay, voice = self.make(**env)
        relay.speak("line-1", "你好")
        support.until(self, lambda: voice.state().reason == reason, 60, f"{voice.state()} is not {reason}")
        self.assertEqual(voice.state().state, "unreachable")
        self.assertEqual(relay.lines.since(0), [], "nothing reached the renderer: the line stays text only")

    def test_a_sidecar_503_leaves_the_line_text_only(self):
        self.failed("http_503", FAKE_GSV_TTS_STATUS="503")
        self.assertEqual(len(self.records("tts")), 1)

    def test_an_unknown_voice_400_leaves_the_line_text_only(self):
        self.failed("http_400", FAKE_GSV_HIDE_VOICES="1")
        self.assertEqual(self.records("tts"), [], "no /tts without the voice")

    def test_a_stream_without_audio_leaves_the_line_text_only(self):
        self.failed("empty_stream", FAKE_GSV_TTS_EMPTY="1")

    def test_a_voice_without_a_model_leaves_the_line_text_only(self):
        procs, relay, voice = self.make()
        relay.character = "voice_a"
        relay.speak("line-1", "你好")
        support.until(self, lambda: voice.state().reason == "no_voice_model")
        self.assertEqual(procs.status().state, STOPPED)


class RegistrationTest(Case):
    def manifest(self):
        return self.base.root / "voices" / "voiced-zh" / "manifest.json"

    def test_the_manifest_names_the_package_ar_and_the_base_files(self):
        package, entry = self.model_entry()
        self.assertEqual(register(self.base.root, voice_model(self.repository, "voiced", "zh")), "voiced-zh-1.0.0")
        document = json.loads(self.manifest().read_bytes())
        ar = package.resolve(entry["ar"])
        self.assertEqual(document, {"name": "voiced-zh-1.0.0", "version": "v5turbo", "ar": str(ar),
                                    **{key: f"../../{name}" for key, name in BASE_FILES.items()}})
        self.assertTrue(Path(document["ar"]).is_absolute())
        self.assertEqual(Path(document["ar"]).read_bytes()[:4], b"GGUF")
        for key, name in BASE_FILES.items():
            self.assertEqual(os.path.normpath(self.manifest().parent / document[key]), str(self.base.root / name))
        written = self.manifest().stat().st_ino
        register(self.base.root, voice_model(self.repository, "voiced", "zh"))
        self.assertEqual(self.manifest().stat().st_ino, written, "an unchanged voice is not written again")

    def test_a_new_package_version_rewrites_the_manifest(self):
        register(self.base.root, voice_model(self.repository, "voiced", "zh"))
        before = json.loads(self.manifest().read_bytes())
        update = self.dir / "update"
        shutil.copytree(FIXTURE, update)
        definition = json.loads((update / "character.json").read_text(encoding="utf-8"))
        definition["version"] = "1.0.1"
        (update / "character.json").write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")
        self.library.install(update, replace=True)
        self.assertEqual(register(self.base.root, voice_model(self.repository, "voiced", "zh")), "voiced-zh-1.0.1")
        after = json.loads(self.manifest().read_bytes())
        self.assertEqual(after["name"], "voiced-zh-1.0.1")
        self.assertNotEqual(after["ar"], before["ar"])
        self.assertTrue(Path(after["ar"]).is_file())

    def test_no_model_for_another_voice_or_language(self):
        self.assertIsNone(voice_model(self.repository, "voice_a", "zh"))
        self.assertIsNone(voice_model(self.repository, "voiced", "ja"))


class ProviderTest(Case):
    def bindings(self, repository=None):
        return Bindings(self.state_dir, repository or self.repository, lambda: "game")

    def args(self, **changes):
        return Namespace(**{"character": "voiced", "tts_url": None, "tts_ensure_host": None, "tts_ensure_script": None,
                            "gsv_server": "/opt/gsv_server", "gsv_sidecar_python": "/opt/python3",
                            "gsv_sidecar_script": "/opt/text_sidecar.py", "state_dir": str(self.state_dir),
                            **changes})

    def test_a_package_with_a_model_defaults_to_gsv_cpp_and_a_user_binding_wins(self):
        bindings = self.bindings()
        self.assertEqual(bindings.effective("voiced")["voice"],
                         {"provider": "gsv_cpp", "voice_id": "voiced", "language": "zh", "source": "package"})
        self.assertEqual(bindings.provider("voiced"), "gsv_cpp")
        bindings.set_voice("voiced", "uploaded", "zh")
        self.assertEqual(bindings.provider("voiced"), "gsv_remote")
        self.assertEqual(self.bindings(Repository()).provider("aster"), "gsv_remote", "no model: the remote engine")

    def test_gsv_cpp_without_its_programs_is_text_only_with_a_reason(self):
        for missing in ("gsv_server", "gsv_sidecar_python", "gsv_sidecar_script"):
            for url in (None, "http://127.0.0.1:9888"):
                with self.subTest(missing=missing, url=url):
                    voice = make_provider(self.args(**{missing: None, "tts_url": url}), self.bindings(), 7, None)
                    self.assertIsInstance(voice, NoVoice)
                    self.assertEqual(voice.state().wire(0.0)["reason"], "not_configured:gsv_cpp")

    def test_gsv_cpp_runs_without_a_tts_url_from_the_base_model(self):
        local = voice_provider.paths.local_support_dir
        voice_provider.paths.local_support_dir = lambda: self.dir / "support"
        self.addCleanup(setattr, voice_provider.paths, "local_support_dir", local)
        voice = make_provider(self.args(), self.bindings(), 7, None)
        self.assertIsInstance(voice, EngineVoice)
        self.assertIsInstance(voice.relay().engine, GsvCppEngine)
        self.assertEqual((voice.relay().character, voice.relay().language), ("voiced", "zh"))
        self.assertIsInstance(voice.base, BaseModel)
        self.assertEqual(voice.base.root, self.dir / "support" / "voice-base" / voice.base.manifest.version)
        procs = voice.processes
        self.assertIsInstance(procs, GsvCppProcesses)
        self.assertEqual((procs.server_bin, procs.sidecar_python, procs.sidecar_script),
                         (Path("/opt/gsv_server"), Path("/opt/python3"), Path("/opt/text_sidecar.py")))
        self.assertEqual((procs.models_dir, procs.library_dir, procs.root),
                         (voice.base.root, self.repository.catalog.parent, self.state_dir / "gsv_cpp"))
        self.assertEqual(procs.status().state, STOPPED, "started by the first voiced line, not here")
        self.assertIsNone(voice.ensurer)


if __name__ == "__main__":
    unittest.main()
