"""The Breeze engines against a breeze-server double: her chosen reference clip is the one spoken, a voice the server
forgot is uploaded again, and close() ends a blocked read."""
import copy
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import time
import unittest
import wave

TESTS = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS.parent))

import support  # noqa: E402
from brain.characters import Repository  # noqa: E402
from character_library import Library  # noqa: E402
from voice.references import References  # noqa: E402
from voice.providers.base import AudioChunk, ClauseRequest, EngineError  # noqa: E402
from api.speech import WithToken  # noqa: E402
from voice.providers.breeze_cpp import BreezeApiEngine, BreezeCppEngine  # noqa: E402
from voice.providers.gsv_cpp_proc import GsvCppStatus  # noqa: E402
from voice.providers.local_engine import STREAM_S  # noqa: E402
from voice.providers.local_proc import READY  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import EMPTY_BREEZE, VoiceTuning  # noqa: E402

FIXTURE = TESTS.parents[2] / "protocol" / "character-library" / "fixtures" / "voice-model-package"
TOKEN = "fake-token"


class Ready:
    """A BreezeCppProcesses double, ready at url."""

    def __init__(self, url):
        self.url = url

    def start(self):
        pass

    def stream(self, change):
        pass

    def status(self):
        return GsvCppStatus(READY, None, self.url, TOKEN, None, 1, None)

    def wait_for(self, predicate, timeout):
        return self.status() if predicate(self.status()) else None


def wav(path):
    with wave.open(str(path), "wb") as clip:
        clip.setnchannels(1)
        clip.setsampwidth(2)
        clip.setframerate(24000)
        clip.writeframes(bytes(2 * 24000 * 3))
    return path


class BreezeEngineTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.clip = self.dir / "reference.wav"
        self.clip.write_bytes(b"RIFF-clip")
        self.tuning = VoiceTuning(self.dir)

    def resolver(self, character, package, language):
        return self.clip, "参考文本。"

    def engine(self, server, reference):
        engine = BreezeCppEngine(Ready(server.url), self.tuning, reference)
        self.addCleanup(engine._drop)
        return engine

    def request(self):
        return ClauseRequest("你好。", "voiced", "zh", {}, None, int(time.time() * 1000) + 30_000, {},
                             character="voiced", package="voiced")

    def speak(self, engine):
        stream = engine.synthesize_clause(self.request())
        try:
            chunks = list(stream)
        finally:
            stream.close()
        self.assertTrue(all(chunk.sample_rate == 24000 for chunk in chunks))
        return b"".join(chunk.pcm for chunk in chunks)

    def test_close_ends_a_blocked_read(self):
        server = support.BreezeServer(self, TOKEN, splits=[64, 64])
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

    def test_the_user_s_server_is_sent_the_saved_token_and_her_clip_again_after_a_restart(self):
        server = support.BreezeServer(self, "secret", prefix="/breeze")
        engine = SpeechRelay(server.url, 1, "voice", "zh", token="secret",
                             engine=lambda relay: BreezeApiEngine(relay, self.tuning, self.resolver)).engine
        self.addCleanup(engine._drop)
        self.assertEqual(self.speak(engine), server.pcm)
        server.forget()
        self.assertEqual(self.speak(engine), server.pcm)
        self.assertEqual(server.voices, [("参考文本。", self.clip.read_bytes())] * 2)

    def test_a_test_with_a_token_not_yet_saved_sends_that_token_and_leaves_her_next_line_alone(self):
        server = support.BreezeServer(self, "saved")
        engine = SpeechRelay(server.url, 1, "voice", "zh", token="saved",
                             engine=lambda relay: BreezeApiEngine(relay, self.tuning, self.resolver)).engine
        self.addCleanup(engine._drop)
        self.speak(engine)
        tried = copy.copy(engine)
        tried.endpoint = WithToken(engine.endpoint, "typed")
        with self.assertRaises(EngineError):
            self.speak(tried)
        self.assertEqual(server.requests[-1][2], "Bearer typed")
        stream = engine.synthesize_clause(self.request())
        self.assertIsInstance(next(stream), AudioChunk)
        self.assertEqual(stream._conn.sock.gettimeout(), STREAM_S, "her next line waits as long as any other")
        stream.close()

    def test_a_new_choice_or_clip_is_spoken_from_the_next_clause_on(self):
        library = Library(self.dir / "library")
        library.install(support.pack(FIXTURE, self.dir / "voiced.acchar"))
        references = References(Repository(library.root / "current.json"), self.tuning)
        server = support.BreezeServer(self, TOKEN)
        engine = self.engine(server, references.current)

        def choose(reference_id):
            self.tuning.put_breeze("voiced", {**EMPTY_BREEZE, "reference_id": reference_id})
        self.speak(engine)
        choose("reference-2")
        self.speak(engine)
        added = references.add("voiced", bytes(3 * 48000), "mine", "我自己的参考。", "zh")
        choose(added["id"])
        self.speak(engine)
        references.remove("voiced", added["id"])
        self.speak(engine)
        self.assertEqual([text for text, _ in server.voices],
                         ["这是一段测试用的参考文本。", "这是第二段参考文本。", "我自己的参考。"])
        self.assertEqual([fields["voice_id"] for fields in server.speeches], ["v1", "v2", "v3", "v1"])


if __name__ == "__main__":
    unittest.main()
