"""GsvApiEngine against a fake GPT-SoVITS /tts service on 127.0.0.1."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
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


def closed_port():
    with socket.socket() as closed:
        closed.bind(("127.0.0.1", 0))
        return closed.getsockname()[1]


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
    def test_the_tts_body_names_her_voice_and_asks_both_streaming_fields(self):
        self.speak(request(tuning={"model_profile": "turbo", "inference_overrides": {"temperature": 0.7, "top_k": 30}}))
        [(_, path, body)] = self.calls("POST")
        self.assertEqual(path, "/gsv/tts")
        self.assertEqual(body, {"text": "你好。", "text_lang": "zh", "ref_audio_path": "/data/ref/voice_b.wav",
                                "prompt_text": "平静地说完这一句。", "prompt_lang": "zh", "media_type": "wav",
                                "stream": True, "streaming_mode": True, "temperature": 0.7, "top_k": 30})
        self.assertEqual({auth for *_, auth in self.service.requests}, {"Bearer api-token"})

    def test_only_the_set_tuning_goes_out_and_the_service_keeps_its_own_defaults(self):
        self.speak(request(tuning={"inference_overrides": {"sample_steps": 16, "cfg_rate": 1.5}}))
        body = self.calls("POST")[0][2]
        self.assertEqual((body["sample_steps"], body["cfg_rate"]), (16, 1.5))
        self.assertNotIn("temperature", body)
        self.speak(request())
        self.assertFalse({"sample_steps", "cfg_rate", "temperature", "top_k"} & set(self.calls("POST")[-1][2]))

    def test_the_text_language_is_the_clause_s_else_the_reference_s(self):
        self.voices["aster"]["prompt_lang"] = "ja"
        for text_language, expected in (("zh", "zh"), ("ja", "ja"), ("en", "ja"), (None, "ja")):
            with self.subTest(text_language=text_language):
                self.speak(request(text_language=text_language))
                self.assertEqual(self.calls("POST")[-1][2]["text_lang"], expected)

    def test_weights_are_set_once_and_again_only_when_they_change(self):
        self.speak()
        self.speak()
        self.assertEqual(self.calls("GET"), [
            ("GET", "/gsv/set_gpt_weights", {"weights_path": "GPT_weights/voice_b.ckpt"}),
            ("GET", "/gsv/set_sovits_weights", {"weights_path": "SoVITS_weights/voice_b.pth"})])
        self.voices["aster"]["sovits_weights"] = "SoVITS_weights/si_e8.pth"
        self.speak()
        self.assertEqual(self.calls("GET")[2:], [
            ("GET", "/gsv/set_sovits_weights", {"weights_path": "SoVITS_weights/si_e8.pth"})])
        self.assertEqual([m for m, *_ in self.service.requests], ["GET", "GET", "POST", "POST", "GET", "POST"])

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

    def test_weights_are_set_again_after_any_health_check_or_a_failed_tts(self):
        """A service restarted between two lines comes back with its own weights; a check or a failed line may be
        the only sign of it."""
        self.speak()
        for status in (500, None, "ok", "tts"):
            with self.subTest(status=status):
                if status is None:
                    self.engine.endpoint.port = closed_port()
                    self.assertEqual(self.engine.health(), (False, "unreachable"))
                    self.engine.endpoint.port = self.service.server_port
                elif status == "tts":
                    self.service.statuses["/gsv/tts"] = 500
                    with self.assertRaises(EngineError):
                        self.speak()
                    del self.service.statuses["/gsv/tts"]
                elif status == "ok":
                    self.assertEqual(self.engine.health(), (True, None))
                else:
                    self.service.statuses["/gsv/control"] = status
                    self.assertEqual(self.engine.health(), (False, f"http_{status}"))
                    del self.service.statuses["/gsv/control"]
                before = len(self.calls("GET"))
                self.speak()
                self.assertEqual([path for _, path, _ in self.calls("GET")[before:] if "weights" in path],
                                 ["/gsv/set_gpt_weights", "/gsv/set_sovits_weights"])

    def test_a_tts_error_is_its_status(self):
        self.service.statuses["/gsv/tts"] = 400
        with self.assertRaises(EngineError) as failed:
            self.speak()
        self.assertEqual(failed.exception.code, "http_400")

    def test_a_character_without_a_complete_voice_is_no_api_voice(self):
        for record in (None, {**VOICE, "ref_audio_path": ""}, {**VOICE, "gpt_weights": ""}):
            with self.subTest(record=record):
                self.voices["aster"] = record
                with self.assertRaises(EngineError) as failed:
                    self.speak()
                self.assertEqual(failed.exception.code, "no_api_voice")
        with self.assertRaises(EngineError) as failed:
            self.speak(request(character=None))
        self.assertEqual(failed.exception.code, "no_api_voice")
        self.assertEqual(self.service.requests, [])

    def test_an_unreachable_service_is_unreachable(self):
        self.engine = self.engine_at(f"http://127.0.0.1:{closed_port()}")
        with self.assertRaises(EngineError) as failed:
            self.speak()
        self.assertEqual(failed.exception.code, "unreachable")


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

    def test_a_sample_rate_no_one_plays_is_a_bad_stream(self):
        for rate in (0, 1, 7999, 192001):
            with self.subTest(rate=rate):
                self.service.parts = [wav_header(rate), b"\x01\x00"]
                with self.assertRaises(EngineError) as failed:
                    self.speak()
                self.assertEqual(failed.exception.code, "bad_stream")
        self.service.parts = [wav_header(8000), b"\x01\x00"]
        self.assertEqual(self.speak(), [AudioChunk(b"\x01\x00", 8000)])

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

    def test_a_stream_closed_before_it_began_asks_nothing(self):
        stream = self.engine.synthesize_clause(request())
        self.assertFalse(stream.close())
        self.assertEqual(list(stream), [])
        self.assertEqual(self.service.requests, [])

    def test_a_stream_closed_before_it_began_does_not_connect(self):
        listener = socket.socket()
        self.addCleanup(listener.close)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(0.3)
        self.engine = self.engine_at(f"http://127.0.0.1:{listener.getsockname()[1]}")
        stream = self.engine.synthesize_clause(request())
        stream.close()
        self.assertEqual(list(stream), [])
        with self.assertRaises(TimeoutError):
            listener.accept()

    def test_close_hangs_up_a_service_that_ends_its_body_by_closing(self):
        listener = socket.socket()
        self.addCleanup(listener.close)
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        seen = []

        def serve():
            conn, _ = listener.accept()
            with conn:
                conn.settimeout(2)
                asked = b""
                while not asked.endswith(b"}"):  # the /tts request's JSON body ends it
                    asked += conn.recv(65536)
                conn.sendall(b"HTTP/1.0 200 OK\r\nContent-Type: audio/wav\r\n\r\n" + wav_header(32000) + b"\x01\x00")
                try:
                    seen.append(conn.recv(1))
                except TimeoutError:
                    seen.append("open")
        server = threading.Thread(target=serve, daemon=True)
        server.start()
        self.engine = self.engine_at(f"http://127.0.0.1:{listener.getsockname()[1]}")
        self.engine.weights.update(gpt=VOICE["gpt_weights"], sovits=VOICE["sovits_weights"])
        stream = self.engine.synthesize_clause(request())
        self.assertEqual(next(stream), AudioChunk(b"\x01\x00", 32000))
        stream.close()
        server.join(3)
        self.assertEqual(seen, [b""])


class HealthTest(Case):
    def test_control_answering_400_or_200_is_alive(self):
        for status in (400, 200):
            with self.subTest(status=status):
                self.service.statuses["/gsv/control"] = status
                self.assertEqual(self.engine.health(), (True, None))
        self.assertEqual(self.service.requests[-1], ("GET", "/gsv/control", {}, "Bearer api-token"))

    def test_without_control_health_decides(self):
        self.service.statuses["/gsv/control"] = 404
        self.assertEqual(self.engine.health(), (True, None))
        self.assertEqual(self.calls(), [("GET", "/gsv/control", {}), ("GET", "/gsv/health", {})])
        self.service.statuses["/gsv/health"] = 404
        self.assertEqual(self.engine.health(), (False, "http_404"))

    def test_another_status_and_no_service(self):
        self.service.statuses["/gsv/control"] = 401
        self.assertEqual(self.engine.health(), (False, "http_401"))
        self.assertEqual(self.engine_at(f"http://127.0.0.1:{closed_port()}").health(), (False, "unreachable"))


if __name__ == "__main__":
    unittest.main()
