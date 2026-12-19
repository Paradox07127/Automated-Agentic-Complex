"""The local gsv.cpp engine against fake gsv_server and text sidecar processes: a package voice with a model is
registered under the base model's voices/, the first voiced line starts both processes, /tts streams into valid C2,
a cut disconnects, and server errors leave the line text only with their reason."""
from argparse import Namespace
import base64
import hashlib
import http.client
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit
import wave

import numpy as np

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parents[2]
sys.path.insert(0, str(TESTS.parent))
sys.path.insert(0, str(TESTS / "fixtures"))

import support  # noqa: E402
from brain.characters import Repository  # noqa: E402
from brain.language import ReplyLanguage  # noqa: E402
from character.binding import Bindings  # noqa: E402
from character_library import Library  # noqa: E402
from daemon import main as daemon_main  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from daemon.error_record import ErrorLog  # noqa: E402
import fake_gsv_server  # noqa: E402
from infra.platform import plain_path  # noqa: E402
from test_c2_writer import c2, collect  # noqa: E402
import test_server as helpers  # noqa: E402
from test_voice_gsv_cpp_proc import DGPU_AND_IGPU, FAKE_SERVER, FAKE_SIDECAR, FakeProcesses  # noqa: E402
from voice import postprocess, voice_provider  # noqa: E402
from voice.base_model import BaseModel, State  # noqa: E402
from voice.providers import gsv_cpp  # noqa: E402
from voice.providers.base import ClauseRequest, EngineError  # noqa: E402
from voice.providers.gsv_api import GsvApiEngine  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine, register, voice_model  # noqa: E402
from voice.providers.gsv_cpp_proc import READY, STARTING, STOPPED, GsvCppProcesses, GsvCppStatus  # noqa: E402
from voice.providers.gsv_remote import GsvRemoteEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import EMPTY, VoiceTuning, request_fields  # noqa: E402
from test_voice_diag import SpokenEngine  # noqa: E402
from api.handler import Handler  # noqa: E402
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
        self.package_file = support.pack(FIXTURE, self.dir / "voiced.acchar")
        self.library.install(self.package_file)
        self.repository = Repository(self.library.root / "current.json")
        self.base = Base(self.dir / "voice-base" / "v1")
        self.base.root.mkdir(parents=True)
        self.state_dir = self.dir / "state"
        self.state_dir.mkdir()
        self.record = self.dir / "record.jsonl"

    def model_entry(self):
        package = self.repository.package("voiced")
        return package, package.components["voice"]["model"]["languages"]["zh"]

    def ar_key(self, cid="voiced"):
        """The digest of the path of package cid's zh AR that keys its registered voice."""
        package = self.repository.package(cid)
        ar = package.unpacked_path(package.components["voice"]["model"]["languages"]["zh"]["ar"])
        return hashlib.sha256(plain_path(ar).encode()).hexdigest()[:12]

    def voice_name(self, version="1.0.0", variant="v5turbo", cid="voiced"):
        return f"{cid}-zh-{variant}-{version}-{self.ar_key(cid)}"

    def install_copy(self, change, replace=False):
        """Installs a copy of the fixture after change(definition, its directory)."""
        copy = Path(tempfile.mkdtemp(dir=self.dir)) / "package"
        shutil.copytree(FIXTURE, copy)
        definition = json.loads((copy / "character.json").read_text(encoding="utf-8"))
        change(definition, copy)
        (copy / "character.json").write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")
        self.library.install(support.pack(copy), replace=replace)


def fixed(segments):
    """The s16le text segments' PCM after the TTS service's fix, the last one's tail trimmed."""
    return b"".join(postprocess.segment(np.frombuffer(pcm, "<i2"), 48000, i + 1 == len(segments)).astype("<i2").tobytes()
                    for i, pcm in enumerate(segments))


def wav_header(fmt_size=16, fmt=1, channels=1, rate=48000, chunk=b"data"):
    return (b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVEfmt "
            + struct.pack("<IHHIIHH", fmt_size, fmt, channels, rate, rate * channels * 2, channels * 2, 16)
            + chunk + struct.pack("<I", 0xFFFFFFFF))


class Server:
    """A gsv_server double on a loopback port: /set_gpt_weights answers 200, POST /tts streams tts (its first 44 bytes,
    then the rest, cut at each offset of cuts), /health answers ready, /metrics its errors. While hold is set, /health and the stream after its
    first 44 bytes wait, and while hold_switch is set so does the answer to /set_gpt_weights. With fail set a stream
    counts an error before it ends, as gsv_server's does when synthesis fails. requests lists each (method, path); events each ("switch", voice), ("tts", voice) and ("end", voice);
    connections counts the connections accepted, sockets holds them. /tts answers 500 for a voice it was never
    switched to, as gsv_server's does without a rescan, and refusal's (status, body) instead of audio when set."""

    def __init__(self, test, tts=b""):
        self.tts, self.requests = tts, []
        self.hold, self.go, self.hold_switch = threading.Event(), threading.Event(), threading.Event()
        self.errors, self.fail, self.cuts = 0, False, ()
        self.known, self.events, self.sockets, self.connections, self.refusal = set(), [], [], 0, None
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def setup(self):
                super().setup()
                owner.connections += 1
                owner.sockets.append(self.connection)

            def wait(self):
                if owner.hold.is_set():
                    owner.go.wait(10)

            def refuse(self, status, body):
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                owner.requests.append(("GET", self.path))
                if self.path.startswith("/set_gpt_weights"):
                    name = parse_qs(urlsplit(self.path).query)["weights_path"][0]
                    owner.known.add(name)
                    owner.events.append(("switch", name))
                    if owner.hold_switch.is_set():
                        owner.go.wait(10)
                if self.path == "/health":
                    self.wait()
                body = json.dumps({"errors": owner.errors} if self.path == "/metrics" else
                                  {"ok": True, "engine": "ready", "sidecar": True}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                owner.requests.append(("POST", self.path))
                voice = json.loads(self.rfile.read(int(self.headers["Content-Length"]))).get("voice")
                if owner.refusal is not None:
                    return self.refuse(*owner.refusal)
                if voice not in owner.known:
                    return self.refuse(500, json.dumps({"message": f"unknown voice: {voice}", "code": "engine"}).encode())
                owner.events.append(("tts", voice))
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                try:
                    edges = (0, 44, *owner.cuts, len(owner.tts))
                    for part in (owner.tts[start:end] for start, end in zip(edges, edges[1:])):
                        if part:
                            self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                            self.wfile.flush()
                        self.wait()
                    if owner.fail:
                        owner.errors += 1
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass
                finally:
                    owner.events.append(("end", voice))
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.handle_error = lambda request, address: None  # a client that leaves mid-stream
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)
        test.addCleanup(self.go.set)


class Ready:
    """A GsvCppProcesses double, ready at url with server pid; starts counts start()."""

    def __init__(self, url):
        self.url, self.starts, self.pid = url, 0, 1

    def start(self):
        self.starts += 1

    def status(self):
        return GsvCppStatus(READY, None, self.url, None, "cpu", self.pid, 2)

    def wait_for(self, predicate, timeout):
        return self.status() if predicate(self.status()) else None


class Starting(Ready):
    """A GsvCppProcesses double that starts and turns ready at url on ready(); waiting holds the threads in wait_for."""

    def __init__(self, url):
        super().__init__(url)
        self.state, self.waiting = STARTING, set()
        self.cond = threading.Condition()

    def ready(self):
        with self.cond:
            self.state = READY
            self.cond.notify_all()

    def status(self):
        return GsvCppStatus(self.state, None, self.url if self.state == READY else None, None, "cpu", 1, 2)

    def wait_for(self, predicate, timeout):
        with self.cond:
            self.waiting.add(threading.get_ident())
            try:
                return self.status() if self.cond.wait_for(lambda: predicate(self.status()), timeout) else None
            finally:
                self.waiting.discard(threading.get_ident())


class Stopping(Ready):
    """A GsvCppProcesses double ready at url whose stop() is stopped at once and holds until go is set, as
    GsvCppProcesses's ends its processes, ignoring a start() meanwhile; a start() after it makes it ready again."""

    def __init__(self, url):
        super().__init__(url)
        self.state, self.stopping, self.go = READY, threading.Event(), threading.Event()
        self.cond = threading.Condition()

    def start(self):
        self.starts += 1
        if not self.stopping.is_set():
            self.set(READY)

    def stop(self):
        self.set(STOPPED)
        self.stopping.set()
        self.go.wait(10)
        self.stopping.clear()

    def set(self, state):
        with self.cond:
            self.state = state
            self.cond.notify_all()

    def status(self):
        return GsvCppStatus(self.state, None, self.url if self.state == READY else None, None, "cpu", 1, 2)

    def wait_for(self, predicate, timeout):
        with self.cond:
            return self.status() if self.cond.wait_for(lambda: predicate(self.status()), timeout) else None


def clause(voice="voiced"):
    return ClauseRequest("你好。", voice, "zh", {}, None, int(time.time() * 1000) + 60000, {}, package="voiced")


class EngineTest(Case):
    def make(self, variant="v5turbo", **env):
        procs = FakeProcesses(FAKE_SERVER, sys.executable, FAKE_SIDECAR, models_dir=self.base.root,
                              library_dir=self.repository.catalog.parent, state_dir=self.state_dir,
                              env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": DGPU_AND_IGPU, **env})
        self.addCleanup(procs.stop)
        relay = SpeechRelay(None, epoch=1, character="voiced", language="zh", package="voiced",
                            engine=lambda relay: GsvCppEngine(self.base, procs, self.repository, variant))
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
        self.assertEqual(pcm, fixed([fake_gsv_server.segment_pcm(i) for i in range(fake_gsv_server.SEGMENTS)]),
                         "the WAV header is skipped and 48 kHz audio passes with the fix")
        package, entry = self.model_entry()
        [tts] = self.records("tts")
        self.assertEqual(tts["body"], {"text": "你好。", "text_lang": "zh", "voice": self.voice_name(),
                                       "ref_audio_path": plain_path(package.unpacked_path(entry["references"][0])),
                                       "prompt_text": entry["references"][0]["text"], "prompt_lang": "zh", "stream": True})
        self.assertEqual(procs.status().state, READY)
        self.assertEqual(relay.engine.health(), (True, None))
        support.until(self, lambda: voice.state().state == "ready")
        self.base.name = "downloading"
        self.assertEqual(relay.engine.health(), (False, "base_not_ready"))
        voice.close()
        self.assertEqual(procs.status().state, STOPPED)

    def test_warm_speaks_one_short_line_in_the_voice_once_the_processes_are_ready(self):
        procs, relay, voice = self.make()
        procs.start()
        relay.engine.warm("voiced", "zh", "voiced")
        [tts] = self.records("tts")
        self.assertEqual((tts["body"]["text"], tts["body"]["voice"], tts["body"]["stream"]),
                         ("你好。", self.voice_name(), True))
        self.assertEqual(relay.lines.since(0), [], "its audio reaches no one")

    def test_warm_on_stopped_processes_starts_nothing(self):
        procs, relay, voice = self.make()
        relay.engine.warm("voiced", "zh", "voiced")
        self.assertEqual((procs.status().state, self.records("tts")), (STOPPED, []))

    def test_close_ends_a_warm_under_way_and_its_processes(self):
        procs, relay, voice = self.make()
        procs.start()
        warm = threading.Thread(target=relay.engine.warm, args=("voiced", "zh", "voiced"), daemon=True)
        warm.start()
        voice.close()
        warm.join(10)
        self.assertFalse(warm.is_alive())
        self.assertEqual(procs.status().state, STOPPED)

    def test_wake_starts_stopped_processes_and_warms_them_but_leaves_running_ones_alone(self):
        procs, relay, voice = self.make()
        voice.wake()
        support.until(self, lambda: self.records("tts"), 60)
        [tts] = self.records("tts")
        self.assertEqual(tts["body"]["text"], "你好。")
        with mock.patch.object(relay.engine, "warm") as warm:
            voice.wake()
        warm.assert_not_called()

    def test_a_clause_arriving_while_the_sidecar_warms_its_front_end_waits_for_it(self):
        warmed = self.dir / "warmed"
        procs, relay, voice = self.make(FAKE_GSV_SIDECAR_WARM_FILE=str(warmed))
        utterance = relay.begin_utterance("line-1", generation=0)
        relay.add_clause(utterance, "你好。")
        relay.end_utterance(utterance)
        support.until(self, lambda: self.records("server"), 60)
        argv = self.records("server")[0]["argv"]
        port = argv[argv.index("--port") + 1]

        def answers():
            conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=1)
            try:
                conn.request("GET", "/health")
                return json.loads(conn.getresponse().read())["sidecar"]
            except OSError:
                return False
            finally:
                conn.close()
        support.until(self, answers, 30, "gsv_server answers beside the warming sidecar")
        time.sleep(10 * FakeProcesses.READY_POLL_S)  # the supervisor would have taken the server as ready by now
        self.assertEqual((procs.status().state, self.records("tts")), (STARTING, []))
        touched = time.time()
        warmed.touch()
        lines = collect(relay, 60)
        self.assertEqual(lines[-1]["event"], "complete")
        [tts] = self.records("tts")
        self.assertGreaterEqual(tts["at"], touched)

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

    def test_inference_tuning_reaches_tts(self):
        procs, relay, voice = self.make()
        relay.tuning = lambda: request_fields({**EMPTY, "profile": "fast", "postprocess": "fix", "reference_id": "r1",
                                               "temperature": 0.7, "top_k": 20, "sample_steps": 8, "cfg_rate": 1.5})
        relay.speak("line-1", "你好。")
        collect(relay, 60)
        [tts] = self.records("tts")
        self.assertEqual({key: tts["body"].get(key) for key in ("temperature", "top_k", "sample_steps", "cfg_rate")},
                         {"temperature": 0.7, "top_k": 20, "sample_steps": 8, "cfg_rate": 1.5})
        self.assertFalse({"model_profile", "postprocess", "reference_id", "inference_overrides"} & set(tts["body"]),
                         "the remote service's fields gsv_server does not take")
        package, entry = self.model_entry()
        self.assertEqual(tts["body"]["ref_audio_path"], plain_path(package.unpacked_path(entry["references"][0])),
                         "a reference id her package does not have reads as the default")

    def test_the_chosen_reference_clip_prompts_the_line(self):
        procs, relay, voice = self.make()
        relay.tuning = lambda: request_fields({**EMPTY, "reference_id": "reference-2"})
        relay.speak("line-1", "你好。")
        collect(relay, 60)
        [tts] = self.records("tts")
        package, entry = self.model_entry()
        self.assertEqual((tts["body"]["ref_audio_path"], tts["body"]["prompt_text"]),
                         (plain_path(package.unpacked_path(entry["references"][1])), "这是第二段参考文本。"))

    def test_a_clause_s_emotion_picks_the_clip_tagged_with_it(self):
        procs, relay, voice = self.make()
        package, entry = self.model_entry()
        entry["references"][1]["emotions"] = ["happy"]
        utterance = relay.begin_utterance("line-1", generation=0)
        relay.add_clause(utterance, "你好。", emotion="happy")
        relay.end_utterance(utterance)
        collect(relay, 60)
        [tts] = self.records("tts")
        self.assertEqual((tts["body"]["ref_audio_path"], tts["body"]["prompt_text"]),
                         (plain_path(package.unpacked_path(entry["references"][1])), "这是第二段参考文本。"))

    def test_an_english_line_in_a_chinese_voice_sends_english_text_with_the_chinese_prompt(self):
        procs, relay, voice = self.make()
        relay.text_language = lambda: "en"
        relay.speak("line-1", "Hello there.")
        lines = collect(relay, 60)
        [tts] = self.records("tts")
        self.assertEqual((tts["body"]["text_lang"], tts["body"]["prompt_lang"]), ("en", "zh"))
        self.assertEqual(tts["body"]["voice"], self.voice_name(), "the zh model, the only one the voice has")
        self.assertEqual(lines[0]["lang"], "en")

    def test_under_v5dev_the_same_package_streams_in_its_v5dev_voice(self):
        procs, relay, voice = self.make("v5dev")
        relay.speak("line-1", "你好。")
        collect(relay, 60)
        [tts] = self.records("tts")
        self.assertFalse({"sample_steps", "cfg_rate"} & set(tts["body"]), "gsv_server resolves them per voice")
        self.assertEqual(tts["body"]["voice"], self.voice_name(variant="v5dev"))

    def test_a_stream_whose_synthesis_fails_after_its_first_segment_is_not_complete(self):
        procs, relay, voice = self.make(FAKE_GSV_TTS_FAIL="1")
        relay.speak("line-1", "你好。")
        lines = collect(relay, 60)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertIn("audio", [line["event"] for line in lines])
        self.assertEqual((lines[-1]["event"], lines[-1].get("reason")), ("cancelled", "error"),
                         "the first segment's audio is not the whole clause")

    def test_a_user_s_voice_without_a_package_model_leaves_the_line_text_only(self):
        procs, relay, voice = self.make()
        relay.character, relay.package = "voiced", None
        relay.speak("line-1", "你好")
        support.until(self, lambda: voice.state().reason == "no_voice_model")
        self.assertEqual(procs.status().state, STOPPED)


class RegistrationTest(Case):
    def manifest(self):
        return self.base.root / "voices" / f"voiced-zh-{self.ar_key()}" / "manifest.json"

    def test_the_manifest_names_the_package_ar_and_the_base_files(self):
        package, entry = self.model_entry()
        self.assertEqual(register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5turbo")), self.voice_name())
        document = json.loads(self.manifest().read_bytes())
        ar = package.unpacked_path(entry["ar"])
        self.assertEqual(document, {"name": self.voice_name(), "version": "v5turbo", "ar": plain_path(ar),
                                    **{key: f"../../{name}" for key, name in BASE_FILES.items()}})
        self.assertTrue(Path(document["ar"]).is_absolute())
        self.assertEqual(Path(document["ar"]).read_bytes()[:4], b"GGUF")
        for key, name in BASE_FILES.items():
            self.assertEqual(os.path.normpath(self.manifest().parent / document[key]), str(self.base.root / name))
        written = self.manifest().stat().st_ino
        register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5turbo"))
        self.assertEqual(self.manifest().stat().st_ino, written, "an unchanged voice is not written again")

    def test_a_new_package_version_registers_its_own_manifest(self):
        register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5turbo"))
        before = json.loads(self.manifest().read_bytes())
        update = self.dir / "update"
        shutil.copytree(FIXTURE, update)
        definition = json.loads((update / "character.json").read_text(encoding="utf-8"))
        definition["version"] = "1.0.1"
        (update / "character.json").write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")
        self.library.install(support.pack(update), replace=True)
        self.assertEqual(register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5turbo")),
                         self.voice_name("1.0.1"))
        after = json.loads(self.manifest().read_bytes())
        self.assertEqual(after["name"], self.voice_name("1.0.1"))
        self.assertNotEqual(after["ar"], before["ar"])
        self.assertTrue(Path(after["ar"]).is_file())

    def test_the_same_package_in_another_library_registers_its_own_voice(self):
        other = Library(self.dir / "other-library")
        other.install(self.package_file)
        others = Repository(other.root / "current.json")
        mine = register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5turbo"))
        theirs = register(self.base.root, voice_model(others, "voiced", "zh", "v5turbo"))
        self.assertNotEqual(mine, theirs, "gsv_server keeps a voice it scanned by name, so a name names one AR")
        registered = {document["name"]: document["ar"] for document in
                      (json.loads(path.read_bytes()) for path in (self.base.root / "voices").glob("*/manifest.json"))}
        package = others.package("voiced")
        self.assertEqual(registered, {
            mine: plain_path(self.model_entry()[0].unpacked_path(self.model_entry()[1]["ar"])),
            theirs: plain_path(package.unpacked_path(package.components["voice"]["model"]["languages"]["zh"]["ar"]))})

    def test_no_model_for_no_package_another_package_or_language(self):
        self.assertIsNone(voice_model(self.repository, None, "zh", "v5turbo"))
        self.assertIsNone(voice_model(self.repository, "voice_a", "zh", "v5turbo"))
        self.assertIsNone(voice_model(self.repository, "voiced", "ja", "v5turbo"))

    def test_under_v5dev_the_package_ar_registers_with_the_v5dev_base_files(self):
        register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5turbo"))
        self.assertEqual(register(self.base.root, voice_model(self.repository, "voiced", "zh", "v5dev")),
                         self.voice_name(variant="v5dev"), "a new name, so gsv_server reads the manifest again")
        document = json.loads(self.manifest().read_bytes())
        self.assertEqual(document["version"], "v5dev")
        self.assertEqual(document["ar"], plain_path(self.model_entry()[0].unpacked_path(self.model_entry()[1]["ar"])))
        self.assertEqual({key: document[key] for key in BASE_FILES},
                         {**{key: f"../../{name}" for key, name in BASE_FILES.items()},
                          "cond": "../../gsv-v5dev-cond-f16.gguf", "dit": "../../gsv-v5dev-dit-f16all.gguf",
                          "refcode": "../../gsv-v5dev-refcode.gguf"})

    def test_the_setting_not_the_package_picks_the_variant(self):
        self.repository.package("voiced").components["voice"]["model"]["variant"] = "v5dev"
        self.assertEqual(voice_model(self.repository, "voiced", "zh", "v5turbo").variant, "v5turbo")


class EmotionReferenceTest(Case):
    """The first clip listing the clause's emotion prompts it, else the chosen clip, else the first."""

    def setUp(self):
        super().setUp()
        package, entry = self.model_entry()
        entry["references"][1]["emotions"] = ["happy", "shy"]
        self.clips = [package.unpacked_path(reference) for reference in entry["references"]]

    def clip(self, reference, emotion):
        return voice_model(self.repository, "voiced", "zh", "v5turbo", reference, emotion).reference

    def test_an_emotion_a_clip_lists_picks_that_clip_over_the_chosen_one(self):
        self.assertEqual(self.clip(None, "happy"), self.clips[1])
        self.assertEqual(self.clip("reference-1", "shy"), self.clips[1])

    def test_an_emotion_no_clip_lists_reads_as_the_chosen_clip_else_the_first(self):
        self.assertEqual(self.clip("reference-2", "sad"), self.clips[1])
        self.assertEqual(self.clip(None, "sad"), self.clips[0])

    def test_no_emotion_keeps_the_chosen_clip_else_the_first(self):
        self.assertEqual(self.clip(None, None), self.clips[0])
        self.assertEqual(self.clip("reference-2", None), self.clips[1])


class StreamTest(Case):
    """One clause stream against a gsv_server double that is ready at once."""

    def engine(self, tts=b""):
        server = Server(self, tts)
        processes = Ready(server.url)
        return server, processes, GsvCppEngine(self.base, processes, self.repository, "v5turbo")

    def test_a_stream_closed_before_its_first_next_opens_nothing(self):
        server, processes, engine = self.engine(wav_header() + bytes(4800))
        stream = engine.synthesize_clause(clause())
        self.assertFalse(stream.close())
        with self.assertRaises(StopIteration):
            next(stream)
        self.assertEqual(processes.starts, 0, "no supervisor start")
        self.assertFalse((self.base.root / "voices").exists(), "no voice registered")
        self.assertEqual(server.requests, [])

    def test_warm_on_ready_processes_does_not_start_them(self):
        server, processes, engine = self.engine(wav_header() + bytes(4800))
        engine.warm("voiced", "zh", "voiced")
        self.assertEqual(processes.starts, 0, "no supervisor start")
        self.assertEqual(server.requests, [("GET", f"/set_gpt_weights?weights_path={self.voice_name()}"),
                                           ("GET", "/metrics"), ("POST", "/tts"), ("GET", "/metrics")])

    def test_a_clause_that_arrives_during_an_idle_stop_starts_the_processes_once_they_stopped(self):
        server = Server(self, wav_header() + bytes(4800))
        processes = Stopping(server.url)
        self.addCleanup(processes.go.set)
        engine = GsvCppEngine(self.base, processes, self.repository, "v5turbo")
        voice = EngineVoice(SimpleNamespace(engine=engine), base=self.base, processes=processes, local_idle=None)
        threading.Thread(target=voice._idle_stop, daemon=True).start()
        self.assertTrue(processes.stopping.wait(5))
        request = ClauseRequest("你好。", "voiced", "zh", {}, None, int(time.time() * 1000) + 3000, {}, package="voiced")
        stream = engine.synthesize_clause(request)
        self.addCleanup(stream.close)
        pcm = []
        line = threading.Thread(target=lambda: pcm.extend(chunk.pcm for chunk in stream), daemon=True)
        line.start()
        support.until(self, lambda: processes.starts == 1)
        processes.go.set()
        line.join(10)
        self.assertEqual((b"".join(pcm), processes.starts), (bytes(4800), 2),
                         "the start the stop ignored, then one once it stopped")

    def test_a_warm_that_finds_a_clause_waiting_for_the_processes_leaves_the_engine_to_it(self):
        server = Server(self, wav_header() + bytes(4800))
        processes = Starting(server.url)
        engine = GsvCppEngine(self.base, processes, self.repository, "v5turbo")
        stream = self.stream(engine)
        line = threading.Thread(target=list, args=(stream,), daemon=True)
        line.start()
        warm = threading.Thread(target=engine.warm, args=("voiced", "zh", "voiced"), daemon=True)
        warm.start()
        support.until(self, lambda: len(processes.waiting) == 2)
        processes.ready()
        for thread in (warm, line):
            thread.join(10)
        self.assertEqual(server.requests.count(("POST", "/tts")), 1, "only the clause's")

    def stream(self, engine):
        stream = engine.synthesize_clause(clause())
        self.addCleanup(stream.close)
        return stream

    def failure(self, engine):
        """The EngineError code engine's stream for one clause ends with."""
        with self.assertRaises(EngineError) as caught:
            list(self.stream(engine))
        return caught.exception.code

    def test_a_valid_header_passes_its_pcm(self):
        server, processes, engine = self.engine(wav_header() + bytes(range(256)) * 20)
        self.assertEqual(b"".join(chunk.pcm for chunk in self.stream(engine)), fixed([bytes(range(256)) * 20]))

    def test_a_header_other_than_48_khz_mono_s16_pcm_with_its_data_chunk_is_a_bad_stream(self):
        bodies = {"json error": json.dumps({"message": "text sidecar unreachable, " * 3, "code": "sidecar"}).encode(),
                  "24 kHz": wav_header(rate=24000), "stereo": wav_header(channels=2), "float": wav_header(fmt=3),
                  "extended fmt": wav_header(fmt_size=18), "no data chunk": wav_header(chunk=b"LIST")}
        for name, body in bodies.items():
            with self.subTest(name):
                server, processes, engine = self.engine(body + bytes(4800))
                self.assertEqual(self.failure(engine), "bad_stream")

    def test_an_end_with_half_a_sample_is_a_bad_stream(self):
        server, processes, engine = self.engine(wav_header() + bytes(4801))
        self.assertEqual(self.failure(engine), "bad_stream")

    def test_http_chunks_of_odd_length_pass_every_sample(self):
        server, processes, engine = self.engine(wav_header() + bytes(4800))
        server.cuts = (47,)
        self.assertEqual(b"".join(chunk.pcm for chunk in self.stream(engine)), bytes(4800))

    def test_a_whole_sample_end_the_server_counted_as_an_error_is_a_failed_synthesis(self):
        server, processes, engine = self.engine(wav_header() + bytes(4800))
        server.errors, server.fail = 5, True
        self.assertEqual(self.failure(engine), "synthesis_failed")

    def test_a_timed_out_stream_makes_the_next_health_check_ask_the_server(self):
        server, processes, engine = self.engine(wav_header() + bytes(4800))
        for name, value in (("STREAM_S", 0.5), ("HEALTH_S", 0.5)):
            self.addCleanup(setattr, gsv_cpp, name, getattr(gsv_cpp, name))
            setattr(gsv_cpp, name, value)
        self.assertEqual(engine.health(), (True, None))
        server.hold.set()
        self.assertEqual(self.failure(engine), "unreachable")
        self.assertEqual(engine.health(), (False, "engine_unresponsive"), "the server is asked and does not answer")
        self.assertIn(("GET", "/health"), server.requests)
        server.hold.clear()
        self.assertEqual(engine.health(), (True, None), "it answers again")
        asked = server.requests.count(("GET", "/health"))
        self.assertEqual(engine.health(), (True, None))
        self.assertEqual(server.requests.count(("GET", "/health")), asked, "an answer ends the asking")


class ServerRequestsTest(Case):
    """What one engine asks one gsv_server for over several clauses: "voiced" and "another" carry their own voice
    models."""

    def setUp(self):
        super().setUp()

        def another(definition, copy):
            definition["id"] = definition["components"]["voice"]["character"] = "another"
            definition["source_identity"]["character_id"] = "another"
        self.install_copy(another)
        self.server = Server(self, wav_header() + bytes(4800))
        self.processes = Ready(self.server.url)
        self.engine = GsvCppEngine(self.base, self.processes, self.repository, "v5turbo")

    def stream(self, package):
        stream = self.engine.synthesize_clause(ClauseRequest("你好。", package, "zh", {}, None,
                                                             int(time.time() * 1000) + 60000, {}, package=package))
        self.addCleanup(stream.close)
        return stream

    def speak(self, package="voiced", count=1):
        for _ in range(count):
            stream = self.stream(package)
            self.assertEqual(b"".join(chunk.pcm for chunk in stream), bytes(4800))
            stream.close()

    def switches(self):
        return [name for kind, name in self.server.events if kind == "switch"]

    def test_five_clauses_in_one_voice_switch_once_and_send_their_small_requests_on_one_connection(self):
        self.speak(count=5)
        self.assertEqual(self.switches(), [self.voice_name()])
        small = [request for request in self.server.requests if request != ("POST", "/tts")]
        self.assertEqual((len(small), self.server.connections), (7, 6),
                         "a switch, a /metrics before the first /tts and one after each, all on one connection")

    def test_a_new_voice_and_a_restarted_server_switch_again(self):
        self.speak(count=2)
        self.speak("another", 2)
        self.processes.pid = 3
        self.speak("another")
        self.assertEqual(self.switches(), [self.voice_name(), self.voice_name(cid="another"),
                                           self.voice_name(cid="another")])

    def test_a_server_that_never_saw_the_voice_is_switched_before_its_tts(self):
        self.speak()
        restarted = Server(self, wav_header() + bytes(4800))
        self.processes.url = restarted.url
        self.speak()
        name = self.voice_name()
        self.assertEqual(restarted.events, [("switch", name), ("tts", name), ("end", name)])

    def test_a_kept_connection_the_server_closed_is_reconnected_once(self):
        self.speak()
        for sock in self.server.sockets:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        self.speak()
        self.assertEqual(self.server.connections, 4, "the /tts and the kept connection again")

    def test_a_warm_up_and_a_clause_in_another_voice_do_not_cross_on_the_server(self):
        voiced, another = self.voice_name(), self.voice_name(cid="another")
        self.server.hold.set()
        warm = threading.Thread(target=self.engine.warm, args=("voiced", "zh", "voiced"), daemon=True)
        warm.start()
        support.until(self, lambda: ("tts", voiced) in self.server.events)
        line = threading.Thread(target=list, args=(self.stream("another"),), daemon=True)
        line.start()
        time.sleep(0.5)  # long enough for the clause's switch to reach the server if nothing holds it
        self.server.go.set()
        for thread in (warm, line):
            thread.join(10)
        self.assertEqual(self.server.events, [("switch", voiced), ("tts", voiced), ("end", voiced),
                                              ("switch", another), ("tts", another), ("end", another)])

    def test_a_switch_cut_before_its_answer_switches_again_for_the_previous_voice(self):
        self.speak()
        self.server.hold_switch.set()
        stream = self.stream("another")
        line = threading.Thread(target=list, args=(stream,), daemon=True)
        line.start()
        support.until(self, lambda: ("switch", self.voice_name(cid="another")) in self.server.events)
        stream.close()
        line.join(10)
        self.server.hold_switch.clear()
        self.server.go.set()
        self.speak()
        self.assertEqual(self.switches(), [self.voice_name(), self.voice_name(cid="another"), self.voice_name()])

    def test_a_refused_tts_logs_the_start_of_the_server_s_reason_on_one_line(self):
        self.server.refusal = (500, b'{"code": "engine", "message": "engine load failed\n' + b"x" * 300 + b'"}')
        with self.assertLogs("voice.providers.gsv_cpp", "WARNING") as logs:
            with self.assertRaises(EngineError) as caught:
                list(self.stream("voiced"))
        self.assertEqual(caught.exception.code, "http_500")
        [line] = logs.output
        body = " ".join(self.server.refusal[1].decode().split())
        self.assertTrue(line.endswith(f"http_500 {body[:200]}"), line)
        self.assertNotIn("\n", line)


class ImmediateChunkFlushTest(unittest.TestCase):
    """Non-socket unit tests verifying GSV flushes segment 0 as soon as any subsequent chunk byte arrives, while
    preserving last-segment tail trim when a stream has only one segment."""

    def _stream_over(self, reads):
        """Builds a gsv_cpp._Stream backed by a fake chunked response yielding (data, chunk_left) pairs."""
        class FakeResponse:
            def __init__(self):
                self._reads = list(reads)
                self.chunk_left = None
                self.index = 0

            def read1(self, n):
                if self.index >= len(self._reads):
                    self.chunk_left = 0
                    return b""
                data, left = self._reads[self.index]
                self.index += 1
                self.chunk_left = left
                return data

        engine = SimpleNamespace(_stream_exited=lambda: None)
        stream = gsv_cpp._Stream(engine, clause())
        stream._opened = True
        stream._response = FakeResponse()
        stream._url = "http://127.0.0.1:9"
        stream._token = None
        stream._errors = 0
        stream._server_errors = lambda server, token: 0
        return stream, stream._response

    def test_flushes_first_segment_on_first_byte_of_next_chunk_without_waiting_for_chunk_end(self):
        seg0 = fake_gsv_server.segment_pcm(0)
        seg1 = fake_gsv_server.segment_pcm(1)
        half = len(seg1) // 2
        stream, resp = self._stream_over([
            (seg0, 0),            # complete 0th segment
            (seg1[:half], half),  # first half of next chunk arrives (chunk_left > 0)
            (seg1[half:], 0),     # remainder of next chunk arrives later
        ])
        first = next(stream)
        self.assertEqual(resp.index, 2, "segment 0 flushed immediately upon the first read of chunk 1")
        self.assertEqual(first.pcm, postprocess.segment(np.frombuffer(seg0, "<i2"), 48000, False).tobytes()[:gsv_cpp.CHUNK])
        rest = b"".join(chunk.pcm for chunk in stream)
        self.assertEqual(first.pcm + rest, fixed([seg0, seg1]))

    def test_single_segment_stream_still_trims_tail_on_eof(self):
        seg0 = bytes(range(256)) * 20
        stream, _ = self._stream_over([(seg0, 0)])
        pcm = b"".join(chunk.pcm for chunk in stream)
        self.assertEqual(pcm, fixed([seg0]))


def without_model(cid):
    """install_copy's change for a package cid whose voice component carries no model."""
    def change(definition, copy):
        definition["id"] = definition["components"]["voice"]["character"] = cid
        definition["source_identity"]["character_id"] = cid
        del definition["components"]["voice"]["model"]
    return change


class ProviderTest(Case):
    def bindings(self, provider="gsv_cpp", repository=None):
        return Bindings(self.state_dir, repository or self.repository, lambda: "game", voice_provider=provider)

    def args(self, **changes):
        return Namespace(**{"character": "voiced", "tts_url": None, "tts_ensure_host": None, "tts_ensure_script": None,
                            "gsv_server": "/opt/gsv_server", "gsv_sidecar_python": "/opt/python3",
                            "gsv_sidecar_script": "/opt/text_sidecar.py", "state_dir": str(self.state_dir),
                            "gsv_variant": "v5turbo", **changes})

    def test_the_global_provider_speaks_for_every_character_whatever_her_package_carries(self):
        self.assertEqual(self.bindings("gsv_remote").effective("voiced")["voice"],
                         {"provider": "gsv_remote", "voice_id": "voiced", "language": "zh", "source": "package",
                          "package": "voiced"})
        self.assertEqual(self.bindings("gsv_cpp", Repository()).provider("aster"), "gsv_cpp", "a package without a model")
        bindings = self.bindings()
        bindings.set_voice("voiced", "uploaded", "zh")
        self.assertEqual(bindings.effective("voiced")["voice"],
                         {"provider": "gsv_cpp", "voice_id": "voiced", "language": "zh", "source": "package",
                          "package": "voiced"}, "a voice pack lives on the lip-sync service, not here")

    def test_gsv_cpp_is_text_only_with_a_reason_for_a_character_it_cannot_speak(self):
        self.install_copy(without_model("plain"))
        for bindings, cid, reason in ((self.bindings(), "plain", "unsupported:no_model"),
                                      (self.bindings("gsv_cpp", Repository()), "cedar", "unsupported:no_voice")):
            with self.subTest(cid=cid):
                voice = make_provider(self.args(), bindings, cid, 7, None)
                self.assertIsInstance(voice, NoVoice)
                self.assertEqual(voice.state().wire(0.0)["reason"], reason)
        remote = make_provider(self.args(tts_url="http://127.0.0.1:9"), self.bindings("gsv_remote"), "plain", 7, None)
        self.assertIsInstance(remote.relay().engine, GsvRemoteEngine, "the remote service needs no model")

    def test_a_model_of_an_unknown_variant_is_no_model_and_the_character_stays_available(self):
        def change(definition, copy):
            definition["id"] = definition["components"]["voice"]["character"] = "future"
            definition["source_identity"]["character_id"] = "future"
            definition["components"]["voice"]["model"]["variant"] = "v9"
        self.install_copy(change)
        self.assertEqual(self.repository.package("future").id, "future")
        self.assertIsNone(voice_model(self.repository, "future", "zh", "v5turbo"))
        voice = make_provider(self.args(), self.bindings(), "future", 7, None)
        self.assertIsInstance(voice, NoVoice)
        self.assertEqual(voice.state().wire(0.0)["reason"], "unsupported:no_model")

    def test_gsv_cpp_without_its_programs_is_text_only_with_a_reason(self):
        for missing in ("gsv_server", "gsv_sidecar_python", "gsv_sidecar_script"):
            for url in (None, "http://127.0.0.1:9888"):
                with self.subTest(missing=missing, url=url):
                    voice = make_provider(self.args(**{missing: None, "tts_url": url}), self.bindings(), "voiced", 7,
                                          None)
                    self.assertIsInstance(voice, NoVoice)
                    self.assertEqual(voice.state().wire(0.0)["reason"], "not_configured:gsv_cpp")

    def test_the_base_model_downloads_the_v5dev_files_only_under_v5dev(self):
        local = voice_provider.paths.local_support_dir
        voice_provider.paths.local_support_dir = lambda state_dir: self.dir / "support"
        self.addCleanup(setattr, voice_provider.paths, "local_support_dir", local)
        names, asked = {}, {}
        for variant in ("v5turbo", "v5dev"):
            voice = make_provider(self.args(gsv_variant=variant), self.bindings(), "voiced", 7, None)
            self.addCleanup(voice.close)
            names[variant] = {f.name for f in voice.base.manifest.files}
            asked[variant] = voice.state().wire(voice.clock())
            self.assertEqual(voice.relay().engine.variant, variant)
        dev = {"gsv-v5dev-cond-f16.gguf", "gsv-v5dev-dit-f16all.gguf", "gsv-v5dev-refcode.gguf"}
        self.assertEqual(names["v5dev"] - names["v5turbo"], dev)
        dev_bytes = sum(f.bytes for f in voice.base.manifest.files if f.name in dev)
        self.assertEqual(asked["v5dev"]["bytes_total"] - asked["v5turbo"]["bytes_total"], dev_bytes)
        self.assertEqual(round(asked["v5turbo"]["bytes_total"] / 1e9, 1), 2.6)
        self.assertFalse(names["v5turbo"] & dev)
        self.assertTrue(set(BASE_FILES.values()) <= names["v5dev"], "gsv_server loads its default voice from them")

    def test_gsv_cpp_runs_without_a_tts_url_from_the_base_model(self):
        local = voice_provider.paths.local_support_dir
        voice_provider.paths.local_support_dir = lambda state_dir: self.dir / "support"
        self.addCleanup(setattr, voice_provider.paths, "local_support_dir", local)
        voice = make_provider(self.args(), self.bindings(), "voiced", 7, None)
        self.assertIsInstance(voice, EngineVoice)
        self.assertIsInstance(voice.relay().engine, GsvCppEngine)
        self.assertEqual((voice.relay().character, voice.relay().language), ("voiced", "zh"))
        self.assertIsInstance(voice.base, BaseModel)
        self.assertEqual(voice.base.root, self.dir / "support" / "voice-base" / voice.base.manifest.version)
        procs = voice.processes
        self.assertIsInstance(procs, GsvCppProcesses)
        self.assertEqual((procs.server_bin, procs.sidecar_python, procs.sidecar_script),
                         (Path("/opt/gsv_server").absolute(), Path("/opt/python3").absolute(),
                          Path("/opt/text_sidecar.py").absolute()))
        self.assertEqual((procs.models_dir, procs.library_dir, procs.root),
                         (voice.base.root, self.repository.catalog.parent, self.state_dir / "gsv_cpp"))
        self.assertEqual(procs.status().state, STOPPED, "started by the first voiced line, not here")
        self.assertIsNone(voice.ensurer)
        wire = voice.state().wire(voice.clock())
        self.assertEqual((wire["state"], wire["reason"], wire["sources"]),
                         ("cold", "base_absent", ["github.com", "huggingface.co"]))
        self.assertEqual(wire["bytes_total"], sum(f.bytes for f in voice.base.manifest.files))
        self.assertFalse(voice.voiced())
        self.assertEqual(voice.base.state().name, "absent", "a held line does not start the download")
        self.assertFalse((self.dir / "support" / "voice-base").exists())


class PackageRoutesTest(Case):
    """The voice tab under gsv_cpp reads the profile and the reference clips from her package and previews through
    the running engine."""

    def request(self, method, path, body=None):
        raw = b"" if body is None else json.dumps(body).encode()
        head = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\nAuthorization: Bearer {support.UI}"
                f"\r\nContent-Type: application/json\r\nContent-Length: {len(raw)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def setUp(self):
        super().setUp()
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), helpers.HOOK, support.UI, repository=self.repository,
                                       character="voiced")
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.bindings = ProviderTest.bindings(self)
        self.server.voice_tuning = VoiceTuning(self.state_dir)
        self.engine = SpokenEngine()
        self.server.speech = SpeechRelay(None, epoch=1, character="voiced", language="zh",
                                         engine=lambda relay: self.engine)

    def test_the_profile_is_her_package_s_model(self):
        package, entry = self.model_entry()
        self.assertEqual(self.request("GET", "/characters/voiced/voice")[1]["service"], {"reason": None, "profiles": [
            {"id": "", "variant": "v5turbo", "postprocess": None, "version": "1.0.0",
             "defaults": {"temperature": 1.0, "top_k": 15, "sample_steps": None, "cfg_rate": None},
             "default_reference_id": "reference-1",
             "references": [{"id": "reference-1", "duration_s": 0.01, "text": entry["references"][0]["text"]},
                            {"id": "reference-2", "duration_s": 0.02, "text": "这是第二段参考文本。"}]}]})
        self.server.gsv_variant = "v5dev"
        [profile] = self.request("GET", "/characters/voiced/voice")[1]["service"]["profiles"]
        self.assertEqual((profile["variant"], profile["defaults"]),
                         ("v5dev", {"temperature": 1.0, "top_k": 15, "sample_steps": None, "cfg_rate": None}))

    def test_the_reference_is_her_package_s_clip_of_that_id(self):
        package, entry = self.model_entry()
        for n, ref in enumerate(entry["references"], 1):
            with wave.open(str(package.unpacked_path(ref))) as clip:
                pcm = clip.readframes(clip.getnframes())
            self.assertEqual(self.request("GET", f"/voice/reference?character=voiced&id=reference-{n}"),
                             (200, {"sample_rate": 16000, "pcm_base64": base64.b64encode(pcm).decode()}))
        self.assertEqual(self.request("GET", "/voice/reference?character=voiced&id=zh"),
                         (404, {"error": "no_reference"}))

    def test_a_library_kept_without_unpacked_entries_has_no_reference_and_no_profile(self):
        self.library.keep_unpacked(False)
        self.assertEqual(self.request("GET", "/voice/reference?character=voiced&id=reference-1"),
                         (404, {"error": "no_reference"}))
        self.assertEqual(self.request("GET", "/characters/voiced/voice")[1]["service"], {"reason": None, "profiles": []})

    def test_preview_speaks_through_the_running_engine_under_the_tuning(self):
        tuning = {**EMPTY, "temperature": 0.7, "sample_steps": 8}
        status, reply = self.request("POST", "/voice/preview", {"character": "voiced", "text": "早上好。", "tuning": tuning})
        self.assertEqual((status, reply["ok"], reply["sample_rate"]), (200, True, 48000), reply)
        [request] = self.engine.requests
        self.assertEqual((request.text, request.voice, request.language, request.tuning, request.character),
                         ("早上好。", "voiced", "zh", request_fields(tuning), "voiced"))
        self.assertEqual(self.server.speech.lines.since(0), [], "a preview never reaches the renderer")

    def test_preview_without_the_base_model_starts_nothing_and_says_so(self):
        self.engine.health = lambda: (False, "base_not_ready")
        status, reply = self.request("POST", "/voice/preview", {"character": "voiced", "text": "早上好。", "tuning": EMPTY})
        self.assertEqual((status, reply["ok"], reply["reason"]), (200, False, "base_not_ready"))
        self.assertEqual(self.engine.requests, [], "gsv_server is not started without its base model")


class Credential:
    """A TtsCredential double that counts its reads."""

    def __init__(self):
        self.reads = 0

    def get(self):
        self.reads += 1
        return "tts-secret"


class SwitchTest(Case):
    """main's voice wiring and the character switch under gsv_cpp: "voiced" and "another" carry their own voice
    models, "plain" none."""

    def setUp(self):
        super().setUp()

        def another(definition, copy):
            definition["id"] = definition["components"]["voice"]["character"] = "another"
            definition["source_identity"]["character_id"] = "another"
        self.install_copy(another)
        self.install_copy(without_model("plain"))
        local = voice_provider.paths.local_support_dir
        voice_provider.paths.local_support_dir = lambda state_dir: self.dir / "support"
        self.addCleanup(setattr, voice_provider.paths, "local_support_dir", local)
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), helpers.HOOK, support.UI, repository=self.repository,
                                       character="voiced")
        self.addCleanup(self.server.server_close)
        self.server.bindings = ProviderTest.bindings(self)
        self.server.tts_credentials = {service: Credential() for service in ("tts", "tts_api", "tts_openai")}
        self.errors = []
        self.server.errors = ErrorLog(self.errors.append)
        self.probed = []
        patcher = mock.patch.object(EngineVoice, "probe", lambda voice: self.probed.append(voice))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.args = ProviderTest.args(self, tts_url="http://127.0.0.1:9")

    def start(self, cid):
        """main's startup on cid, with the rebuild a switch calls."""
        self.server.character = cid
        daemon_main.use_voice(self.server, self.args, cid)
        self.server.rebuild_voice = lambda to: daemon_main.use_voice(self.server, self.args, to)
        return self.server.voice

    def reads(self):
        return {service: credential.reads for service, credential in self.server.tts_credentials.items()}

    def assert_voice(self, local, character):
        voice = self.server.voice
        self.assertIsInstance(voice, EngineVoice)
        self.assertEqual(voice.processes is not None, local)
        self.assertIsInstance(voice.relay().engine, GsvCppEngine if local else GsvRemoteEngine)
        self.assertIs(self.server.speech, voice.relay())
        self.assertIs(self.server.tts_ensurer, voice.ensurer)
        self.assertEqual((self.server.speech.character, self.server.speech.language), character)
        self.assertIs(self.probed[-1], voice)

    def test_a_gsv_cpp_character_starts_without_reading_the_tts_credential(self):
        self.start("voiced")
        self.assert_voice(True, ("voiced", "zh"))
        self.assertEqual(self.reads(), {"tts": 0, "tts_api": 0, "tts_openai": 0})
        self.assertEqual([json.loads(line)["code"] for line in self.errors], [])

    def test_the_relay_writes_in_the_language_she_replies_in_now(self):
        self.start("voiced")
        settings = {"reply_language": "en"}
        self.server.character_agent = SimpleNamespace(settings=SimpleNamespace(snapshot=lambda: dict(settings)),
                                                      reply_language=ReplyLanguage())
        self.addCleanup(setattr, self.server, "character_agent", None)
        self.assertEqual(self.server.speech.text_language(), "en")
        settings["reply_language"] = "zh-Hans"
        self.assertEqual(self.server.speech.text_language(), "zh")
        settings["reply_language"] = "harness"
        self.assertIsNone(self.server.speech.text_language(), "the voice's own language")

    def test_the_remote_provider_starts_with_the_tts_credential(self):
        self.server.bindings = ProviderTest.bindings(self, "gsv_remote")
        self.start("voiced")
        self.assert_voice(False, ("voiced", "zh"))
        self.assertEqual((self.reads(), self.server.speech.token), ({"tts": 1, "tts_api": 0, "tts_openai": 0}, "tts-secret"))

    def test_a_switch_to_a_character_without_a_model_leaves_her_text_only_and_says_why(self):
        old = self.start("voiced")
        with mock.patch.object(old, "close", wraps=old.close) as close:
            self.assertTrue(self.server.set_character("plain"))
        close.assert_called_once_with()
        self.assertIsInstance(self.server.voice, NoVoice)
        self.assertIsNone(self.server.speech)
        self.assertEqual(self.server.voice.state().wire(0.0), {"provider": "none", "state": "off",
                                                               "reason": "unsupported:no_model", "retry_after_s": None})

    def test_a_switch_back_to_a_character_with_a_model_rebuilds_her_voice(self):
        old = self.start("plain")
        self.assertEqual(old.state().reason, "unsupported:no_model")
        switch_id = self.server.prepare_switch("voiced")[1]["switch_id"]
        self.assertEqual(self.server.commit_switch(switch_id)[0], 200)
        self.assert_voice(True, ("voiced", "zh"))
        self.assertEqual(self.reads(), {"tts": 0, "tts_api": 0, "tts_openai": 0})

    def test_a_switch_between_gsv_cpp_characters_loads_the_new_packages_voice_model(self):
        self.start("voiced")
        self.assertTrue(self.server.set_character("another"))
        relay = self.server.speech
        server = Server(self, wav_header() + bytes(4800))
        request = ClauseRequest("你好。", relay.character, relay.language, {}, None, int(time.time() * 1000) + 60000, {},
                                package=relay.package)
        stream = gsv_cpp._Stream(relay.engine, request, Ready(server.url).status())
        self.addCleanup(stream.close)
        next(stream)
        package = self.repository.package("another")
        manifest = json.loads((self.server.voice.base.root / "voices" / f"another-zh-{self.ar_key('another')}"
                               / "manifest.json").read_bytes())
        self.assertEqual(manifest["ar"], plain_path(package.unpacked_path(package.components["voice"]["model"]["languages"]
                                                                    ["zh"]["ar"])))
        self.assertNotEqual(manifest["ar"], plain_path(self.model_entry()[0].unpacked_path(self.model_entry()[1]["ar"])))
        self.assertIn(("GET", f"/set_gpt_weights?weights_path={self.voice_name(cid='another')}"), server.requests)

    def install_voice(self, cid, voice):
        """Installs a copy of the fixture as package cid whose voice is named voice."""
        def change(definition, copy):
            definition["id"] = definition["source_identity"]["character_id"] = cid
            definition["components"]["voice"]["character"] = voice
        self.install_copy(change)

    def loaded(self):
        """The voices gsv_server is asked to load for one line of the on-screen character's; [] when none."""
        server = Server(self, wav_header() + bytes(4800))
        self.server.voice_tuning = VoiceTuning(self.state_dir)
        self.server.speech.engine.processes = Ready(server.url)
        self.server.speech.speak("line-1", "你好。")
        support.until(self, lambda: ("POST", "/tts") in server.requests
                      or self.server.voice.state().reason == "no_voice_model")
        return [path.split("=", 1)[1] for method, path in server.requests if path.startswith("/set_gpt_weights")]

    def test_a_package_whose_voice_names_no_package_speaks_its_own_model(self):
        self.install_voice("pelica", "perlica")
        self.start("pelica")
        self.assertEqual(self.server.bindings.voice("pelica"), ("perlica", "zh"), "the voice keeps its name")
        self.assertEqual(self.loaded(), [self.voice_name(cid="pelica")])

    def test_two_packages_naming_one_voice_each_speak_their_own_model(self):
        self.install_voice("pelica", "perlica")
        self.install_voice("pelica_b", "perlica")
        self.start("pelica")
        self.assertEqual(self.loaded(), [self.voice_name(cid="pelica")])
        self.assertTrue(self.server.set_character("pelica_b"))
        self.assertEqual(self.loaded(), [self.voice_name(cid="pelica_b")])

    def test_a_package_whose_id_is_another_s_voice_name_does_not_take_its_voice(self):
        self.install_voice("pelica", "perlica")
        self.install_voice("perlica", "perlica")
        self.start("pelica")
        self.assertEqual(self.loaded(), [self.voice_name(cid="pelica")])

    def test_a_switch_between_gsv_cpp_characters_keeps_the_voice(self):
        old = self.start("voiced")
        relay = self.server.speech
        with mock.patch.object(old, "close") as close:
            self.assertTrue(self.server.set_character("another"))
        close.assert_not_called()
        self.assertIs(self.server.voice, old)
        self.assertIs(self.server.speech, relay)
        self.assertEqual(self.probed, [old], "probed once, at startup")

    def kept_voice(self, processes):
        """Her voice once the base model is ready and its engine runs on processes."""
        voice = self.server.voice
        voice.base = voice.speech.engine.base = self.base
        voice.processes = voice.speech.engine.processes = processes
        return voice

    def warmed(self):
        """Waits until no warm-up thread runs."""
        support.until(self, lambda: not any(t.name == "gsv-cpp-warm" for t in threading.enumerate()))

    def test_a_switch_between_gsv_cpp_characters_warms_the_new_voice_once(self):
        self.start("voiced")
        server = Server(self, wav_header() + bytes(4800))
        self.kept_voice(Ready(server.url))
        self.assertTrue(self.server.set_character("another"))
        self.warmed()
        self.assertEqual(server.requests.count(("POST", "/tts")), 1)
        self.assertEqual([path for method, path in server.requests if path.startswith("/set_gpt_weights")],
                         [f"/set_gpt_weights?weights_path={self.voice_name(cid='another')}"])

    def test_a_switch_warms_nothing_when_her_first_clause_already_waits_for_the_engine(self):
        self.start("voiced")
        server = Server(self, wav_header() + bytes(4800))
        processes = Starting(server.url)
        relay = self.kept_voice(processes).speech
        switch_id = self.server.prepare_switch("another")[1]["switch_id"]
        self.assertEqual(self.server.commit_switch(switch_id)[0], 200)
        request = ClauseRequest("你好。", relay.character, relay.language, {}, None, int(time.time() * 1000) + 60000, {},
                                package=relay.package)
        stream = relay.engine.synthesize_clause(request)
        self.addCleanup(stream.close)
        line = threading.Thread(target=list, args=(stream,), daemon=True)
        line.start()
        support.until(self, lambda: len(processes.waiting) == 2, message="the warm-up and the clause wait for the engine")
        processes.ready()
        line.join(10)
        self.warmed()
        self.assertEqual(server.requests.count(("POST", "/tts")), 1, "only the clause's")

    def test_under_gsv_api_a_switch_follows_whether_she_has_her_interface_voice(self):
        self.server.bindings = ProviderTest.bindings(self, "gsv_api")
        self.args = ProviderTest.args(self, tts_api_url="http://127.0.0.1:9880", tts_api_ensure_host=None,
                                      tts_api_ensure_script=None)
        api = {"gpt_weights": "a.ckpt", "sovits_weights": "b.pth", "ref_audio_path": "/r.wav", "prompt_text": "你好",
               "prompt_lang": "zh"}
        self.server.bindings.set_interface_voice("voiced", gsv_api=api)
        old = self.start("voiced")
        self.assertIsInstance(old.relay().engine, GsvApiEngine)
        self.assertEqual((self.reads()["tts_api"], self.server.speech.token, old.state().provider),
                         (1, "tts-secret", "gsv-api"))
        self.assertEqual(self.server.speech.on_screen(), "voiced")
        self.assertTrue(self.server.set_character("another"))
        self.assertIsInstance(self.server.voice, NoVoice)
        self.assertIsNone(self.server.speech)
        self.assertEqual(self.server.voice.state().reason, "unsupported:no_api_voice")
        self.server.bindings.set_interface_voice("another", gsv_api=api)
        self.server._follow_voice()
        self.assertIsInstance(self.server.voice.relay().engine, GsvApiEngine)
        self.assertEqual(self.server.speech.on_screen(), "another")


if __name__ == "__main__":
    unittest.main()
