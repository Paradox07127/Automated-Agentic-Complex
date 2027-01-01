"""The Breeze engines against a breeze-server double: her chosen reference clip is the one spoken, a voice the server
forgot is uploaded again, and close() ends a blocked read."""
from array import array
import base64
import contextlib
import copy
from dataclasses import replace
import email
import email.policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import itertools
import json
import math
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from unittest.mock import Mock
import wave

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS.parent))

import support  # noqa: E402
from brain.characters import Repository  # noqa: E402
from character_library import Library  # noqa: E402
from voice.references import References  # noqa: E402
from voice.providers import breeze_cpp, breeze_cpp_proc, local_engine  # noqa: E402
from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine, BreezeCppEngine, as_loud  # noqa: E402
from voice.providers.breeze_cpp_proc import BreezeCppProcesses, Device  # noqa: E402
from voice.providers.gsv_cpp_proc import GsvCppStatus  # noqa: E402
from voice.providers.local_engine import STREAM_S  # noqa: E402
from voice.providers.local_proc import READY, STOPPED, Supervisor  # noqa: E402
from voice.speech import endpoint  # noqa: E402
from voice.tuning import EMPTY_BREEZE, VoiceTuning  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402

FIXTURE = TESTS.parents[2] / "protocol" / "character-library" / "fixtures" / "voice-model-package"
TOKEN = "fake-token"


def square(seconds, peak):
    """The PCM of a 240 Hz square wave, as loud as peak."""
    return array("h", (peak if i // 50 % 2 else -peak for i in range(round(seconds * 24000)))).tobytes()


def turned(before, after):
    """What after's samples are turned up or down against before's, in dB."""
    return [20 * math.log10(b / a) for a, b in zip(array("h", before), array("h", after), strict=True)]


class BreezeServer:
    """A breeze-server double on a loopback port, its routes under prefix. With a token every route answers 401 without
    it; POST /v1/voices registers its clip as voice v<n>; POST /v1/audio/speech answers 404
    for a voice_id it does not know, else streams pcm in HTTP chunks of the sizes in splits,
    then its last chunk. While hold is set the stream waits after each chunk until go; a registration is answered once
    register is set. While busy is set a speech request is answered 409. forget() drops every voice, as a
    restart does. requests lists each (method, path, Authorization header); voices each registration's (ref_text,
    clip bytes); speeches each speech request's fields."""

    def __init__(self, test, token=None, prefix="", pcm=b"\x01\x02" * 64, splits=None):
        self.prefix, self.pcm, self.splits = prefix, pcm, splits or [len(pcm)]
        self.direct = None  # (type, declared length, body) instead of chunks
        self.requests, self.voices, self.speeches, self.known = [], [], [], set()
        self.hold, self.go, self.register = threading.Event(), threading.Event(), threading.Event()
        self.register.set()
        self.busy = False
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def answer(self, status, body):
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def route(self, method):
                """The path under prefix once the request may go on, None after an answer to it."""
                header = self.headers.get("Authorization")
                owner.requests.append((method, self.path, header))
                if token is not None and header != f"Bearer {token}":
                    return self.answer(401, {"error": "missing or invalid token"})
                if not self.path.startswith(owner.prefix):
                    return self.answer(404, {"error": "not found"})
                return self.path[len(owner.prefix):]

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                route = self.route("POST")
                if route is None:
                    return
                message = email.message_from_bytes(f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode() + body,
                                                   policy=email.policy.HTTP)
                fields, files = {}, {}
                for part in message.iter_parts():
                    name = part.get_param("name", header="content-disposition")
                    if part.get_filename() is not None:
                        files[name] = part.get_payload(decode=True)
                    else:
                        fields[name] = part.get_payload(decode=True).decode("utf-8")
                if route == "/v1/voices":
                    owner.voices.append((fields["ref_text"], files["ref_audio"]))
                    owner.known.add(f"v{len(owner.voices)}")
                    owner.register.wait(10)
                    return self.answer(200, {"id": f"v{len(owner.voices)}"})
                if route != "/v1/audio/speech":
                    return self.answer(404, {"error": "not found"})
                owner.speeches.append(fields)
                if owner.busy:
                    return self.answer(409, {"error": "busy"})
                if fields["voice_id"] not in owner.known:
                    return self.answer(404, {"error": "unknown voice_id"})
                self.send_response(200)
                if owner.direct is not None:
                    kind, length, data = owner.direct
                    if kind:
                        self.send_header("Content-Type", kind)
                    if length is not None:
                        self.send_header("Content-Length", str(length))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(data)
                    return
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
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.handle_error = lambda request, address: None  # a client that leaves mid-stream
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}{prefix}"
        support.serve_in_thread(self.httpd)
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)
        test.addCleanup(self.go.set)
        test.addCleanup(self.register.set)

    def forget(self):
        self.known.clear()


class Ready:
    """A BreezeCppProcesses double, ready at url."""

    def __init__(self, url):
        self.url = url
        self.restarts = 0

    def stream(self, change):
        pass

    def restart(self, url):
        self.restarts += 1

    def status(self):
        return GsvCppStatus(READY, None, self.url, TOKEN, None, 1, None)

    def wait_for(self, predicate, timeout):
        return self.status() if predicate(self.status()) else None


class Starting(Supervisor):
    """A supervised engine that is ready at url once load is set."""

    def __init__(self, root, url):
        super().__init__(root, GsvCppStatus(STOPPED, None, None, None, None, None, None), lambda: None)
        self.url, self.load, self.pids = url, threading.Event(), itertools.count(1)

    def _run(self, procs, ready_at):
        self.load.wait(10)
        self._set(server_pid=next(self.pids))
        self._watch(procs, ready_at, self.url, TOKEN)


class PlacementTest(unittest.TestCase):
    def test_speech_saves_graphics_memory_on_a_small_card_or_where_the_user_says_so(self):
        small, large, shared = (Device("GPU", "Vulkan0", "RTX 3070", 8.0), Device("GPU", "Vulkan0", "RTX 3060", 12.0),
                                Device("iGPU", "Vulkan0", "Radeon", 8.0))
        for own, choice, card, saves in ((True, "auto", small, True), (True, "auto", large, False),
                                         (True, "auto", shared, False), (True, "off", small, False),
                                         (True, "on", large, True), (False, "on", small, False)):
            with self.subTest(own=own, choice=choice, card=card), tempfile.TemporaryDirectory() as tmp, \
                    mock.patch.object(breeze_cpp_proc, "CARD_MEMORY", own), \
                    mock.patch.object(breeze_cpp_proc, "list_devices", return_value=[card]):
                processes = BreezeCppProcesses("breeze-server", "model.gguf", tmp, lambda: None, lambda: choice)
                started = processes._spawn = Mock(side_effect=InterruptedError)
                with self.assertRaises(InterruptedError):
                    processes._run({}, [])
                _, argv, env = started.call_args.args
                self.assertEqual(("--te-cpu" in argv, env.get("GGML_VK_DISABLE_COOPMAT2") == "1", "BREEZE_TE_EMBED_CPU" in env),
                                 (saves, saves, own))


class MemoryChoiceTest(unittest.TestCase):
    def test_another_memory_choice_replaces_the_server_once_no_line_uses_it_and_no_line_meets_the_old_one(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        choice, runs = ["off"], []

        class Processes(BreezeCppProcesses):
            def _run(self, procs, ready_at):
                self._saves = self.save_memory()
                runs.append(self._saves)
                self._watch(procs, ready_at, f"http://run-{len(runs)}")
        processes = Processes("breeze-server", "model.gguf", directory.name, lambda: None, lambda: choice[0])
        self.addCleanup(processes.close)
        ready = lambda: processes.wait_for(lambda s: s.state == READY, 5).url  # noqa: E731
        processes.start()
        self.assertEqual(ready(), "http://run-1")
        processes.stream(1)
        choice[0] = "on"
        processes.start()  # the next turn begins while she still speaks
        time.sleep(0.1)
        self.assertEqual((ready(), runs), ("http://run-1", ["off"]), "the line under way was cut")
        processes.stream(-1)
        processes.start()
        processes.start()
        self.assertIsNone(processes.status().url, "a line that begins now would be cut")
        processes.stream(1)
        self.assertEqual((ready(), runs), ("http://run-2", ["off", "on"]))
        time.sleep(0.1)
        self.assertEqual((ready(), runs), ("http://run-2", ["off", "on"]))


class BreezeEngineTest(unittest.TestCase):
    def test_a_reference_unpack_error_finishes_the_group(self):
        reference = Mock(side_effect=OSError("disk full"))
        relay = support.speech_relay(None, 1, engine=lambda _: BreezeCppEngine(Ready("http://localhost"),
                                                                            self.tuning, reference))
        events = []
        relay.on_event = lambda kind, sid, attrs: events.append((kind, attrs.get("reason")))
        support.say_line(relay, "turn", "你好。")
        support.until(self, lambda: events and not relay.busy(), timeout=1)
        self.assertEqual(events, [("speech.failed", "unsupported:no_reference")])

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.clip = self.dir / "reference.wav"
        self.clip.write_bytes(b"RIFF-clip")
        self.tuning = VoiceTuning(self.dir)

    def resolver(self, character, package, language, emotion):
        return self.clip, "参考文本。"

    def engine(self, server, reference):
        engine = BreezeCppEngine(Ready(server.url), self.tuning, reference)
        self.addCleanup(engine._drop)
        return engine

    def request(self):
        return ClauseRequest("你好。", "voiced", "zh", {}, {}, int(time.time() * 1000) + 30_000, {},
                             character="voiced", package="voiced")

    def speak(self, engine):
        stream = engine.synthesize_clause(self.request())
        try:
            chunks = list(stream)
        finally:
            stream.close()
        self.assertTrue(all(chunk.sample_rate == 24000 for chunk in chunks))
        return b"".join(chunk.pcm for chunk in chunks)

    def starting(self, server):
        """(EngineVoice, engine) of an engine that is ready once engine.processes.load is set, for a character with three clips."""
        clips = {None: "平时。", "sad": "难过。", "hurt": "难过。", "happy": "高兴。"}

        def reference(character, package, language, emotion):
            self.assertEqual((character, package, language), ("voiced", "voiced", "zh"))
            return self.clip, clips.get(emotion, clips[None])
        engine = BreezeCppEngine(Starting(self.dir / "run", server.url), self.tuning, reference)
        relay = support.speech_relay(None, 1, engine=lambda _: engine, voice=("voiced", "zh", "voiced"))
        relay.on_screen = lambda: "voiced"
        voice = EngineVoice(relay, processes=engine.processes)
        self.addCleanup(engine._drop)
        self.addCleanup(voice.close)
        return voice, engine

    def test_her_clips_are_sent_as_the_engine_starts_but_never_ahead_of_a_line(self):
        server = BreezeServer(self, TOKEN)
        voice, engine = self.starting(server)
        thinking = threading.Event()
        engine.processes.awaited = thinking.is_set
        sent = lambda: [text for text, _ in server.voices]  # noqa: E731
        server.hold.set()
        voice.wake()
        line = engine.synthesize_clause(self.request())
        speaking = threading.Thread(target=lambda: list(line), daemon=True)
        speaking.start()
        support.until(self, lambda: engine.processes._streams == 1)
        engine.processes.load.set()
        support.until(self, lambda: server.speeches)
        time.sleep(0.1)
        self.assertEqual(sent(), ["平时。"], "the line's own")
        server.hold.clear()
        server.go.set()
        speaking.join(5)
        support.until(self, lambda: len(sent()) == 3)
        engine.processes.let_go()  # five idle minutes
        server.voices.clear()
        thinking.set()
        voice.wake()
        support.until(self, lambda: sent(), message="no line was said")
        time.sleep(0.3)
        self.assertEqual(sent(), ["平时。"], "a mood's would hold up the line that is on its way")
        thinking.clear()
        support.until(self, lambda: len(sent()) == 3)
        self.assertEqual((sorted(sent()), len(server.speeches)), (["平时。", "难过。", "高兴。"], 1))

    def test_a_second_line_on_its_way_waits_asleep_for_the_clip_being_sent(self):
        server = BreezeServer(self, TOKEN)
        voice, engine = self.starting(server)
        engine.processes.load.set()
        server.register.clear()
        voice.wake()
        support.until(self, lambda: server.voices)
        with mock.patch.object(engine.processes, "wait_free", wraps=engine.processes.wait_free) as asked:
            voice.wake()
            time.sleep(0.2)
            self.assertLess(asked.call_count, 5)
            server.register.set()
            support.until(self, lambda: len(server.voices) == 3)

    def test_close_ends_a_blocked_read(self):
        server = BreezeServer(self, TOKEN, splits=[64, 64])
        server.hold.set()
        stream = self.engine(server, self.resolver).synthesize_clause(self.request())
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

    def test_a_server_that_refuses_every_line_for_long_is_restarted_but_not_one_that_took_a_line_since(self):
        server = BreezeServer(self, TOKEN)
        engine = self.engine(server, self.resolver)
        with mock.patch.object(local_engine, "STREAM_S", 0.4), mock.patch.object(breeze_cpp, "CONFLICT_S", 0):
            for busy, restarts in ((True, 0), (False, 0), (True, 0), (True, 1)):
                server.busy = busy
                with self.assertRaisesRegex(EngineError, "http_409") if busy else contextlib.nullcontext():
                    self.speak(engine)
                self.assertEqual(engine.processes.restarts, restarts)
                time.sleep(0.5)

    def test_a_piece_of_the_engine_s_audio_comes_whole_however_many_reads_it_takes(self):
        sizes = [3840, 100000, 60000]
        server = BreezeServer(self, pcm=bytes(range(250)) * (sum(sizes) // 250 + 1), splits=sizes)
        server.pcm = server.pcm[:sum(sizes)]
        stream = self.engine(server, self.resolver).synthesize_clause(self.request())
        self.assertEqual([len(item.pcm) for item in stream], sizes)

    def test_an_error_page_is_not_sound_and_a_short_response_is_not_a_complete_line(self):
        server = BreezeServer(self)
        engine = self.engine(server, self.resolver)
        for reply in (("application/json", 2, b"{}"), ("audio/pcm", 512, bytes(256))):
            with self.subTest(kind=reply[0]), self.assertRaisesRegex(EngineError, "bad_stream"):
                server.direct = reply
                self.speak(engine)
        server.direct = (None, None, server.pcm)
        self.assertEqual(self.speak(engine)[480:], server.pcm[480:])  # past its onset

    def test_a_connection_that_fails_is_told_as_the_engine_s_own_stop_and_as_a_service_out_of_reach(self):
        server = BreezeServer(self, "secret")
        service = support.speech_relay(server.url, 1, token="secret",
                                       engine=lambda relay: BreezeApiEngine(relay, self.tuning, self.resolver)).engine
        for engine, reason in ((self.engine(server, self.resolver), "engine_broke"), (service, "unreachable")):
            with self.subTest(reason=reason), mock.patch("http.client.HTTPConnection.connect", side_effect=ConnectionRefusedError), \
                    self.assertRaisesRegex(EngineError, f"^{reason}$"):
                self.speak(engine)

    def test_the_user_s_server_is_sent_the_saved_token_and_her_clip_again_after_a_restart(self):
        server = BreezeServer(self, "secret", prefix="/breeze")
        engine = support.speech_relay(server.url, 1, token="secret",
                             engine=lambda relay: BreezeApiEngine(relay, self.tuning, self.resolver)).engine
        self.addCleanup(engine._drop)
        self.assertEqual(self.speak(engine)[480:], server.pcm[480:])  # past its onset
        server.forget()
        self.assertEqual(self.speak(engine)[480:], server.pcm[480:])  # past its onset
        self.assertEqual(server.voices, [("参考文本。", self.clip.read_bytes())] * 2)

    def test_a_test_with_a_token_not_yet_saved_sends_that_token_and_leaves_her_next_line_alone(self):
        server = BreezeServer(self, "saved")
        engine = support.speech_relay(server.url, 1, token="saved",
                             engine=lambda relay: BreezeApiEngine(relay, self.tuning, self.resolver)).engine
        self.addCleanup(engine._drop)
        self.speak(engine)
        tried = copy.copy(engine)
        tried.endpoint = endpoint(server.url, "typed")
        with self.assertRaises(EngineError):
            self.speak(tried)
        self.assertEqual(server.requests[-1][2], "Bearer typed")
        stream = engine.synthesize_clause(self.request())
        self.assertIsInstance(next(stream), AudioChunk)
        self.assertEqual(stream._conn.sock.gettimeout(), STREAM_S, "her next line waits as long as any other")
        stream.close()

    def test_every_clip_is_registered_equally_loud_her_usual_one_too(self):
        def tone(name, peak):
            path = self.dir / name
            with wave.open(str(path), "wb") as clip:
                clip.setparams((1, 2, 24000, 0, "NONE", ""))
                clip.writeframes(b"".join((peak if i // 50 % 2 else -peak).to_bytes(2, "little", signed=True)
                                          for i in range(24000)))
            return path
        clips = {None: tone("usual.wav", 8000), "sad": tone("sad.wav", 800)}
        server = BreezeServer(self, TOKEN)
        engine = self.engine(server, lambda *asked: (clips[asked[3]], f"{asked[3]}。"))
        for emotion in clips:
            list(engine.synthesize_clause(replace(self.request(), emotion=emotion)))
        for _, sent in server.voices:
            with wave.open(io.BytesIO(sent)) as clip:
                samples = memoryview(clip.readframes(clip.getnframes())).cast("h")
            self.assertAlmostEqual(20 * math.log10(max(samples) / 32768), breeze_cpp.REFERENCE_DB, delta=0.05)

    def test_a_silent_clip_goes_out_as_it_is(self):
        out = io.BytesIO()
        with wave.open(out, "wb") as wav:
            wav.setparams((1, 2, 24000, 0, "NONE", ""))
            wav.writeframes(bytes(48000))
        self.assertEqual(as_loud(out.getvalue()), out.getvalue())

    def test_a_clip_that_holds_no_sound_or_is_cut_off_still_reaches_the_server(self):
        def clip(rate, pcm):
            out = io.BytesIO()
            with wave.open(out, "wb") as wav:
                wav.setparams((1, 2, rate, 0, "NONE", ""))
                wav.writeframes(pcm)
            return out.getvalue()
        loud = square(0.5, 8000)
        for name, wav in (("empty", clip(24000, b"")), ("5 ms", clip(24000, loud[:240])), ("50 Hz", clip(50, loud[:240])),
                          ("cut off in a sample", clip(24000, loud)[:-1001]),
                          ("a chunk longer than the file", clip(24000, loud).replace(b"data", b"LIST\xff\xff\0\0data", 1))):
            with self.subTest(name):
                self.clip.write_bytes(wav)
                server = BreezeServer(self, TOKEN)
                engine = self.engine(server, self.resolver)
                engine.processes.wait_free = engine.processes.status
                engine._prepare(self.request, lambda: False, None)
                self.assertTrue(self.speak(engine))

    def test_a_line_is_brought_slowly_to_one_loudness_without_a_step_or_a_wait(self):
        for peak, end in ((1500, 3), (3000, 2.77), (4125, 0), (9000, -3)):
            pcm = square(4, peak)
            said = []
            for size in (len(pcm), 3840, 1002):
                splits = [size] * (len(pcm) // size) + [len(pcm) % size] * (len(pcm) % size > 0)
                stream = self.engine(BreezeServer(self, pcm=pcm, splits=splits), self.resolver).synthesize_clause(self.request())
                chunks = [chunk.pcm for chunk in stream]
                self.assertEqual([len(chunk) for chunk in chunks], splits, "a piece waits for the next")
                said.append(b"".join(chunks))
            self.assertEqual(said, said[:1] * 3, "the pieces it comes in are heard")
            gain = turned(pcm[480:], said[0][480:])
            with self.subTest(peak=peak):
                self.assertEqual(said[0][480:19200], pcm[480:19200], "0.4 s are heard first")
                self.assertAlmostEqual(gain[-1], end, delta=0.02)
                self.assertLessEqual(max(map(abs, gain)), 3.01)
                self.assertLess(max(abs(b - a) for a, b in zip(gain, gain[1:])), 0.012, "a step")
                self.assertLess(max(abs(b - a) for a, b in zip(gain, gain[2400:])), 0.22, "over 2 dB a second")

    def test_a_loud_word_in_a_quiet_line_is_not_clipped(self):
        pcm = square(3, 1500) + square(0.1, 30000)
        said = array("h", self.speak(self.engine(BreezeServer(self, pcm=pcm), self.resolver)))
        self.assertGreater(turned(pcm, said.tobytes())[71000], 2.9)
        for before, after in zip(array("h", pcm)[-2400:], said[-2400:]):
            self.assertGreater(before * after, 0)
            self.assertLess(abs(after), 32767)

    def test_what_a_line_was_turned_by_ends_with_it_and_the_users_own_loudness_stays(self):
        pcm = square(3, 1500)
        engine = self.engine(BreezeServer(self, TOKEN, pcm=pcm), self.resolver)
        relay = support.speech_relay(None, 1, engine=lambda _: engine)
        relay.gain = lambda: 1.5
        for turn in ("one", "two"):
            line = relay.begin_utterance(turn)
            relay.add_clause(line, "你好。")
            relay.end_utterance(line)
            support.until(self, lambda: relay.utterance(line)[0]["state"] == "ready")
        for turn in ("one", "two"):
            lines = [item["data"] for item in relay.lines.since(0) if item["data"]["turn_id"] == turn]
            self.assertEqual(lines[0]["gain"], 1.5)
            said = array("h", b"".join(base64.b64decode(line["pcm_base64"]) for line in lines if line["event"] == "audio"))
            peaks = [max(said[at:at + 4800]) for at in (4800, len(said) - 9600)]
            self.assertAlmostEqual(20 * math.log10(peaks[1] / peaks[0]), 3, delta=0.1)

    def test_a_line_that_starts_in_the_middle_of_a_sound_starts_without_a_step(self):
        loud = square(0.3, 6000)
        heard = array("h", self.speak(self.engine(BreezeServer(self, pcm=loud), self.resolver)))
        self.assertLess(abs(heard[0]), 50)
        self.assertEqual(heard[240:].tobytes(), loud[2 * 240:])

    def test_the_text_ends_in_a_line_break_that_lets_the_last_sound_finish(self):
        server = BreezeServer(self, TOKEN)
        self.speak(self.engine(server, self.resolver))
        self.assertEqual(server.speeches[0]["text"].replace("\r\n", "\n"), "你好。\n")

    def test_a_word_the_model_says_wrong_whole_goes_out_with_a_space_in_it_and_is_reported_as_written(self):
        texts = ["先看一下环境变量，", "再把环境变量和字符串改掉。", "全局变量不用动。"]
        server = BreezeServer(self, TOKEN)
        relay = support.speech_relay(None, 1, engine=lambda _: self.engine(server, self.resolver))
        relay.hold(60)
        utterance = relay.begin_utterance("line")
        for text in texts:
            relay.add_clause(utterance, text)
        relay.end_utterance(utterance)
        relay.release()
        support.until(self, lambda: all(c["state"] == "ready" for c in relay.utterance(utterance)))
        self.assertEqual([fields["text"].strip() for fields in server.speeches],
                         ["先看一下环境 变量，", "再把环境 变量和字符 串改掉。全局变量不用动。"])
        self.assertEqual([c["text"] for c in relay.utterance(utterance)], texts)
        self.assertEqual([item["data"]["norm_text"] for item in relay.lines.since(0) if item["data"]["event"] == "segment"], texts)

    def test_a_new_choice_or_clip_is_spoken_from_the_next_clause_on(self):
        library = Library(self.dir / "library")
        library.install(support.pack(FIXTURE, self.dir / "voiced.acchar"))
        references = References(Repository(library.root / "current.json"), self.tuning)
        server = BreezeServer(self, TOKEN)
        engine = self.engine(server, references.current)

        def choose(reference_id):
            self.tuning.put_breeze("voiced", {**EMPTY_BREEZE, "reference_id": reference_id})
        self.speak(engine)
        choose("reference-2")
        self.speak(engine)
        added = references.add("voiced", bytes(3 * 48000), "mine", "我自己的参考。", "zh", base=True, emotions=[])
        self.speak(engine)
        with mock.patch("os.rename", side_effect=PermissionError), self.assertRaises(PermissionError):  # another program holds it
            references.remove("voiced", added["id"])
        self.assertEqual(self.tuning.breeze("voiced")["reference_id"], added["id"])
        references.remove("voiced", added["id"])
        self.speak(engine)
        self.assertEqual([text for text, _ in server.voices],
                         ["这是一段测试用的参考文本。", "这是第二段参考文本。", "我自己的参考。"])
        self.assertEqual([fields["voice_id"] for fields in server.speeches], ["v1", "v2", "v3", "v1"])
