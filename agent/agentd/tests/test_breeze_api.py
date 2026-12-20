"""Exercise a user-hosted Breeze server over loopback. Reference uploads are reused across clauses, renewed
after a restart, and retried only once on an unknown voice. A configured startup command can recover an outage."""
import email
import email.policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import shutil
import socket
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import serve_in_thread  # noqa: E402
from voice.providers.base import ClauseRequest, EngineError  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402


class Upstream:
    """An official breeze-server double on a loopback port, under prefix. /health answers health (a JSON object);
    POST /v1/voices registers voice v<n>; POST /v1/audio/speech answers 404 unknown voice_id for an id it does not know,
    else streams PCM in HTTP chunks. forget() drops every id, as a restart does. Record the authorization headers,
    the reference text and audio for each registration, and the voice id of each speech request."""

    def __init__(self, test, prefix="", port=0, pcm=b"\x01\x02" * 32):
        self.prefix, self.pcm = prefix, pcm
        self.health = {"status": "ok", "sample_rate": 24000, "ws_port": 8091}
        self.known, self.auth, self.voices, self.speeches = set(), set(), [], []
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

            def route(self):
                owner.auth.add(self.headers.get("Authorization"))
                return self.path[len(owner.prefix):] if self.path.startswith(owner.prefix) else None

            def do_GET(self):
                if self.route() == "/health":
                    self.answer(200, owner.health)
                else:
                    self.answer(404, {"error": "not found"})

            def do_POST(self):
                route = self.route()
                body = self.rfile.read(int(self.headers["Content-Length"]))
                message = email.message_from_bytes(f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode()
                                                   + body, policy=email.policy.HTTP)
                fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                          for part in message.iter_parts()}
                if route == "/v1/voices":
                    owner.voices.append((fields["ref_text"].decode("utf-8"), fields["ref_audio"]))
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
        serve_in_thread(self.httpd)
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
        self.addCleanup(relay.engine._drop)
        return relay.engine

    def speak(self, engine):
        request = ClauseRequest("你好。", "voice", "zh", {}, None, int(time.time() * 1000) + 30_000, {},
                                character="c", package="c")
        stream = engine.synthesize_clause(request)
        try:
            chunks = list(stream)
        finally:
            stream.close()
        self.assertTrue(all(chunk.sample_rate == 24000 for chunk in chunks))
        return b"".join(chunk.pcm for chunk in chunks)


class UpstreamTest(Case):
    def test_the_saved_token_and_prefix_apply_to_health_registration_and_speech(self):
        server = Upstream(self, prefix="/breeze")
        engine = self.engine(server.url, token="secret")
        self.assertEqual(engine.health(), (True, None))
        server.health["loaded"] = False
        self.assertEqual(engine.health(), (False, "engine_starting"))
        server.health["loaded"] = True
        self.assertEqual(engine.health(), (True, None))
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.auth, {"Bearer secret"})

    def test_clauses_reuse_the_uploaded_voice_and_recover_after_server_restart(self):
        server = Upstream(self)
        engine = self.engine(server.url)
        reference = ("参考。", self.clip.read_bytes())
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.voices, [reference])
        first, second = server.speeches
        self.assertEqual(first, second)
        server.forget()
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.voices, [reference, reference])
        self.assertNotEqual(server.speeches[-1], first)

    def test_a_server_that_keeps_answering_404_fails_the_clause(self):
        server = Upstream(self)
        server.always_404 = True
        with self.assertRaises(EngineError) as caught:
            self.speak(self.engine(server.url))
        self.assertEqual(caught.exception.code, "http_404")
        original, retry = server.speeches
        self.assertNotEqual(original, retry, "a permanent error gets one retry with a fresh voice")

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
        audio = self.speak(engine)
        self.assertEqual(audio, ensurer.server.pcm)
        self.assertEqual((ensurer.requests, len(ensurer.server.speeches)), (1, 1))


if __name__ == "__main__":
    unittest.main()
