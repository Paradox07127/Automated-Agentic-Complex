"""speech.begin's gain on GET /speech: 语音音量 (config.json voice_volume) times the on-screen character's 响度补偿,
read as each line's begin goes out."""
import http.client
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from daemon import start_voice  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402
from voice.speech import SpeechRelay  # noqa: E402
from voice.tuning import EMPTY, VoiceTuning  # noqa: E402
import support  # noqa: E402
from support import serve_in_thread  # noqa: E402
from test_server import KernelLines  # noqa: E402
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
        support.give_stores(self, server, self.tmp)
        server.character_agent = KernelLines(server)
        thread = serve_in_thread(server)
        self.addCleanup(thread.join, 2)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        server.character = "aster"
        server.voice_tuning = VoiceTuning(tmp.name)
        server.breeze_models = None
        url = f"http://127.0.0.1:{self.tts.server_port}"
        server.bindings = SimpleNamespace(voice_provider="gsv_api", voice_url=url)
        server.tts_credentials = {"tts_api": SimpleNamespace(get=lambda: "tts-token")}

    def start(self):
        """main's voice wiring for the on-screen character on a relay to the fake service."""
        def provider(args, bindings, cid, epoch, token, **kwargs):
            relay = SpeechRelay(bindings.voice_url, epoch, "voice_a", "zh", token=token, engine=speech_helpers.ServiceEngine)
            return SimpleNamespace(relay=lambda: relay, close=lambda: None,
                                   on_speech=lambda kind, attrs: None)
        with mock.patch.object(start_voice, "make_provider", provider):
            start_voice.use_voice(self.server, None, "aster")

    def begin(self):
        """The speech.begin GET /speech serves for one line spoken now."""
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=5)
        self.addCleanup(conn.close)
        conn.request("GET", "/speech", headers={"Authorization": f"Bearer {support.UI}"})
        response = conn.getresponse()
        self.assertEqual(json.loads(response.fp.readline())["event"], "stream.hello")
        support.say_line(self.server.speech, "line", "你好")
        while True:
            line = response.fp.readline()  # blank while nothing is said
            if line.strip() and json.loads(line)["event"] == "speech.begin":
                return json.loads(line)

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


if __name__ == "__main__":
    unittest.main()
