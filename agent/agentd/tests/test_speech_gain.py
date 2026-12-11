"""speech.begin's gain on GET /speech: 语音音量 (config.json voice_volume) times the on-screen character's 响度补偿,
read as each line's begin goes out, whatever engine voices it."""
import http.client
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon import main as daemon_main  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice.providers.base import AudioChunk  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import EMPTY, VoiceTuning  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread  # noqa: E402
import test_c2_writer as writer_helpers  # noqa: E402
import test_speech as speech_helpers  # noqa: E402


class SpeechGainTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.tts = speech_helpers.FakeTTS(segments=1)
        serve_in_thread(self.tts)
        self.addCleanup(self.tts.server_close)
        self.addCleanup(self.tts.shutdown)
        self.server = server = AgentdServer(("127.0.0.1", 0), "hook-token", support.UI)
        thread = serve_in_thread(server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        server.character = "aster"
        server.voice_tuning = VoiceTuning(tmp.name)
        server.bindings = SimpleNamespace(provider=lambda cid: "gsv_remote")
        server.tts_credentials = {"tts": SimpleNamespace(get=lambda: "tts-token")}
        self.engine = None  # None: the lip-sync service's lines, relayed as it sends them

    def start(self):
        """main's voice wiring for the on-screen character on a relay to the fake service, or to self.engine."""
        url = f"http://127.0.0.1:{self.tts.server_port}"
        engine = self.engine

        def provider(args, bindings, cid, epoch, token, muted=False):
            relay = SpeechRelay(None if engine else url, epoch, "voice_a", "zh", token=token,
                                engine=engine and (lambda relay: engine))
            return SimpleNamespace(relay=lambda: relay, ensurer=None, set_muted=lambda muted: None)
        with mock.patch.object(daemon_main, "make_provider", provider):
            daemon_main.use_voice(self.server, SimpleNamespace(tts_url=url), "aster")

    def begin(self):
        """The speech.begin GET /speech serves for one line spoken now."""
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        self.addCleanup(conn.close)
        conn.request("GET", "/speech", headers={"Authorization": f"Bearer {support.UI}"})
        response = conn.getresponse()
        self.assertEqual(json.loads(response.fp.readline())["event"], "stream.hello")
        self.server.speech.speak("line", "你好")
        while True:
            line = json.loads(response.fp.readline())
            if line["event"] == "speech.begin":
                return line

    def test_a_line_s_begin_carries_the_volume_times_her_loudness(self):
        self.server.voice_volume = 0.5
        self.server.voice_tuning.put("aster", {**EMPTY, "loudness_db": 6})
        self.start()
        self.assertEqual(self.begin()["gain"], 0.5 * 10 ** (6 / 20))

    def test_with_nothing_set_the_gain_is_one(self):
        self.start()
        self.assertEqual(self.begin()["gain"], 1.0)

    def test_a_live_volume_change_applies_from_the_next_line(self):
        self.start()
        self.assertEqual(self.begin()["gain"], 1.0)
        config = self.tmp / "config.json"
        config.write_text(json.dumps({"voice_volume": 0.25}), encoding="utf-8")
        self.server.privacy_config = str(config)
        self.assertEqual(support.request(self, "POST", "/settings/changed", {"ui_language": "zh-Hans"}),
                         (200, {"ok": True}))
        self.assertEqual(self.begin()["gain"], 0.25)
        self.server.voice_tuning.put("aster", {**EMPTY, "loudness_db": -12})
        self.assertEqual(self.begin()["gain"], 0.25 * 10 ** (-12 / 20))

    def test_an_engine_that_gives_audio_gets_the_gain_too(self):
        self.engine = writer_helpers.FakeEngine([AudioChunk(writer_helpers.pcm([1] * 480), 48000)])
        self.server.voice_volume = 0.8
        self.start()
        self.assertEqual(self.begin()["gain"], 0.8)


if __name__ == "__main__":
    unittest.main()
