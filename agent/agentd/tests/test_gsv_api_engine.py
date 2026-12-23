"""GsvApiEngine against a fake GPT-SoVITS /tts service on 127.0.0.1."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import struct
import sys
import time
import unittest
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from voice.providers.gsv_api import GsvApiEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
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


class GsvApiEngineTest(unittest.TestCase):
    def setUp(self):
        self.service = FakeService()
        thread = serve_in_thread(self.service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.voices = {"aster": dict(VOICE)}
        self.engine = SpeechRelay(f"http://127.0.0.1:{self.service.server_port}/gsv", epoch=1, character="voice_a",
                                  language="zh", token="api-token",
                                  engine=lambda relay: GsvApiEngine(relay, self.voices.get)).engine

    def speak(self, character="aster"):
        stream = self.engine.synthesize_clause(ClauseRequest("你好。", "voice_a", "zh", {}, None,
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

    def test_a_header_that_is_not_mono_16_bit_pcm_is_a_bad_stream(self):
        for header in (wav_header(32000, channels=2), wav_header(32000, bits=8), b"OggS" + wav_header(32000)[4:],
                       wav_header(32000)[:20]):
            with self.subTest(header=header):
                self.service.parts = [header]
                with self.assertRaises(EngineError) as failed:
                    self.speak()
                self.assertEqual(failed.exception.code, "bad_stream")


if __name__ == "__main__":
    unittest.main()
