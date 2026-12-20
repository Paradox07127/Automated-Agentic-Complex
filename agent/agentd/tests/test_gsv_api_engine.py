"""GsvApiEngine against a fake GPT-SoVITS /tts service on 127.0.0.1."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import struct
import sys
import threading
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
        self.requests = []  # (method, path, query or body, Authorization)
        self.statuses = {}  # path -> status other than 200
        self.parts = [wav_header(32000), b"\x01\x00\x02", b"\x00\x03\x00"]  # /tts's body, one write each
        self.hold = None  # an Event /tts waits on after its parts
        self.length = None  # a Content-Length /tts declares instead of chunked, then it hangs up after its parts
        super().__init__(("127.0.0.1", 0), _Handler)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def reply(self, status, raw=b"{}"):
        self.send_response(status)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        url = urlsplit(self.path)
        query = {name: values[0] for name, values in parse_qs(url.query).items()}
        self.server.requests.append(("GET", url.path, query, self.headers.get("Authorization")))
        self.reply(self.server.statuses.get(url.path, 200))

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path, body, self.headers.get("Authorization")))
        status = self.server.statuses.get(self.path, 200)
        if status != 200:
            return self.reply(status)
        self.send_response(200)
        self.send_header("Content-Type", "audio/wav")
        if self.server.length is not None:
            self.send_header("Content-Length", str(self.server.length))
            self.end_headers()
            self.wfile.write(b"".join(self.server.parts))
            self.close_connection = True
            return
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            for part in self.server.parts:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                self.wfile.flush()
            if self.server.hold is not None:
                self.server.hold.wait(10)
            self.wfile.write(b"0\r\n\r\n")
        except OSError:
            self.close_connection = True  # the engine refused the stream and hung up


def request(character="aster", text="你好。", tuning=None, text_language=None):
    return ClauseRequest(text, "voice_a", "zh", {}, None, int(time.time() * 1000) + 60000, tuning or {},
                         text_language, character=character)


class Case(unittest.TestCase):
    def setUp(self):
        self.service = FakeService()
        thread = serve_in_thread(self.service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.voices = {"aster": dict(VOICE)}
        self.engine = self.engine_at(f"http://127.0.0.1:{self.service.server_port}/gsv")

    def engine_at(self, url):
        relay = SpeechRelay(url, epoch=1, character="voice_a", language="zh", token="api-token",
                            engine=lambda relay: GsvApiEngine(relay, self.voices.get))
        return relay.engine

    def speak(self, req=None):
        stream = self.engine.synthesize_clause(req or request())
        try:
            return list(stream)
        finally:
            stream.close()

    def calls(self, method=None):
        return [(m, path, sent) for m, path, sent, _ in self.service.requests if method in (None, m)]


class RequestTest(Case):
    def test_only_the_set_tuning_goes_out_and_the_service_keeps_its_own_defaults(self):
        self.speak(request(tuning={"inference_overrides": {"sample_steps": 16, "cfg_rate": 1.5}}))
        body = self.calls("POST")[0][2]
        self.assertEqual((body["sample_steps"], body["cfg_rate"]), (16, 1.5))
        self.assertNotIn("temperature", body)
        self.speak(request())
        self.assertFalse({"sample_steps", "cfg_rate", "temperature", "top_k"} & set(self.calls("POST")[-1][2]))

    def test_each_clause_reads_the_on_screen_character_s_voice(self):
        self.voices["birch"] = {**VOICE, "gpt_weights": "GPT_weights/birch.ckpt", "ref_audio_path": "/data/b.wav"}
        self.speak(request("aster"))
        self.speak(request("birch"))
        self.assertEqual(self.calls("GET")[-1], ("GET", "/gsv/set_gpt_weights", {"weights_path": "GPT_weights/birch.ckpt"}))
        self.assertEqual(self.calls("POST")[-1][2]["ref_audio_path"], "/data/b.wav")

    def test_a_failed_weights_switch_is_the_reason_and_is_tried_again(self):
        self.service.statuses["/gsv/set_gpt_weights"] = 404
        with self.assertRaises(EngineError) as failed:
            self.speak()
        self.assertEqual(failed.exception.code, "http_404")
        self.assertEqual(self.calls("POST"), [])
        del self.service.statuses["/gsv/set_gpt_weights"]
        self.speak()
        self.assertEqual([path for _, path, _ in self.calls("GET")].count("/gsv/set_gpt_weights"), 2)


class AudioTest(Case):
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

    def test_a_body_cut_short_of_its_length_is_a_bad_stream(self):
        self.service.parts = [wav_header(32000), b"\x01\x00" * 500]
        self.service.length = len(wav_header(32000)) + 100000
        with self.assertRaises(EngineError) as failed:
            self.speak()
        self.assertEqual(failed.exception.code, "bad_stream")
        self.service.length = len(wav_header(32000)) + 1000
        self.assertEqual(b"".join(c.pcm for c in self.speak()), b"\x01\x00" * 500)

    def test_close_ends_a_waiting_stream_and_it_yields_no_more(self):
        self.service.hold = hold = threading.Event()
        self.addCleanup(hold.set)
        self.service.parts = [wav_header(32000), b"\x01\x00"]
        stream = self.engine.synthesize_clause(request())
        self.assertEqual(next(stream), AudioChunk(b"\x01\x00", 32000))
        ended = []
        reader = threading.Thread(target=lambda: ended.append(next(stream, "end")), daemon=True)
        reader.start()
        reader.join(0.2)
        self.assertTrue(reader.is_alive())  # blocked on the held stream
        self.assertTrue(stream.close())
        reader.join(2)
        self.assertEqual(ended, ["end"])
        self.assertEqual(next(stream, "end"), "end")


if __name__ == "__main__":
    unittest.main()
