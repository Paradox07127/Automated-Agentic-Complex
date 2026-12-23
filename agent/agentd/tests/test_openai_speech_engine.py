"""OpenAiSpeechEngine against a fake OpenAI-compatible speech service on 127.0.0.1."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from voice.providers.openai_speech import OpenAiSpeechEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from support import serve_in_thread  # noqa: E402

VOICE = {"model": "kokoro", "voice": "zf_xiaoxiao"}


class FakeService(ThreadingHTTPServer):
    def __init__(self):
        self.requests = []  # (method, path, body, Authorization)
        self.parts = [b"\x01\x00\x02", b"\x00\x03\x00"]  # the speech body, one write each
        self.hold = None  # an Event the speech reply waits on after its parts
        self.kind = "audio/pcm"  # the speech reply's Content-Type
        super().__init__(("127.0.0.1", 0), _Handler)


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def do_GET(self):
        self.server.requests.append(("GET", self.path, None, self.headers.get("Authorization")))
        self.send_response(200)
        self.send_header("Content-Length", "11")
        self.end_headers()
        self.wfile.write(b'{"data":[]}')

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(("POST", self.path, body, self.headers.get("Authorization")))
        self.send_response(200)
        self.send_header("Content-Type", self.server.kind)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for part in self.server.parts:
            self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
            self.wfile.flush()
        if self.server.hold is not None:
            self.server.hold.wait(10)
        self.wfile.write(b"0\r\n\r\n")


def request():
    return ClauseRequest("你好。", "voice_a", "zh", {}, None, int(time.time() * 1000) + 60000,
                         {"inference_overrides": {"temperature": 0.7}}, character="aster")


class SpeechTest(unittest.TestCase):
    def setUp(self):
        self.service = FakeService()
        thread = serve_in_thread(self.service)
        self.addCleanup(thread.join, 2)
        self.addCleanup(self.service.server_close)
        self.addCleanup(self.service.shutdown)
        self.engine = SpeechRelay(f"http://127.0.0.1:{self.service.server_port}/kokoro", epoch=1, character="voice_a",
                                  language="zh", token="openai-token",
                                  engine=lambda relay: OpenAiSpeechEngine(relay, {"aster": VOICE}.get)).engine

    def speak(self):
        stream = self.engine.synthesize_clause(request())
        try:
            return list(stream)
        finally:
            stream.close()

    def test_the_request_names_her_model_and_voice_and_asks_streamed_pcm(self):
        self.speak()
        self.assertEqual(self.service.requests, [("POST", "/kokoro/v1/audio/speech", {
            "model": "kokoro", "input": "你好。", "voice": "zf_xiaoxiao", "response_format": "pcm", "stream": True},
            "Bearer openai-token")])

    def test_the_pcm_comes_through_at_24_khz_in_whole_samples(self):
        chunks = self.speak()
        self.assertTrue(all(isinstance(c, AudioChunk) and c.sample_rate == 24000 and len(c.pcm) % 2 == 0
                            for c in chunks))
        self.assertEqual(b"".join(c.pcm for c in chunks), b"\x01\x00\x02\x00\x03\x00")

    def test_a_page_or_json_in_place_of_audio_is_a_bad_stream(self):
        for kind in ("text/html; charset=utf-8", "application/json"):
            with self.subTest(kind=kind):
                self.service.kind = kind
                with self.assertRaises(EngineError) as failed:
                    self.speak()
                self.assertEqual(failed.exception.code, "bad_stream")
        self.service.kind = "application/octet-stream"
        self.assertEqual(b"".join(c.pcm for c in self.speak()), b"\x01\x00\x02\x00\x03\x00")

    def test_close_ends_a_waiting_stream_and_it_yields_no_more(self):
        self.service.hold = hold = threading.Event()
        self.addCleanup(hold.set)
        self.service.parts = [b"\x01\x00"]
        stream = self.engine.synthesize_clause(request())
        self.assertEqual(next(stream), AudioChunk(b"\x01\x00", 24000))
        ended = []
        reader = threading.Thread(target=lambda: ended.append(next(stream, "end")), daemon=True)
        reader.start()
        reader.join(0.2)
        self.assertTrue(reader.is_alive())
        self.assertTrue(stream.close())
        reader.join(2)
        self.assertEqual(ended, ["end"])
        self.assertEqual(next(stream, "end"), "end")


if __name__ == "__main__":
    unittest.main()
