"""The local gsv.cpp engine against fake gsv_server and text sidecar processes: a package voice with a model is
registered under the base model's voices/, the first voiced line starts both processes, /tts streams into valid C2,
a cut disconnects, and server errors leave the line text only with their reason."""
from argparse import Namespace
import base64
import hashlib
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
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

import numpy as np

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parents[2]
sys.path.insert(0, str(TESTS.parent))
sys.path.insert(0, str(TESTS / "fixtures"))

import support  # noqa: E402
from brain.characters import Repository  # noqa: E402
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
from voice.base_model import State  # noqa: E402
from voice.providers import gsv_cpp  # noqa: E402
from voice.providers.base import ClauseRequest, EngineError  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine, register, voice_model  # noqa: E402
from voice.providers.gsv_cpp_proc import READY, STOPPED, GsvCppStatus  # noqa: E402
from voice.providers.gsv_remote import GsvRemoteEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import EMPTY, VoiceTuning, request_fields  # noqa: E402
from test_voice_diag import SpokenEngine  # noqa: E402
from api.handler import Handler  # noqa: E402
from voice.voice_provider import EngineVoice, NoVoice, make_provider  # noqa: E402

FIXTURE = ROOT / "protocol" / "character-library" / "fixtures" / "voice-model-package"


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

    def test_close_ends_a_warm_under_way_and_its_processes(self):
        procs, relay, voice = self.make()
        procs.start()
        warm = threading.Thread(target=relay.engine.warm, args=("voiced", "zh", "voiced"), daemon=True)
        warm.start()
        voice.close()
        warm.join(10)
        self.assertFalse(warm.is_alive())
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

    def test_a_stream_whose_synthesis_fails_after_its_first_segment_is_not_complete(self):
        procs, relay, voice = self.make(FAKE_GSV_TTS_FAIL="1")
        relay.speak("line-1", "你好。")
        lines = collect(relay, 60)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertIn("audio", [line["event"] for line in lines])
        self.assertEqual((lines[-1]["event"], lines[-1].get("reason")), ("cancelled", "error"),
                         "the first segment's audio is not the whole clause")


class RegistrationTest(Case):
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

    def stream(self, engine):
        stream = engine.synthesize_clause(clause())
        self.addCleanup(stream.close)
        return stream

    def failure(self, engine):
        """The EngineError code engine's stream for one clause ends with."""
        with self.assertRaises(EngineError) as caught:
            list(self.stream(engine))
        return caught.exception.code

    def test_a_header_other_than_48_khz_mono_s16_pcm_with_its_data_chunk_is_a_bad_stream(self):
        bodies = {"json error": json.dumps({"message": "text sidecar unreachable, " * 3, "code": "sidecar"}).encode(),
                  "24 kHz": wav_header(rate=24000), "stereo": wav_header(channels=2), "float": wav_header(fmt=3),
                  "extended fmt": wav_header(fmt_size=18), "no data chunk": wav_header(chunk=b"LIST")}
        for name, body in bodies.items():
            with self.subTest(name):
                server, processes, engine = self.engine(body + bytes(4800))
                self.assertEqual(self.failure(engine), "bad_stream")

    def test_http_chunks_of_odd_length_pass_every_sample(self):
        server, processes, engine = self.engine(wav_header() + bytes(4800))
        server.cuts = (47,)
        self.assertEqual(b"".join(chunk.pcm for chunk in self.stream(engine)), bytes(4800))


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

    def test_preview_speaks_through_the_running_engine_under_the_tuning(self):
        tuning = {**EMPTY, "temperature": 0.7, "sample_steps": 8}
        status, reply = self.request("POST", "/voice/preview", {"character": "voiced", "text": "早上好。", "tuning": tuning})
        self.assertEqual((status, reply["ok"], reply["sample_rate"]), (200, True, 48000), reply)
        [request] = self.engine.requests
        self.assertEqual((request.text, request.voice, request.language, request.tuning, request.character),
                         ("早上好。", "voiced", "zh", request_fields(tuning), "voiced"))
        self.assertEqual(self.server.speech.lines.since(0), [], "a preview never reaches the renderer")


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
        self.server.breeze_models = self.server.voice_tuning = self.server.vram_handoff = None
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

    def test_a_switch_to_a_character_without_a_model_leaves_her_text_only_and_says_why(self):
        old = self.start("voiced")
        with mock.patch.object(old, "close", wraps=old.close) as close:
            self.assertTrue(self.server.set_character("plain"))
        close.assert_called_once_with()
        self.assertIsInstance(self.server.voice, NoVoice)
        self.assertIsNone(self.server.speech)
        self.assertEqual(self.server.voice.state().wire(0.0), {"provider": "none", "state": "off",
                                                               "reason": "unsupported:no_model", "retry_after_s": None})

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

    def test_two_packages_naming_one_voice_each_speak_their_own_model(self):
        self.install_voice("pelica", "perlica")
        self.install_voice("pelica_b", "perlica")
        self.start("pelica")
        self.assertEqual(self.loaded(), [self.voice_name(cid="pelica")])
        self.assertTrue(self.server.set_character("pelica_b"))
        self.assertEqual(self.loaded(), [self.voice_name(cid="pelica_b")])


if __name__ == "__main__":
    unittest.main()
