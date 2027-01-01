"""GsvApiEngine against a fake GPT-SoVITS /tts service on 127.0.0.1."""
from concurrent.futures import ThreadPoolExecutor
import copy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import struct
import sys
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from voice.providers.gsv_api import GsvApiEngine, HttpStream  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread  # noqa: E402

VOICE = {"gpt_weights": "GPT_weights/voice_b.ckpt", "sovits_weights": "SoVITS_weights/voice_b.pth",
         "ref_audio_path": "/data/ref/voice_b.wav", "prompt_text": "平静地说完这一句。", "prompt_lang": "zh"}


def wav_header(rate, channels=1, bits=16):
    """A streamed WAV header whose lengths say nothing, as api_v2 and gsv_mlx_server send it."""
    block = channels * bits // 8
    return (b"RIFF" + struct.pack("<I", 0xFFFFFFFF) + b"WAVEfmt "
            + struct.pack("<IHHIIHH", 16, 1, channels, rate, rate * block, block, bits)
            + b"data" + struct.pack("<I", 0xFFFFFFFF))


class FakeService(ThreadingHTTPServer):
    def __init__(self):
        self.requests = []  # (method, path, query or body)
        self.parts = [wav_header(32000), b"\x01\x00\x02", b"\x00\x03\x00"]  # /tts's body, one write each
        super().__init__(("127.0.0.1", 0), _Handler)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_GET(self):
        url = urlsplit(self.path)
        query = {name: values[0] for name, values in parse_qs(url.query).items()}
        self.server.requests.append(("GET", url.path, query))
        self.send_response(200)
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path, body))
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            for part in self.server.parts:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                self.wfile.flush()
            self.wfile.write(b"0\r\n\r\n")
        except OSError:
            self.close_connection = True  # the engine refused the stream and hung up


class VoiceSelectionTest(unittest.TestCase):
    def setUp(self):
        voices = {"aster": {**VOICE, "prompt_lang": "ja"},
                  "birch": {**VOICE, "gpt_weights": "b.ckpt", "sovits_weights": "b.pth"}}
        self.engine = lambda: support.speech_relay("http://localhost", 1, engine=lambda r: GsvApiEngine(r, voices.get)).engine
        self.chat = self.engine()
        self.weights, self.spoken = {}, []

        def send(method, path, body=None):
            if method == "GET":
                url = urlsplit(path)
                self.weights[url.path] = parse_qs(url.query)["weights_path"][0]
                return io.BytesIO(b"{}")
            self.spoken.append((dict(self.weights), json.loads(body)))
            response = io.BytesIO(wav_header(32000) + bytes(8))
            response.getheader = lambda _: "audio/wav"
            response.length = 0
            return response

        self.enterContext(patch.object(HttpStream, "_send", side_effect=send))

    def stream(self, character, utterance, language=None, engine=None):
        engine = engine or (self.chat if utterance else copy.copy(self.chat))
        text = {"en": "Hello.", "ja": "こんにちは。"}.get(language, "你好。")
        request = ClauseRequest(text, "voice", "zh", {}, {"utterance_id": utterance} if utterance else {},
                                0, {}, language, character=character)
        stream = engine.synthesize_clause(request)
        self.addCleanup(stream.close)
        return stream

    def test_english_text_keeps_the_reference_language(self):
        for character, language in (("aster", "ja"), ("birch", "zh")):
            with self.subTest(character=character):
                self.assertTrue(list(self.stream(character, "chat", "en")))
                _, body = self.spoken[-1]
                self.assertEqual((body["text_lang"], body["prompt_lang"]), ("en", language))

    def test_a_preview_cannot_change_weights_during_chat_and_can_be_cancelled(self):
        chat = self.stream("aster", "chat")
        next(chat)
        preview = self.stream("birch", None)
        started = threading.Event()

        def read():
            started.set()
            return list(preview)

        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(read)
            try:
                self.assertTrue(started.wait(2))
                with self.assertRaises(TimeoutError):
                    future.result(0.1)
                preview.close()
                self.assertEqual(future.result(2), [])
                self.assertEqual(self.weights["/set_gpt_weights"], VOICE["gpt_weights"])
            finally:
                chat.close()
        self.assertTrue(list(self.stream("birch", None)))
        self.assertEqual(self.spoken[-1][0]["/set_gpt_weights"], "b.ckpt")

    def test_previews_of_two_characters_with_an_engine_each_take_turns_and_each_sets_its_own_weights(self):
        first, second = self.stream("aster", None, engine=self.engine()), self.stream("birch", None, engine=self.engine())
        next(first)
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(list, second)
            try:
                with self.assertRaises(TimeoutError):
                    future.result(0.1)
                self.assertEqual(self.weights["/set_gpt_weights"], VOICE["gpt_weights"])
            finally:
                first.close()
            self.assertTrue(future.result(2))
        self.assertEqual(self.spoken[-1][0]["/set_gpt_weights"], "b.ckpt")
        self.weights["/set_gpt_weights"] = "its own"  # the service restarted
        self.assertTrue(list(self.stream("birch", None, engine=self.engine())))
        self.assertEqual(self.spoken[-1][0]["/set_gpt_weights"], "b.ckpt")


class GsvApiEngineTest(unittest.TestCase):
    def setUp(self):
        self.service = FakeService()
        thread = serve_in_thread(self.service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.voices = {"aster": dict(VOICE)}
        self.engine = support.speech_relay(f"http://127.0.0.1:{self.service.server_port}/gsv", epoch=1, token="api-token",
                                  engine=lambda relay: GsvApiEngine(relay, self.voices.get)).engine

    def speak(self, character="aster"):
        stream = self.engine.synthesize_clause(ClauseRequest("你好。", "voice_a", "zh", {}, {},
                                                             int(time.time() * 1000) + 60000, {}, character=character))
        try:
            return list(stream)
        finally:
            stream.close()


    def test_each_clause_reads_the_on_screen_character_s_voice(self):
        self.voices["birch"] = {**VOICE, "gpt_weights": "GPT_weights/birch.ckpt", "ref_audio_path": "/data/b.wav"}
        self.speak("aster")
        self.speak("birch")
        *_, switch, spoken = self.service.requests
        self.assertEqual(switch, ("GET", "/gsv/set_gpt_weights", {"weights_path": "GPT_weights/birch.ckpt"}))
        self.assertEqual(spoken[2]["ref_audio_path"], "/data/b.wav")

    def test_the_header_s_rate_and_whole_samples_come_through(self):
        chunks = self.speak()
        self.assertTrue(chunks)
        self.assertTrue(all(isinstance(c, AudioChunk) and c.sample_rate == 32000 and len(c.pcm) % 2 == 0
                            for c in chunks))
        self.assertEqual(b"".join(c.pcm for c in chunks), b"\x01\x00\x02\x00\x03\x00")

    def test_only_whole_mono_16_bit_samples_are_speech(self):
        for body in (wav_header(32000, channels=2), wav_header(32000, bits=8), b"OggS" + wav_header(32000)[4:],
                     wav_header(32000)[:20], wav_header(32000) + bytes(3)):
            with self.subTest(body=body):
                self.service.parts = [body]
                with self.assertRaises(EngineError) as failed:
                    self.speak()
                self.assertEqual(failed.exception.code, "bad_stream")
