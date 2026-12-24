"""A saved voice token stays private and goes only to its own service."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from daemon.agentd_server import AgentdServer  # noqa: E402
from infra.secrets import MemorySecrets
from voice.credential import TtsCredential
from voice.speech import SpeechRelay  # noqa: E402
from infra.platform import make_private_dir  # noqa: E402
from support import assert_private, fetch  # noqa: E402

TOKENS = {"hook_token": "hook-token", "ui_token": "ui-token", "events_token": "events-token"}


class VoiceSettingsTest(unittest.TestCase):
    def setUp(self):
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), \
                patch.object(AgentdServer, '_tick_loop'):
            self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.addCleanup(self.server.server_close)
        self.server.speech = SpeechRelay("http://127.0.0.1/tts", epoch=1, character="voice_a", language="zh",
                                         token="old-token", engine=unittest.mock.Mock())
        self.server.voice_kind = "gsv_api"
        self.server.tts_credentials = {service: TtsCredential(Path(self.enterContext(tempfile.TemporaryDirectory()))
                                                              / f"{service}-token", MemorySecrets())
                                       for service in ("tts_api", "tts_openai", "tts_breeze")}

    def test_voice_token_is_private_and_replaces_relay_token(self):
        relay = self.server.speech
        with tempfile.TemporaryDirectory() as tmp:
            make_private_dir(tmp)  # as agentd makes its state directory
            credential = self.server.tts_credentials["tts_api"] = TtsCredential(Path(tmp) / "tts-token", MemorySecrets())
            credential.put("old-token")
            self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "new-token", "service": "tts_api"}),
                             (200, {"ok": True}))
            self.assertEqual(credential.get(), "new-token")
            assert_private(self, credential.ref)
            self.assertEqual(relay.token, "new-token")
            self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "", "service": "tts_api"}), (200, {"ok": True}))
            self.assertEqual((credential.get(), credential.saved(), credential.secrets._values, relay.token), (None, False, {}, None))

    def test_each_interface_keeps_its_own_token_and_the_running_one_takes_its_own(self):
        relay, credentials = self.server.speech, self.server.tts_credentials
        self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "openai-token", "service": "tts_openai"}),
                         (200, {"ok": True}))
        self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "breeze-token", "service": "tts_breeze"}),
                         (200, {"ok": True}))
        self.assertEqual([credentials[s].get() for s in ("tts_api", "tts_openai", "tts_breeze")],
                         [None, "openai-token", "breeze-token"])
        self.assertEqual(relay.token, "old-token", "the running relay speaks to the GPT-SoVITS service")
        self.server.voice_kind = "openai_speech"
        self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "next-openai", "service": "tts_openai"}),
                         (200, {"ok": True}))
        self.assertEqual((credentials["tts_openai"].get(), relay.token), ("next-openai", "next-openai"))
        self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "api-token", "service": "tts_api"}), (200, {"ok": True}))
        self.assertEqual((credentials["tts_api"].get(), relay.token), ("api-token", "next-openai"))
        self.server.voice_kind = "breeze_api"
        self.assertEqual(fetch(self.server, "POST", "/voice/token", {"token": "next-breeze", "service": "tts_breeze"}),
                         (200, {"ok": True}))
        self.assertEqual((credentials["tts_breeze"].get(), relay.token), ("next-breeze", "next-breeze"))



if __name__ == "__main__":
    unittest.main()
