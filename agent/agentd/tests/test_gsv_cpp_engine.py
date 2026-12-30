"""The local gsv.cpp engine against fake gsv_server and text sidecar processes: a package with reference
clips speaks with the base model's voice, the first voiced line starts both processes, /tts streams into valid C2 and a
cut disconnects."""
from argparse import Namespace
import base64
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
from daemon import start_voice  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
import fake_gsv_server  # noqa: E402
from infra.platform import plain_path  # noqa: E402
from test_c2_writer import c2, collect  # noqa: E402
from test_voice_gsv_cpp_proc import DGPU_AND_IGPU, FAKE_SERVER, FAKE_SIDECAR, FakeProcesses, gone_within  # noqa: E402
from voice import postprocess, voice_provider  # noqa: E402
from voice.transfer import Job  # noqa: E402
from voice.providers import local_engine  # noqa: E402
from voice.providers.base import ClauseRequest, EngineError  # noqa: E402
from voice.providers.gsv_cpp import GsvCppEngine, voice_clip  # noqa: E402
from voice.providers.gsv_cpp_proc import GsvCppStatus  # noqa: E402
from voice.providers.local_proc import FAILED, READY, STOPPED  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402
from voice.voice_provider import EngineVoice  # noqa: E402

FIXTURE = ROOT / "protocol" / "character-library" / "fixtures" / "voice-model-package"


class Base:
    """A BaseModel double: its root and a state the test sets."""

    def __init__(self, root):
        self.root, self.name = Path(root), "ready"

    def state(self):
        return Job("v1", 1, self.name)

    def follow(self, on_job):
        pass


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.library = Library(self.dir / "library")
        self.library.install(support.pack(FIXTURE, self.dir / "voiced.acchar"))
        self.repository = Repository(self.library.root / "current.json")
        self.base = Base(self.dir / "voice-base" / "v1")
        self.base.root.mkdir(parents=True)
        self.state_dir = self.dir / "state"
        self.state_dir.mkdir()
        self.record = self.dir / "record.jsonl"

    def model_entry(self):
        package = self.repository.package("voiced")
        return package, package.components["voice"]["model"]["languages"]["zh"]

    def clip(self, cid="voiced"):
        """The path of package cid's first zh reference clip, as /tts names it."""
        package = self.repository.package(cid)
        return plain_path(package.unpacked_path(package.components["voice"]["model"]["languages"]["zh"]["references"][0]))

    def install_copy(self, cid, voice):
        """Installs a copy of the fixture as package cid whose voice is named voice."""
        copy = Path(tempfile.mkdtemp(dir=self.dir)) / "package"
        shutil.copytree(FIXTURE, copy)
        definition = json.loads((copy / "character.json").read_text(encoding="utf-8"))
        definition["id"] = definition["source_identity"]["character_id"] = cid
        if voice is None:
            del definition["components"]["voice"]
        else:
            definition["components"]["voice"]["character"] = voice
        (copy / "character.json").write_text(json.dumps(definition, ensure_ascii=False), encoding="utf-8")
        self.library.install(support.pack(copy))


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
    then the rest, cut at each offset of cuts), /health answers ready. While hold is set, /health and the stream after
    its first 44 bytes wait. requests lists each (method, path); events each ("switch", voice), ("tts", reference clip)
    and ("end", reference clip); sockets holds the connections accepted. /tts answers 500 for a voice it was never
    switched to, as gsv_server's does without a rescan."""

    def __init__(self, test, tts=b""):
        self.tts, self.requests = tts, []
        self.hold, self.go, self.cuts = threading.Event(), threading.Event(), ()
        self.known, self.events, self.sockets = set(), [], []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def setup(self):
                super().setup()
                owner.sockets.append(self.connection)

            def wait(self):
                if owner.hold.is_set():
                    owner.go.wait(10)

            def answer(self, status, reply):
                body = json.dumps(reply).encode()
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
                if self.path == "/health":
                    self.wait()
                self.answer(200, {"ok": True, "engine": "ready", "sidecar": True})

            def do_POST(self):
                owner.requests.append(("POST", self.path))
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                voice, clip = body["voice"], body["ref_audio_path"]
                if voice not in owner.known:
                    return self.answer(500, {"message": f"unknown voice: {voice}", "code": "engine"})
                owner.events.append(("tts", clip))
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
                    self.wfile.write(b"0\r\n\r\n")
                except OSError:
                    pass
                finally:
                    owner.events.append(("end", clip))
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.handle_error = lambda request, address: None  # a client that leaves mid-stream
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        support.serve_in_thread(self.httpd)
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)
        test.addCleanup(self.go.set)


class Ready:
    """A GsvCppProcesses double, ready at url."""

    def __init__(self, url):
        self.url = url

    def stream(self, change):
        pass

    def status(self):
        return GsvCppStatus(READY, None, self.url, None, "cpu", 1, 2)

    def wait_for(self, predicate, timeout):
        return self.status() if predicate(self.status()) else None


def clause(package="voiced"):
    return ClauseRequest("你好。", package, "zh", {}, {}, int(time.time() * 1000) + 60000, {}, package=package)


class EngineTest(Case):
    def make(self, server=FAKE_SERVER, **env):
        procs = FakeProcesses(server, sys.executable, FAKE_SIDECAR, models_dir=self.base.root,
                              library_dir=self.repository.catalog.parent, state_dir=self.state_dir,
                              env={"FAKE_GSV_RECORD": str(self.record), "FAKE_GSV_DEVICES": DGPU_AND_IGPU, **env})
        self.addCleanup(procs.close)
        relay = support.speech_relay(None, epoch=1, voice=("voiced", "zh", "voiced"),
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
        relay.tuning = lambda: {"inference_overrides": {"top_k": 30, "sample_steps": 32, "cfg_rate": 1.3}}
        utterance = relay.begin_utterance("line-1", generation=0)
        speech_id = relay.add_clause(utterance, "你好。")
        relay.end_utterance(utterance)
        lines = collect(relay, 60)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertEqual({line["speech_id"] for line in lines}, {speech_id})
        self.assertEqual(lines[0]["engine"], {"kind": "local", "provider": "gsv_cpp"})
        self.assertEqual([line["event"] for line in lines if line["event"] != "audio"],
                         ["speech.begin", "segment", "complete"])
        pcm = b"".join(base64.b64decode(line["pcm_base64"]) for line in lines if line["event"] == "audio")
        self.assertEqual(pcm, fixed([fake_gsv_server.segment_pcm(i) for i in range(fake_gsv_server.SEGMENTS)]),
                         "the WAV header is skipped and 48 kHz audio passes with the fix")
        manifest = self.base.root / "voices/v5turbo/manifest.json"
        self.assertEqual((manifest.parent / json.loads(manifest.read_bytes())["ar"]).resolve(), self.base.root / "gsv-ar-q8.gguf")
        _, entry = self.model_entry()
        [tts] = self.records("tts")
        self.assertEqual(tts["body"], {"text": "你好。", "text_lang": "zh", "voice": "v5turbo",
                                       "ref_audio_path": self.clip(),
                                       "prompt_text": entry["references"][0]["text"], "prompt_lang": "zh", "stream": True,
                                       "top_k": 30}, "steps and cfg saved for a service are not sent")
        self.assertEqual(procs.status().state, READY)
        self.assertEqual(relay.engine.health(), (True, None))
        support.until(self, lambda: voice.state().state == "ready")
        self.base.name = "downloading"
        self.assertEqual(relay.engine.health(), (False, "base_not_ready"))
        voice.close()
        self.assertEqual(procs.status().state, STOPPED)

    def test_a_new_engine_file_says_one_line_unheard_ahead_of_her_first(self):
        server = self.dir / "gsv_server"
        server.write_bytes(b"one")

        def start(speaks=True, **env):
            """The state agentd's start leaves the engine in."""
            procs, relay, voice = self.make(server, **env)
            procs.MAX_CRASHES = 1
            voice.speaks = lambda: speaks
            voice._probe()
            self.assertEqual(voice.state().state, "cold", "a line ahead of hers is not shown")
            state = procs.status().state
            procs.close()
            return state
        self.assertEqual(start(speaks=False), STOPPED, "muted")
        self.assertEqual(start(FAKE_GSV_SERVER_EXIT="1"), FAILED)
        self.assertEqual(start(), READY, "one that failed is tried again")
        self.assertEqual(start(), STOPPED, "known")
        server.write_bytes(b"three")
        self.assertEqual(start(), READY, "an update")
        self.assertEqual(start(), STOPPED)
        self.assertEqual(len(self.records("tts")), 2, "one line for each file")

    def test_a_new_engine_file_starts_once_its_base_model_is_there(self):
        self.base.name = "downloading"
        procs, relay, voice = self.make()
        voice.probe()
        time.sleep(0.2)
        self.assertEqual(procs.status().state, STOPPED)
        self.base.name = "ready"
        self.base.on_change()
        self.assertIsNotNone(procs.wait_for(lambda s: s.state == READY, 60))

    def test_the_engine_leaves_after_its_idle_time_not_during_a_line_and_the_next_line_brings_it_back(self):
        procs, relay, voice = self.make()
        procs.idle_s = lambda: 0.2  # shorter than a start
        for line in ("line-1", "line-2"):
            speech = support.say_line(relay, line, "你好。")
            support.until(self, lambda: any(item["data"]["speech_id"] == speech and item["data"]["event"] == "complete"
                                            for item in relay.lines.since(0)), 60)
            support.until(self, lambda: procs.status().state == STOPPED and procs.status().server_pid is None, 10)
        self.assertEqual(voice.state().state, "cold")

    def test_the_engine_outlasts_its_idle_time_while_she_thinks_about_a_turn(self):
        procs, relay, voice = self.make()
        procs.idle_s, thinking = lambda: 0.2, threading.Event()
        thinking.set()
        procs.awaited = thinking.is_set
        voice.wake()
        self.assertIsNotNone(procs.wait_for(lambda s: s.state == READY, 60))
        self.assertIsNone(procs.wait_for(lambda s: s.state != READY, 1.5))
        thinking.clear()
        support.until(self, lambda: procs.status().state == STOPPED, 10)

    def test_a_server_whose_synthesis_hangs_is_replaced_though_each_line_cuts_the_one_before(self):
        procs, relay, voice = self.make(FAKE_GSV_TTS_HANG="1")
        heard = lambda speech: [item["data"]["event"] for item in relay.lines.since(0) if item["data"]["speech_id"] == speech]  # noqa: E731
        voice.wake()
        hung = procs.wait_for(lambda s: s.state == READY, 60)
        del procs.env["FAKE_GSV_TTS_HANG"]
        with mock.patch.object(local_engine, "STREAM_S", 2):
            for n in range(5):  # no line waits STREAM_S by itself
                support.say_line(relay, f"line-{n}", "你好。")
                if support.wait_for(lambda: procs.status().server_pid != hung.server_pid, 1.2):
                    break
        speech = support.say_line(relay, "last", "你好。")
        support.until(self, lambda: {"cancelled", "complete"} & set(heard(speech)), 60)
        self.assertEqual(heard(speech)[-1], "complete")
        self.assertTrue(gone_within([hung.server_pid, hung.sidecar_pid], 5))

    def test_a_cut_mid_stream_disconnects(self):
        procs, relay, voice = self.make(FAKE_GSV_TTS_HOLD="1")
        support.say_line(relay, "line-1", "你好")
        support.until(self, lambda: any(item["data"]["event"] == "audio" for item in relay.lines.since(0)), 60)
        self.assertTrue(relay.cancel())
        lines = collect(relay, 10)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertEqual((lines[-1]["event"], lines[-1]["reason"]), ("cancelled", "client_cancel"))
        support.until(self, lambda: self.records("tts-disconnected"), 10)

    def test_a_library_copied_without_the_unpacked_clips_still_speaks_with_one(self):
        shutil.rmtree(self.library.root / "packages/voiced/1.0.0.unpacked")
        path, _ = voice_clip(self.repository, "voiced", "zh")
        self.assertEqual(Path(path).read_bytes(), (FIXTURE / "voice/zh" / Path(path).name).read_bytes())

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
        support.say_line(relay, "line-1", "你好。")
        lines = collect(relay, 60)
        self.assertIsNone(c2.check([json.dumps(line) for line in lines]))
        self.assertIn("audio", [line["event"] for line in lines])
        self.assertEqual((lines[-1]["event"], lines[-1].get("reason"), voice.state().reason),
                         ("cancelled", "error", "bad_stream"),
                         "the first segment's audio is not the whole clause")


class StreamTest(Case):
    """One clause stream against a gsv_server double that is ready at once."""

    def engine(self, tts):
        server = Server(self, tts)
        return server, GsvCppEngine(self.base, Ready(server.url), self.repository)

    def stream(self, engine):
        stream = engine.synthesize_clause(clause())
        self.addCleanup(stream.close)
        return stream

    def test_a_header_other_than_48_khz_mono_s16_pcm_with_its_data_chunk_is_a_bad_stream(self):
        bodies = {"json error": json.dumps({"message": "text sidecar unreachable, " * 3, "code": "sidecar"}).encode(),
                  "24 kHz": wav_header(rate=24000), "stereo": wav_header(channels=2), "float": wav_header(fmt=3),
                  "extended fmt": wav_header(fmt_size=18), "no data chunk": wav_header(chunk=b"LIST")}
        for name, body in bodies.items():
            with self.subTest(name):
                _, engine = self.engine(body + bytes(4800))
                with self.assertRaises(EngineError) as caught:
                    list(self.stream(engine))
                self.assertEqual(caught.exception.code, "bad_stream")

    def test_http_chunks_of_odd_length_pass_every_sample(self):
        server, engine = self.engine(wav_header() + bytes(4800))
        server.cuts = (47,)
        self.assertEqual(b"".join(chunk.pcm for chunk in self.stream(engine)), bytes(4800))


class ServerRequestsTest(Case):
    """What one engine asks one gsv_server for over several clauses: "voiced" and "another" carry their own
    reference clips."""

    def setUp(self):
        super().setUp()
        self.install_copy("another", "another")
        self.server = Server(self, wav_header() + bytes(4800))
        self.engine = GsvCppEngine(self.base, Ready(self.server.url), self.repository)

    def stream(self, package):
        stream = self.engine.synthesize_clause(clause(package))
        self.addCleanup(stream.close)
        return stream

    def speak(self):
        stream = self.stream("voiced")
        self.assertEqual(b"".join(chunk.pcm for chunk in stream), bytes(4800))
        stream.close()

    def test_a_line_after_the_server_closed_its_connections_is_voiced(self):
        self.speak()
        for sock in self.server.sockets:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        self.speak()

    def test_clauses_of_two_characters_do_not_cross_on_the_server(self):
        voiced, another = self.clip(), self.clip("another")
        self.server.hold.set()
        first = threading.Thread(target=list, args=(self.stream("voiced"),), daemon=True)
        first.start()
        support.until(self, lambda: ("tts", voiced) in self.server.events)
        line = threading.Thread(target=list, args=(self.stream("another"),), daemon=True)
        line.start()
        time.sleep(0.5)  # long enough for the clause to reach the server if nothing holds it
        self.server.go.set()
        for thread in (first, line):
            thread.join(10)
        support.until(self, lambda: self.server.events[-1] == ("end", another))  # noted after the client has all of it
        self.assertEqual(self.server.events, [("switch", "v5turbo"), ("tts", voiced), ("end", voiced),
                                              ("tts", another), ("end", another)])


class SwitchTest(Case):
    """main's voice wiring and the character switch under gsv_cpp."""

    def spoken(self):
        """The reference clips /tts is given for one line of the on-screen character's."""
        server = Server(self, wav_header() + bytes(4800))
        self.server.speech.engine.processes = Ready(server.url)
        support.say_line(self.server.speech, "line-1", "你好。")
        support.until(self, lambda: ("POST", "/tts") in server.requests)
        return [clip for event, clip in server.events if event == "tts"]

    def agentd(self):
        """(the server with "pelica" on screen, the arguments its voice is built from)."""
        self.enterContext(mock.patch.object(voice_provider.paths, "local_support_dir", lambda state_dir: self.dir / "support"))
        with mock.patch.object(AgentdServer, "server_bind"), mock.patch.object(AgentdServer, "server_activate"):
            server = self.server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI, repository=self.repository,
                                                character="pelica")
            support.give_stores(self, self.server)
        self.addCleanup(server.server_close)
        server.character_agent = support.KernelLines(server)
        server.bindings = Bindings(self.state_dir, self.repository, lambda: "game", voice_provider="gsv_cpp")
        server.tts_credentials = {}
        server.breeze_models = None
        server.voice_tuning = VoiceTuning(self.state_dir)
        args = Namespace(tts_url=None, gsv_server=str(FAKE_SERVER), gsv_sidecar_python=sys.executable,
                         gsv_sidecar_script=str(FAKE_SIDECAR), state_dir=str(self.state_dir))
        return server, args

    def test_agentd_starts_a_new_engine_file_only_with_the_voice_plug_in_on_and_her_unmuted(self):
        self.install_copy("pelica", "perlica")
        server, args = self.agentd()
        vars(args).update(character="pelica", voice_provider="gsv_cpp", breeze_server=None, privacy_config=None,
                          **{f"{service}_{name}": None for service in voice_provider.SERVICES.values()
                             for name in ("url", "token_file")})
        server.state_dir, self.base.resume = self.state_dir, lambda: None
        self.enterContext(mock.patch.object(start_voice, "gsv_base", lambda args: self.base))
        self.enterContext(mock.patch.object(voice_provider, "gsv_base", lambda args: self.base))
        self.enterContext(mock.patch.object(voice_provider, "GsvCppProcesses", FakeProcesses))
        for plugin_on, server.muted, starts in ((False, False, False), (True, True, False), (True, False, True)):
            with mock.patch.object(start_voice.plugins, "on", return_value=plugin_on):
                start_voice.start(server, args, None)
            self.addCleanup(server.voice.close)
            support.until(self, lambda: server.voice.state().state != "probing")
            if starts:
                self.assertIsNotNone(server.voice.processes.wait_for(lambda s: s.state == READY, 60))
            self.assertEqual((self.state_dir / "gsv_cpp/logs/server.out").exists(), starts, (plugin_on, server.muted))

    def test_two_packages_naming_one_voice_each_speak_with_their_own_clip(self):
        self.install_copy("pelica", "perlica")
        self.install_copy("pelica_b", "perlica")
        self.enterContext(mock.patch.object(EngineVoice, "probe"))
        server, args = self.agentd()
        server.rebuild_voice = lambda cid: start_voice.use_voice(server, args, cid)
        server.rebuild_voice("pelica")
        awaited, waits = server.voice.processes.awaited, []
        for lines, server.muted in ((set(), False), ({"turn"}, True), ({"turn"}, False)):
            server._live_lines = lines
            waits.append(awaited())
        self.assertEqual(waits, [False, False, True])
        server._live_lines = set()
        self.assertEqual(self.spoken(), [self.clip("pelica")])
        self.assertTrue(server.set_character("pelica_b"))
        self.assertEqual(self.spoken(), [self.clip("pelica_b")])

    def test_a_switch_while_her_voice_is_rebuilt_gives_the_new_character_her_own_clip(self):
        self.install_copy("pelica", "perlica")
        self.install_copy("pelica_b", "perlica")
        self.enterContext(mock.patch.object(EngineVoice, "probe"))
        server, args = self.agentd()
        server.rebuild_voice = lambda cid: start_voice.use_voice(server, args, cid)
        server.rebuild_voice("pelica")
        make, switch = start_voice.make_provider, threading.Thread(target=server.set_character, args=("pelica_b",))

        def meanwhile(*given, **named):
            made = make(*given, **named)
            switch.start()
            support.until(self, lambda: server.character == "pelica_b")
            return made
        with mock.patch.object(start_voice, "make_provider", meanwhile):
            server.renew_voice()
        switch.join(10)
        self.assertEqual(self.spoken(), [self.clip("pelica_b")])

    def test_a_switch_to_a_character_without_a_voice_tells_the_shell_that_it_is_off(self):
        self.install_copy("pelica", "perlica")
        self.install_copy("silent", None)
        self.enterContext(mock.patch.object(EngineVoice, "probe"))
        server, args = self.agentd()
        server.rebuild_voice = lambda cid: start_voice.use_voice(server, args, cid)
        server.rebuild_voice("pelica")
        with mock.patch.object(server.feed, "publish", wraps=server.feed.publish) as published:
            self.assertTrue(server.set_character("silent"))
            server.set_mute(True)
            self.assertTrue(server._diag_connections()["tts"]["muted"])
            server.set_mute(False)
        states = [call.args[1] for call in published.call_args_list if call.args[0] == "voice_state"]
        self.assertEqual([(s["state"], s["muted"]) for s in states], [("off", False), ("off", True), ("off", False)])
