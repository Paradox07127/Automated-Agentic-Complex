"""The local Breeze engine: against a breeze-server double, each clause is one multipart POST /v1/audio/speech with the
run's token, in the voice of a reference registered once per server run, with the emotion's instruction and strength;
a stream cut short fails, and close() ends a blocked read. Against the real breeze-server (macOS, when it is built and
the model and reference clip are here): it starts, speaks, restarts after a crash and leaves no process after stop()."""
from argparse import Namespace
import email
import email.policy
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import shutil
import signal
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import wave

TESTS = Path(__file__).resolve().parent
REPO = TESTS.parents[2]
sys.path.insert(0, str(TESTS.parent))
sys.path.insert(0, str(TESTS / "fixtures"))

import support  # noqa: E402
from brain.characters import Repository  # noqa: E402
from character.binding import Bindings  # noqa: E402
from character_library import Library  # noqa: E402
from daemon import main as daemon_main  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice import voice_provider  # noqa: E402
from voice.references import References  # noqa: E402
from voice.voice_provider import EngineVoice, NoVoice  # noqa: E402
from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from voice.providers.breeze_cpp import BreezeCppEngine  # noqa: E402
from voice.providers.breeze_cpp_proc import (FAILED, READY, STOPPED, BreezeCppProcesses, BreezeCppStatus,  # noqa: E402
                                             list_devices)
from voice.reasons_generated import BAD_STREAM, UNSUPPORTED_NO_REFERENCE  # noqa: E402
from voice.tuning import BREEZE_INSTRUCTIONS, EMOTION_STRENGTH, EMPTY_BREEZE, VoiceTuning  # noqa: E402

FIXTURE = REPO / "protocol" / "character-library" / "fixtures" / "voice-model-package"
TOKEN = "fake-token"


class FakeBreeze:
    """A breeze-server double on a loopback port. Every route answers 401 without the token; /health says loaded;
    POST /v1/voices registers its clip as voice v<n>; POST /v1/audio/speech streams pcm in HTTP chunks of the sizes in
    splits, then its last chunk unless drop is set. While hold is set the stream waits after its first chunk until go.
    requests lists each (method, path, Authorization header); voices each registration's (ref_text, clip bytes);
    speeches each speech request's fields."""

    def __init__(self, test, pcm=b"\x01\x02" * 64, splits=None):
        self.pcm, self.splits, self.drop = pcm, splits or [len(pcm)], False
        self.conflicts = self.refused = 0  # the next speech requests answered 409, as while a cut one still runs
        self.requests, self.voices, self.speeches = [], [], []
        self.hold, self.go = threading.Event(), threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def answer(self, status, body):
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def authorized(self, method):
                header = self.headers.get("Authorization")
                owner.requests.append((method, self.path, header))
                if header != f"Bearer {TOKEN}":
                    self.answer(401, b'{"error":"missing or invalid token"}')
                    return False
                return True

            def form(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                message = email.message_from_bytes(f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode() + body,
                                                   policy=email.policy.HTTP)
                fields, files = {}, {}
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if part.get_filename() is not None:
                        files[name] = part.get_payload(decode=True)
                    else:
                        fields[name] = part.get_payload(decode=True).decode("utf-8")
                return fields, files

            def do_GET(self):
                if self.authorized("GET") and self.path == "/health":
                    self.answer(200, b'{"status":"ok","sample_rate":24000,"loaded":true}')

            def do_POST(self):
                if not self.authorized("POST"):
                    self.rfile.read(int(self.headers["Content-Length"]))
                    return
                fields, files = self.form()
                if self.path == "/v1/voices":
                    owner.voices.append((fields["ref_text"], files["ref_audio"]))
                    self.answer(200, json.dumps({"id": f"v{len(owner.voices)}"}).encode())
                    return
                if owner.conflicts:
                    owner.conflicts -= 1
                    owner.refused += 1
                    self.answer(409, b'{"error":"busy"}')
                    return
                owner.speeches.append(fields)
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("X-Sample-Rate", "24000")
                self.send_header("X-Sample-Format", "s16le")
                self.end_headers()
                try:
                    at = 0
                    for size in owner.splits:
                        part = owner.pcm[at:at + size]
                        at += size
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                        self.wfile.flush()
                        if owner.hold.is_set():
                            owner.go.wait(10)
                    if owner.drop:
                        self.close_connection = True
                        return
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.handle_error = lambda request, address: None  # a client that leaves mid-stream
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)
        test.addCleanup(self.go.set)


class Ready:
    """A BreezeCppProcesses double, ready at url with the token and server pid; starts counts start()."""

    def __init__(self, url, token=TOKEN):
        self.url, self.token, self.pid, self.starts = url, token, 1, 0

    def start(self):
        self.starts += 1

    def status(self):
        return BreezeCppStatus(READY, None, self.url, self.token, None, self.pid, None)

    def wait_for(self, predicate, timeout):
        return self.status() if predicate(self.status()) else None


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.clip = self.dir / "reference.wav"
        self.clip.write_bytes(b"RIFF-clip")
        self.tuning = VoiceTuning(self.dir)
        self.resolved = []  # each (character, package, language) the resolver was asked

    def resolver(self, character, package, language):
        self.resolved.append((character, package, language))
        return self.clip, "参考文本。"

    def engine(self, server, reference=None):
        engine = BreezeCppEngine(Ready(server.url), self.tuning, reference or self.resolver)
        self.addCleanup(engine.close)
        return engine

    def request(self, text="你好。", emotion=None, text_language=None, character="c"):
        return ClauseRequest(text, "voice", "zh", {}, None, int(time.time() * 1000) + 30_000, {},
                             text_language=text_language, character=character, package="c", emotion=emotion)

    def speak(self, engine, request=None):
        """The PCM of one clause and the chunks it came in."""
        stream = engine.synthesize_clause(request or self.request())
        try:
            chunks = list(stream)
        finally:
            stream.close()
        self.assertTrue(all(isinstance(chunk, AudioChunk) and chunk.sample_rate == 24000 for chunk in chunks))
        return b"".join(chunk.pcm for chunk in chunks), chunks

    def put(self, cid, **values):
        self.tuning.put_breeze(cid, {**EMPTY_BREEZE, **values})


class StreamTest(Case):
    def test_every_request_carries_the_token(self):
        server = FakeBreeze(self)
        engine = self.engine(server)
        self.assertEqual(self.speak(engine)[0], server.pcm)
        engine._timed_out(server.url)  # health() then asks /health
        self.assertEqual(engine.health(), (True, None))
        self.assertEqual({(method, path) for method, path, _ in server.requests},
                         {("POST", "/v1/voices"), ("POST", "/v1/audio/speech"), ("GET", "/health")})
        self.assertEqual({header for _, _, header in server.requests}, {f"Bearer {TOKEN}"})

    def test_an_odd_byte_waits_for_the_next_read(self):
        server = FakeBreeze(self, pcm=bytes(range(40)), splits=[3, 5, 1, 7, 24])
        pcm, chunks = self.speak(self.engine(server))
        self.assertEqual(pcm, server.pcm)
        self.assertTrue(all(len(chunk.pcm) % 2 == 0 for chunk in chunks))

    def test_a_stream_without_its_last_chunk_is_a_bad_stream(self):
        server = FakeBreeze(self)
        server.drop = True
        with self.assertRaises(EngineError) as caught:
            self.speak(self.engine(server))
        self.assertEqual(caught.exception.code, BAD_STREAM)

    def test_close_ends_a_blocked_read(self):
        server = FakeBreeze(self, splits=[64, 64])
        server.hold.set()
        stream = self.engine(server).synthesize_clause(self.request())
        self.assertIsInstance(next(stream), AudioChunk)
        ended = []

        def read():
            try:
                ended.append(next(stream, "end"))
            except EngineError as error:
                ended.append(error)
        reader = threading.Thread(target=read)
        reader.start()
        time.sleep(0.2)  # the reader is blocked on the held stream
        self.assertTrue(stream.close())
        reader.join(2)
        self.assertFalse(reader.is_alive(), "close() did not end the read")
        self.assertEqual(ended, ["end"])

    def test_no_reference_fails_without_asking_the_server(self):
        server = FakeBreeze(self)
        engine = self.engine(server, reference=lambda character, package, language: None)
        with self.assertRaises(EngineError) as caught:
            self.speak(engine)
        self.assertEqual(caught.exception.code, UNSUPPORTED_NO_REFERENCE)
        self.assertEqual((server.requests, engine.processes.starts), ([], 0))


class ReferenceTest(Case):
    def test_a_reference_is_registered_once_per_clip_and_server(self):
        server = FakeBreeze(self)
        engine = self.engine(server)
        self.speak(engine)
        self.speak(engine)
        self.assertEqual(server.voices, [("参考文本。", b"RIFF-clip")])
        self.assertEqual([fields["voice_id"] for fields in server.speeches], ["v1", "v1"])
        self.assertEqual(self.resolved, [("c", "c", "zh")] * 2)

        stamp = self.clip.stat().st_mtime_ns + 1_000_000_000
        os.utime(self.clip, ns=(stamp, stamp))  # the clip changed
        self.speak(engine)
        engine.processes.pid = 2  # a restarted server knows no voice
        self.speak(engine)
        self.assertEqual(len(server.voices), 3)
        self.assertEqual([fields["voice_id"] for fields in server.speeches], ["v1", "v1", "v2", "v3"])

    def test_warm_registers_the_reference_and_speaks_nothing(self):
        server = FakeBreeze(self)
        engine = self.engine(server)
        engine.warm("voice", "zh", "c")
        self.assertEqual((len(server.voices), server.speeches), (1, []))
        self.speak(engine)
        self.assertEqual(len(server.voices), 1)


class KeepAliveUnitTest(Case):
    """Non-socket unit tests for Breeze persistent HTTP connection reuse, reconnect on drop, and custom-ref warm."""

    def _fake_pool(self, responses_factory):
        """Returns (connect_fn, created_conns) mocking voice.providers.breeze_cpp.connect without real sockets."""
        created = []

        class FakeSock:
            def __init__(self):
                self.timeout = None

            def settimeout(self, value):
                self.timeout = value

        class FakeConn:
            def __init__(self, idx):
                self.idx = idx
                self.sock = None
                self.closed = 0
                self.requests = []

            def connect(self):
                self.sock = FakeSock()

            def request(self, method, path, body, headers):
                self.requests.append((method, path))
                outcome = responses_factory(self, method, path)
                if isinstance(outcome, BaseException):
                    raise outcome
                self._next_response = outcome

            def getresponse(self):
                outcome = self._next_response
                if isinstance(outcome, BaseException):
                    raise outcome
                return outcome

            def close(self):
                self.closed += 1
                self.sock = None

        def fake_connect(scheme, host, port, timeout):
            conn = FakeConn(len(created))
            created.append(conn)
            return conn

        return fake_connect, created

    def _response(self, status=200, body=b"", chunks=None, will_close=False):
        class FakeResp:
            def __init__(self):
                self.status = status
                self.will_close = will_close
                self._chunks = list(chunks) if chunks is not None else [body]

            def read(self, n=None):
                return body if n is None else body[:n]

            def read1(self, n):
                return self._chunks.pop(0) if self._chunks else b""

        return FakeResp()

    def test_reuses_kept_connection_across_voice_registration_and_clauses_and_closes_cleanly(self):
        from voice.providers import breeze_cpp

        def responder(conn, method, path):
            if path == "/v1/voices":
                return self._response(200, b'{"id":"v1"}')
            return self._response(200, chunks=[b"\x01\x02\x03\x04", b""])

        fake_connect, conns = self._fake_pool(responder)
        engine = BreezeCppEngine(Ready("http://127.0.0.1:9"), self.tuning, self.resolver)
        with mock.patch.object(breeze_cpp, "connect", fake_connect):
            pcm1, _ = self.speak(engine)
            pcm2, _ = self.speak(engine)
        self.assertEqual((pcm1, pcm2), (b"\x01\x02\x03\x04", b"\x01\x02\x03\x04"))
        self.assertEqual(len(conns), 1, "one persistent HTTP/1.1 connection serves /v1/voices and both clauses")
        self.assertEqual(conns[0].requests, [("POST", "/v1/voices"), ("POST", "/v1/audio/speech"), ("POST", "/v1/audio/speech")])
        self.assertEqual(conns[0].closed, 0)
        engine.close()
        self.assertEqual(conns[0].closed, 1)
        self.assertIsNone(engine._kept)

    def test_reconnects_transparently_when_kept_connection_drops(self):
        import http.client
        from voice.providers import breeze_cpp

        calls = []

        def responder(conn, method, path):
            calls.append((conn.idx, path))
            if path == "/v1/voices":
                return self._response(200, b'{"id":"v1"}')
            if conn.idx == 0 and len(calls) == 3:
                return http.client.RemoteDisconnected("server closed idle socket")
            return self._response(200, chunks=[b"\x05\x06", b""])

        fake_connect, conns = self._fake_pool(responder)
        engine = BreezeCppEngine(Ready("http://127.0.0.1:9"), self.tuning, self.resolver)
        with mock.patch.object(breeze_cpp, "connect", fake_connect):
            self.assertEqual(self.speak(engine)[0], b"\x05\x06")
            self.assertEqual(self.speak(engine)[0], b"\x05\x06")
        self.assertEqual(len(conns), 2, "reconnected once after RemoteDisconnected")
        self.assertEqual(conns[0].closed, 1)
        engine.close()
        self.assertEqual(conns[1].closed, 1)

    def test_warm_registers_custom_reference_without_package_and_reuses_kept_connection(self):
        from voice.providers import breeze_cpp

        def responder(conn, method, path):
            if path == "/v1/voices":
                return self._response(200, b'{"id":"v-custom"}')
            return self._response(200, chunks=[b"\x09\x0a", b""])

        def custom_ref(character, package, language):
            self.resolved.append((character, package, language))
            return (self.clip, "自定义参考。") if character == "custom_char" else None

        fake_connect, conns = self._fake_pool(responder)
        engine = BreezeCppEngine(Ready("http://127.0.0.1:9"), self.tuning, custom_ref)
        with mock.patch.object(breeze_cpp, "connect", fake_connect):
            engine.warm("custom_char", "zh", None)
            self.assertEqual(self.resolved, [("custom_char", None, "zh")])
            req = ClauseRequest("你好。", "custom_char", "zh", {}, None, int(time.time() * 1000) + 30_000, {},
                                character="custom_char", package=None)
            self.assertEqual(self.speak(engine, req)[0], b"\x09\x0a")
        self.assertEqual(len(conns), 1, "first clause reuses warm()'s kept connection without re-registering voice")
        self.assertEqual(conns[0].requests, [("POST", "/v1/voices"), ("POST", "/v1/audio/speech")])
        engine.close()


class StyleTest(Case):
    def fields(self, **request):
        server = FakeBreeze(self)
        self.speak(self.engine(server), self.request(**request))
        [fields] = server.speeches
        return fields

    def test_emotion_picks_instruction_and_strength(self):
        self.put("c", emotion_strength=2.5, instructions={"zh": {"happy": "笑着说"}})
        cases = [
            ({}, "", 1),
            ({"emotion": "calm"}, "", 1),
            ({"emotion": "happy"}, "笑着说", 2.5),
            ({"emotion": "sad"}, BREEZE_INSTRUCTIONS["zh"]["sad"], 2.5),
            ({"emotion": "happy", "text": "Hello.", "text_language": "en"}, BREEZE_INSTRUCTIONS["en"]["happy"], 2.5),
            ({"emotion": "happy", "character": "other"}, BREEZE_INSTRUCTIONS["zh"]["happy"], EMOTION_STRENGTH),
            ({"emotion": "calm", "character": "other"}, "", 1),
        ]
        for request, instruction, cfg in cases:
            with self.subTest(**request):
                fields = self.fields(**request)
                self.assertEqual(fields["instruction"], instruction)
                self.assertEqual(float(fields["cfg_scale"]), cfg)

    def test_sound_tags_reach_the_server_as_written(self):
        self.assertEqual(self.fields(text="[笑] 好呀。")["text"], "[笑] 好呀。")

    def test_sampling_is_the_characters_else_the_models_with_a_new_seed_each_clause(self):
        first, second = self.fields(), self.fields()
        self.assertNotIn("temperature", first)
        self.assertNotIn("top_k", first)
        self.assertNotEqual(first["seed"], second["seed"])
        self.assertTrue(0 <= int(first["seed"]) < 2**31)
        self.put("c", temperature=0.7, top_k=20, seed=7)
        fields = self.fields()
        self.assertEqual((float(fields["temperature"]), fields["top_k"], fields["seed"]), (0.7, "20", "7"))
        self.assertEqual(self.fields()["seed"], "7")


class ConflictTest(Case):
    def test_a_409_after_a_cut_is_asked_again(self):
        server = FakeBreeze(self)
        server.conflicts = 2
        self.assertEqual(self.speak(self.engine(server))[0], server.pcm)
        self.assertEqual((server.refused, len(server.speeches)), (2, 1))

    def test_a_server_still_busy_after_its_bound_fails_the_clause(self):
        server = FakeBreeze(self)
        server.conflicts = 1000
        began = time.monotonic()
        with self.assertRaises(EngineError) as caught:
            self.speak(self.engine(server))
        self.assertEqual(caught.exception.code, "http_409")
        self.assertLess(time.monotonic() - began, 2.0)
        self.assertGreater(server.refused, 1)


class Unloaded(Ready):
    """A BreezeCppProcesses double stopped by unload(): start() does nothing until load() makes it ready."""

    def __init__(self, url):
        super().__init__(url)
        self.ready, self.cond = False, threading.Condition()

    def load(self):
        with self.cond:
            self.ready = True
            self.cond.notify_all()

    def status(self):
        if self.ready:
            return super().status()
        return BreezeCppStatus(STOPPED, "unloaded", None, None, None, None, None)

    def wait_for(self, predicate, timeout):
        with self.cond:
            return self.status() if self.cond.wait_for(lambda: predicate(self.status()), timeout) else None


class UnloadedTest(Case):
    def test_a_line_waits_for_the_model_to_load_again(self):
        server = FakeBreeze(self)
        processes = Unloaded(server.url)
        loading = threading.Timer(0.3, processes.load)
        loading.start()
        self.addCleanup(loading.cancel)
        pcm, _ = self.speak(BreezeCppEngine(processes, self.tuning, self.resolver))
        self.assertEqual(pcm, server.pcm)


class CloseTest(Case):
    def supervised(self, processes, url):
        """processes, whose supervisor runs no program: ready at url at once until it is stopped."""
        processes.spawned = 0

        def supervise(stop):
            processes.spawned += 1
            processes._set(state=READY, url=url, token=TOKEN, server_pid=1)
            stop.wait()
        processes._supervise = supervise
        return processes

    def test_a_closed_voice_never_starts_its_server_again_and_its_queued_clause_ends_quietly(self):
        from voice.providers.gsv_cpp_proc import GsvCppProcesses
        from voice.speech import SpeechRelay
        server = FakeBreeze(self, splits=[64, 64])
        server.hold.set()
        processes = self.supervised(BreezeCppProcesses("/opt/breeze-server", self.dir / "m.gguf", self.dir / "state"),
                                    server.url)
        relay = SpeechRelay(None, 1, "voice", "zh",
                            engine=lambda relay: BreezeCppEngine(processes, self.tuning, self.resolver))
        events = []
        relay.on_event = lambda kind, speech_id, attrs: events.append(kind)
        voice = EngineVoice(relay, processes=processes)
        utterance = relay.begin_utterance("t1")
        relay.add_clause(utterance, "你好。")
        relay.add_clause(utterance, "再见。")
        relay.end_utterance(utterance)
        support.until(self, lambda: server.speeches)  # the first clause streams

        voice.close()  # renew_voice
        server.go.set()

        self.assertTrue(relay._utterances[utterance].finished.wait(5))
        self.assertEqual((processes.spawned, processes.status().state), (1, STOPPED), "no server after close()")
        self.assertEqual([clause["state"] for clause in relay.utterance(utterance)][1], "cancelled")
        self.assertNotIn("speech.failed", events)
        processes.start()
        self.assertEqual((processes.spawned, processes.status().state), (1, STOPPED))
        gsv = self.supervised(GsvCppProcesses("/opt/gsv_server", "/opt/python3", "/opt/text_sidecar.py",
                                              models_dir=self.dir / "base", library_dir=self.dir,
                                              state_dir=self.dir / "state"), server.url)
        gsv.start()
        gsv.close()
        gsv.start()
        self.assertEqual((gsv.spawned, gsv.status().state), (1, STOPPED), "GPT-SoVITS alike")


def wav(path, seconds=3, rate=24000):
    with wave.open(str(path), "wb") as clip:
        clip.setnchannels(1)
        clip.setsampwidth(2)
        clip.setframerate(rate)
        clip.writeframes(bytes(2 * rate * seconds))
    return path


class ReferenceChoiceTest(Case):
    def test_a_new_choice_or_clip_is_spoken_from_the_next_clause_on(self):
        library = Library(self.dir / "library")
        library.install(support.pack(FIXTURE, self.dir / "voiced.acchar"))
        references = References(Repository(library.root / "current.json"), self.tuning)
        server = FakeBreeze(self)
        engine = self.engine(server, references.resolver())
        request = ClauseRequest("你好。", "voiced", "zh", {}, None, int(time.time() * 1000) + 30_000, {},
                                character="voiced", package="voiced")
        self.speak(engine, request)
        self.put("voiced", reference_id="reference-2")
        self.speak(engine, request)
        added = references.add("voiced", wav(self.dir / "mine.wav"), "我自己的参考。", "zh")
        self.put("voiced", reference_id=added["id"])
        self.speak(engine, request)
        references.remove("voiced", added["id"])
        self.speak(engine, request)
        self.assertEqual([text for text, _ in server.voices],
                         ["这是一段测试用的参考文本。", "这是第二段参考文本。", "我自己的参考。"])
        self.assertEqual([fields["voice_id"] for fields in server.speeches], ["v1", "v2", "v3", "v1"])


class WiringTest(Case):
    """main's voice wiring under breeze_cpp: "voiced" and "another" carry their own clips, "plain" none."""

    def setUp(self):
        super().setUp()
        self.library = Library(self.dir / "library")
        self.library.install(support.pack(FIXTURE, self.dir / "voiced.acchar"))
        for cid, clips in (("another", True), ("plain", False)):
            copy = self.dir / cid
            shutil.copytree(FIXTURE, copy)
            definition = json.loads((copy / "character.json").read_text(encoding="utf-8"))
            definition["id"] = definition["components"]["voice"]["character"] = cid
            definition["source_identity"]["character_id"] = cid
            if not clips:
                del definition["components"]["voice"]["model"]
            (copy / "character.json").write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")
            self.library.install(support.pack(copy))
        self.repository = Repository(self.library.root / "current.json")
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI, repository=self.repository,
                                       character="voiced")
        self.addCleanup(self.server.server_close)
        self.server.server_port = 9
        self.server.bindings = Bindings(self.dir / "state", self.repository, lambda: "game", voice_provider="breeze_cpp")
        self.server.voice_tuning = self.tuning
        self.current = "q8_0"
        self.server.breeze_models = SimpleNamespace(root=self.dir / "models", state=lambda: {"current": self.current})
        self.server.tts_credentials = {}
        self.probe = self.enterContext(mock.patch.object(EngineVoice, "probe"))
        self.warm = self.enterContext(mock.patch.object(BreezeCppEngine, "warm"))
        self.enterContext(mock.patch.object(voice_provider, "BreezeCppProcesses", Counted))
        self.args = Namespace(tts_url=None, tts_ensure_host=None, tts_ensure_script=None, breeze_server="/opt/breeze-server",
                              state_dir=str(self.dir / "state"), gsv_variant="v5turbo")

    def start(self, cid="voiced"):
        self.server.character = cid
        daemon_main.use_voice(self.server, self.args, cid)
        self.server.rebuild_voice = lambda to: daemon_main.use_voice(self.server, self.args, to)
        self.addCleanup(lambda: self.server.voice.close())
        return self.server.voice

    def test_a_switch_between_breeze_characters_keeps_the_one_server(self):
        voice = self.start()
        processes = voice.processes
        self.assertEqual(processes.starts, 1)
        self.assertTrue(self.server.set_character("another"))
        self.assertIs(self.server.voice, voice)
        self.assertIs(voice.processes, processes)
        self.assertEqual(processes.stops, 0, "breeze-server runs on")
        support.until(self, lambda: mock.call("another", "zh", "another") in self.warm.call_args_list)

    def test_a_switch_to_a_character_without_a_clip_leaves_her_text_only(self):
        voice = self.start()
        self.assertTrue(self.server.set_character("plain"))
        self.assertEqual(voice.processes.stops, 1)
        self.assertEqual(self.server.voice.state().reason, "unsupported:no_reference")

    def test_a_new_current_model_runs_on_the_running_server_and_none_leaves_her_text_only(self):
        voice = self.start()
        processes = voice.processes
        daemon_main.follow_breeze_model(self.server, self.dir / "models" / "f16" / "model.gguf")
        self.assertIs(self.server.voice, voice)
        self.assertEqual(processes.models, [self.dir / "models" / "f16" / "model.gguf"])
        self.current = None
        daemon_main.follow_breeze_model(self.server, None)
        self.assertEqual(processes.stops, 1, "stopped before its file goes")
        self.assertIsInstance(self.server.voice, NoVoice)
        self.assertEqual(self.server.voice.state().reason, "breeze_model_absent")
        self.assertIsNone(self.server.speech)
        self.current = "imported-1"
        daemon_main.follow_breeze_model(self.server, self.dir / "models" / "imported-1" / "model.gguf")
        self.assertIsInstance(self.server.voice, EngineVoice)
        self.assertEqual(self.server.voice.processes.model_path, self.dir / "models" / "imported-1" / "model.gguf")
        self.assertIs(self.server.speech, self.server.voice.relay())

    def test_a_new_current_model_probes_her_voice_again(self):
        voice = self.start()
        probes = self.probe.call_count
        daemon_main.follow_breeze_model(self.server, self.dir / "models" / "f16" / "model.gguf")
        self.assertIs(self.server.voice, voice)
        self.assertEqual(self.probe.call_count, probes + 1, "starting, then ready or failed on the new model")

    def test_a_new_current_model_waits_for_a_voice_rebuild_under_way(self):
        voice = self.start()
        path = self.dir / "models" / "f16" / "model.gguf"
        follow = threading.Thread(target=daemon_main.follow_breeze_model, args=(self.server, path), daemon=True)
        with self.server._voice_lock:
            follow.start()
            follow.join(0.3)
            self.assertTrue(follow.is_alive(), "it waits for the rebuild's lock")
            self.assertEqual(voice.processes.models, [])
        follow.join(10)
        self.assertEqual(voice.processes.models, [path])

    def test_her_first_clip_lets_her_speak_and_removing_her_last_leaves_her_text_only(self):
        self.start("plain")
        self.assertEqual(self.server.voice.state().reason, "unsupported:no_reference")
        body = json.dumps({"path": str(wav(self.dir / "mine.wav")), "text": "我自己的参考。", "language": "zh"}).encode()
        status, added = self.request("POST", "/characters/plain/voice/references", body)
        self.assertEqual(status, 201)
        self.assertIsInstance(self.server.voice, EngineVoice)
        self.assertEqual(self.server.voice.relay().engine.reference("plain", "plain", "zh")[1], "我自己的参考。")
        self.assertEqual(self.request("DELETE", f"/characters/plain/voice/references/{added['id']}")[0], 200)
        self.assertEqual(self.server.voice.state().reason, "unsupported:no_reference")

    def request(self, method, path, raw=b""):
        from api.handler import Handler
        head = (f"{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:9\r\nConnection: close\r\nAuthorization: Bearer {support.UI}"
                f"\r\nContent-Type: application/json\r\nContent-Length: {len(raw)}\r\n\r\n").encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(head + raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(response)

    def test_hiding_her_stops_the_server_and_a_voice_built_while_hidden_starts_none(self):
        voice = self.start()
        self.server.set_avatar(False, "user")
        support.until(self, lambda: voice.processes.stops == 1)
        self.assertTrue(self.server.set_character("plain"))
        self.assertTrue(self.server.set_character("voiced"))
        self.assertIsNot(self.server.voice, voice)
        self.assertEqual(self.server.voice.processes.starts, 0)


class SpeedTest(unittest.TestCase):
    def test_breeze_is_slow_without_a_fast_card_to_run_on_as_gsv_cpp_is(self):
        from voice.providers import breeze_cpp_proc
        from voice.providers.breeze_cpp_proc import Device
        state = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, state, True)
        args = Namespace(voice_provider="breeze_cpp", breeze_server="/opt/breeze-server", gsv_server=None)
        cpu = Device("CPU", "CPU", "AMD Ryzen 7", 10.0, 32.0)
        cases = [([cpu], True), ([], True), ([Device("iGPU", "Vulkan0", "Intel(R) UHD Graphics 770", 3.9, 3.9), cpu], True),
                 ([Device("GPU", "Vulkan0", "AMD Radeon RX 7900 XTX", 23.5, 24.0)], True),
                 ([Device("iGPU", "Vulkan1", "AMD Radeon(TM) Graphics", 7.6, 7.8),
                   Device("GPU", "Vulkan0", "NVIDIA GeForce RTX 3070", 7.2, 8.0), cpu], False),
                 ([Device("GPU", "MTL0", "Apple M2 Max", 21.3, 21.3), cpu], False)]
        for devices, slow in cases:
            with self.subTest(devices=devices), mock.patch.object(breeze_cpp_proc, "list_devices",
                                                                  return_value=devices) as listing:
                speed = daemon_main.voice_speed(args, state)
                self.assertIsNotNone(speed, "built under breeze_cpp")
                self.assertIsNone(speed.slow(), "not listed before an ask may list")
                self.assertIs(speed.slow(list_now=True), slow)
                self.assertIs(speed.slow(list_now=True), slow)
                listing.assert_called_once_with(Path("/opt/breeze-server").absolute(), state)
        with mock.patch.object(breeze_cpp_proc, "list_devices", side_effect=OSError):
            self.assertIsNone(daemon_main.voice_speed(args, state).slow(list_now=True), "breeze-server cannot be run")
        self.assertIsNone(daemon_main.voice_speed(Namespace(**{**vars(args), "breeze_server": None}), state))


class Counted:
    """A BreezeCppProcesses double that counts start() and stop(), close() as a stop, and records set_model()'s
    paths."""

    def __init__(self, server, model_path, state_dir):
        self.model_path, self.starts, self.stops, self.models = model_path, 0, 0, []

    def start(self):
        self.starts += 1

    def stop(self):
        self.stops += 1

    close = stop

    def set_model(self, path):
        self.models.append(path)

    def status(self):
        return BreezeCppStatus(READY if self.starts > self.stops else STOPPED, None, None, None, None, None, None)


# breeze-server as voice/breeze/build_mac.sh builds it into the cache voice/breeze/tests/test_server.py keeps, the
# model and the shipped reference clip test_server.py reads; the tests below skip without one of them.
CACHE = REPO / ".local" / "cache" / "breeze-build" / "server"
MODEL = Path(os.environ.get("BREEZE_MODEL")
             or str(REPO / ".local/cache/breeze-runtimes/breeze-tts-2-cpp/models/breeze-tts-2-q8_0.gguf"))
REFERENCE = Path(os.environ.get("BREEZE_REFERENCE")
                 or str(REPO / ".local/inputs/breeze-si-finetune/参考音频.wav"))
REFERENCE_TEXT = "嗯，可你沉睡的这十年，除了几个来公干的家伙，我几乎没让其他人进来过。"


def server_binary():
    key = hashlib.sha256(b"".join(hashlib.sha256((REPO / "voice" / "breeze" / name).read_bytes()).digest()
                                  for name in ("lock.json", "build_mac.sh"))).hexdigest()
    return CACHE / ("macos-arm64-" + key[:16]) / "breeze-server"


def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


@unittest.skipUnless(sys.platform == "darwin", "breeze-server is built by build_mac.sh on macOS only")
class RealServerTest(unittest.TestCase):
    READY_S = 300

    def setUp(self):
        for path in (server_binary(), MODEL, REFERENCE):
            if not path.is_file():
                self.skipTest(f"no {path}")
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.processes = BreezeCppProcesses(server_binary(), MODEL, self.dir / "state")
        self.addCleanup(self.processes.stop)

    def ready(self, other_than=None):
        status = self.processes.wait_for(lambda s: s.state in (READY, FAILED) and s.server_pid != other_than,
                                         self.READY_S)
        self.assertIsNotNone(status, self.processes.status())
        self.assertEqual(status.state, READY, status.reason)
        return status

    def test_speaks_a_clause_restarts_after_a_crash_and_stop_leaves_no_process(self):
        self.processes.start()
        first = self.ready()
        self.assertIsNone(first.sidecar_pid)
        engine = BreezeCppEngine(self.processes, VoiceTuning(self.dir),
                                 lambda character, package, language: (REFERENCE, REFERENCE_TEXT))
        stream = engine.synthesize_clause(ClauseRequest(REFERENCE_TEXT, "voice", "zh", {}, None,
                                                        int(time.time() * 1000) + 120_000, {}, character="c"))
        try:
            pcm = b"".join(chunk.pcm for chunk in stream)
        finally:
            stream.close()
        self.assertGreater(len(pcm), 24000 * 2, "under a second of audio")
        self.assertEqual(engine.health(), (True, None))
        logs = self.dir / "state" / "breeze_cpp" / "logs"
        self.assertTrue((logs / "server.out").is_file())

        os.kill(first.server_pid, signal.SIGKILL)
        second = self.ready(other_than=first.server_pid)
        self.assertNotEqual(second.token, first.token)

        self.processes.stop()
        self.assertEqual(self.processes.status().state, STOPPED)
        self.assertFalse(alive(second.server_pid))

    def test_unload_holds_the_server_off_until_load(self):
        self.processes.start()
        first = self.ready()
        self.processes.unload()
        self.assertEqual(self.processes.status()[:2], (STOPPED, "unloaded"))
        self.assertFalse(alive(first.server_pid))
        self.processes.start()
        self.assertIsNone(self.processes.wait_for(lambda s: s.state != STOPPED, 1))
        self.processes.load()
        self.processes.start()
        self.ready(other_than=first.server_pid)

    def test_lists_the_devices(self):
        devices = list_devices(server_binary(), self.dir / "state")
        self.assertTrue(devices)
        self.assertIn("CPU", [device.type for device in devices])


if __name__ == "__main__":
    unittest.main()
