"""A Breeze server the user runs, as breeze_api: against a double of the official breeze-server (its /health without
"loaded", no token of its own, voice ids kept in memory only), each clause registers the reference once, speaks with
its id, registers again after the server forgot it, and asks the relay's ensurer once when the server is down."""
import email
import email.policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402


class Upstream:
    """An official breeze-server double on a loopback port, under prefix. /health answers health (a JSON object);
    POST /v1/voices registers voice v<n>; POST /v1/audio/speech answers 404 unknown voice_id for an id it does not know,
    else streams pcm in HTTP chunks. forget() drops every id, as a restart does. requests lists each (method, path,
    Authorization header); voices each registration's ref_text; speeches each speech request's voice_id."""

    def __init__(self, test, prefix="", port=0, pcm=b"\x01\x02" * 32):
        self.prefix, self.pcm = prefix, pcm
        self.health = {"status": "ok", "sample_rate": 24000, "ws_port": 8091}
        self.known, self.requests, self.voices, self.speeches = set(), [], [], []
        self.always_404 = False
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
                owner.requests.append((method, self.path, self.headers.get("Authorization")))
                return self.path[len(owner.prefix):] if self.path.startswith(owner.prefix) else None

            def do_GET(self):
                if self.route("GET") == "/health":
                    self.answer(200, owner.health)
                else:
                    self.answer(404, {"error": "not found"})

            def do_POST(self):
                route = self.route("POST")
                body = self.rfile.read(int(self.headers["Content-Length"]))
                message = email.message_from_bytes(f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode()
                                                   + body, policy=email.policy.HTTP)
                fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                          for part in message.iter_parts()}
                if route == "/v1/voices":
                    owner.voices.append(fields["ref_text"].decode("utf-8"))
                    voice = f"v{len(owner.voices)}"
                    owner.known.add(voice)
                    return self.answer(200, {"id": voice})
                if route != "/v1/audio/speech":
                    return self.answer(404, {"error": "not found"})
                voice = fields["voice_id"].decode("utf-8")
                owner.speeches.append(voice)
                if owner.always_404 or voice not in owner.known:
                    return self.answer(404, {"error": "unknown voice_id"})
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                self.wfile.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(owner.pcm), owner.pcm))

        self.httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.httpd.handle_error = lambda request, address: None
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}{prefix}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        test.addCleanup(self.httpd.server_close)
        test.addCleanup(self.httpd.shutdown)

    def forget(self):
        self.known.clear()


class StartsUpstream:
    """A ServiceEnsurer double: request() starts an Upstream on port, as an ensure script starts the server."""

    def __init__(self, test, port):
        self.test, self.port, self.requests, self.server = test, port, 0, None
        self.on_change = None

    def request(self):
        self.requests += 1
        self.server = Upstream(self.test, port=self.port)

    def wait_ready(self, timeout):
        return self.server is not None


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.clip = self.dir / "reference.wav"
        self.clip.write_bytes(b"RIFF-clip")
        self.tuning = VoiceTuning(self.dir)

    def engine(self, url, token=None, ensurer=None):
        relay = SpeechRelay(url, 1, "voice", "zh", token=token, ensurer=ensurer,
                            engine=lambda relay: BreezeApiEngine(relay, self.tuning,
                                                                 lambda character, package, language: (self.clip, "参考。")))
        self.addCleanup(relay.engine.close)
        return relay.engine

    def speak(self, engine):
        request = ClauseRequest("你好。", "voice", "zh", {}, None, int(time.time() * 1000) + 30_000, {},
                                character="c", package="c")
        stream = engine.synthesize_clause(request)
        try:
            chunks = list(stream)
        finally:
            stream.close()
        self.assertTrue(all(isinstance(chunk, AudioChunk) and chunk.sample_rate == 24000 for chunk in chunks))
        return b"".join(chunk.pcm for chunk in chunks)


class UpstreamTest(Case):
    def test_health_without_loaded_is_ready_and_loaded_false_is_not(self):
        server = Upstream(self)
        engine = self.engine(server.url)
        self.assertEqual(engine.health(), (True, None))
        server.health["loaded"] = False
        self.assertEqual(engine.health(), (False, "engine_starting"))
        server.health["loaded"] = True
        self.assertEqual(engine.health(), (True, None))

    def test_the_reference_is_registered_once_and_its_id_speaks_each_clause(self):
        server = Upstream(self)
        engine = self.engine(server.url)
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual((server.voices, server.speeches), (["参考。"], ["v1", "v1"]))

    def test_a_forgotten_voice_is_registered_again_and_the_clause_spoken(self):
        server = Upstream(self)
        engine = self.engine(server.url)
        self.speak(engine)
        server.forget()  # the server restarted
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual((server.voices, server.speeches), (["参考。", "参考。"], ["v1", "v1", "v2"]))

    def test_a_server_that_keeps_answering_404_fails_the_clause(self):
        server = Upstream(self)
        server.always_404 = True
        with self.assertRaises(EngineError) as caught:
            self.speak(self.engine(server.url))
        self.assertEqual(caught.exception.code, "http_404")
        self.assertEqual(server.speeches, ["v1", "v2"], "registered again once, then failed")

    def test_the_saved_token_and_the_path_prefix_reach_the_server(self):
        server = Upstream(self, prefix="/breeze")
        engine = self.engine(server.url, token="secret")
        self.assertEqual(engine.health(), (True, None))
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.requests, [("GET", "/breeze/health", "Bearer secret"),
                                           ("POST", "/breeze/v1/voices", "Bearer secret"),
                                           ("POST", "/breeze/v1/audio/speech", "Bearer secret")])

    def test_an_unreachable_server_is_unreachable(self):
        engine = self.engine(f"http://127.0.0.1:{free_port()}")
        self.assertEqual(engine.health(), (False, "unreachable"))
        with self.assertRaises(EngineError) as caught:
            self.speak(engine)
        self.assertEqual(caught.exception.code, "unreachable")

    def test_an_unreachable_server_asks_the_ensurer_once_and_the_clause_is_tried_again(self):
        port = free_port()
        ensurer = StartsUpstream(self, port)
        engine = self.engine(f"http://127.0.0.1:{port}", ensurer=ensurer)
        self.assertEqual(self.speak(engine), b"\x01\x02" * 32)
        self.assertEqual((ensurer.requests, ensurer.server.speeches), (1, ["v1"]))


if __name__ == "__main__":
    unittest.main()
