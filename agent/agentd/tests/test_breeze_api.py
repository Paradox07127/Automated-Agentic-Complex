"""Exercise a user-hosted Breeze server over loopback. Reference uploads are reused across clauses, renewed
after a restart, and retried only once on an unknown voice. A configured startup command can recover an outage."""
from pathlib import Path
import shutil
import socket
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import BreezeServer  # noqa: E402
from voice.providers.base import ClauseRequest, EngineError  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import VoiceTuning  # noqa: E402


class StartsUpstream:
    """A ServiceEnsurer double: request() starts a BreezeServer on port, as an ensure script starts the server."""

    def __init__(self, test, port):
        self.test, self.port, self.requests, self.server = test, port, 0, None
        self.on_change = None

    def request(self):
        self.requests += 1
        self.server = BreezeServer(self.test, port=self.port)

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
        server = BreezeServer(self, "secret", prefix="/breeze")
        del server.health["loaded"]  # an official release's /health says nothing of it
        engine = self.engine(server.url, token="secret")
        self.assertEqual(engine.health(), (True, None))
        server.health["loaded"] = False
        self.assertEqual(engine.health(), (False, "engine_starting"))
        server.health["loaded"] = True
        self.assertEqual(engine.health(), (True, None))
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual({header for _, _, header in server.requests}, {"Bearer secret"})

    def test_clauses_reuse_the_uploaded_voice_and_recover_after_server_restart(self):
        server = BreezeServer(self)
        engine = self.engine(server.url)
        reference = ("参考。", self.clip.read_bytes())
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.voices, [reference])
        first, second = (fields["voice_id"] for fields in server.speeches)
        self.assertEqual(first, second)
        server.forget()
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.voices, [reference, reference])
        self.assertNotEqual(server.speeches[-1]["voice_id"], first)

    def test_a_server_that_keeps_answering_404_fails_the_clause(self):
        server = BreezeServer(self)
        server.always_404 = True
        with self.assertRaises(EngineError) as caught:
            self.speak(self.engine(server.url))
        self.assertEqual(caught.exception.code, "http_404")
        original, retry = (fields["voice_id"] for fields in server.speeches)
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
