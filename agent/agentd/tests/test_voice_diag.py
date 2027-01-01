"""A saved voice token stays private and goes only to its own service."""
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

AGENTD = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(AGENTD))

from api.speech import SpeechMixin  # noqa: E402
from infra.secrets import MemorySecrets, ModelError
from voice.credential import TtsCredential
from infra.platform import make_private_dir  # noqa: E402
import support  # noqa: E402
from support import assert_private, fetch  # noqa: E402

TOKENS = {"hook_token": "hook-token", "ui_token": "ui-token", "events_token": "events-token"}


class CredentialTest(unittest.TestCase):
    def test_a_failed_secret_retirement_does_not_keep_the_old_relay_token(self):
        handler = SpeechMixin()
        handler.json = Mock()
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        credential = TtsCredential(root / "tts-token", MemorySecrets())
        handler.server = SimpleNamespace(tts_credentials={"tts_api": credential}, speech=SimpleNamespace(),
                                         voice_kind="gsv_api", _voice_lock=threading.Lock())
        for token in ("new-token", ""):
            with self.subTest(token=token):
                credential.put("old-token")
                handler.server.speech.token = "old-token"
                with patch.object(credential.secrets, "delete", side_effect=ModelError("secret_store_unavailable")):
                    handler._voice_token({"token": token, "service": "tts_api"})
                    self.assertEqual(handler.server.speech.token, token or None)
                    self.assertTrue(credential.revoked.exists())
                self.assertEqual(credential.get(), token or None)
                self.assertNotIn(b"old-token", credential.secrets._values.values())
                self.assertFalse(credential.revoked.exists())

    def test_a_key_that_cannot_be_a_header_is_not_kept(self):
        handler = SpeechMixin()
        handler.json = Mock()
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        credential = TtsCredential(root / "tts-token", MemorySecrets())
        credential.put("old-token")
        handler.server = SimpleNamespace(tts_credentials={"tts_api": credential}, speech=SimpleNamespace(token="old-token"),
                                         voice_kind="gsv_api", _voice_lock=threading.Lock())
        handler._voice_token({"token": "sk-中文", "service": "tts_api"})
        handler.json.assert_called_once_with(400, {"error": "invalid_token"})
        self.assertEqual((credential.get(), handler.server.speech.token), ("old-token", "old-token"))


class VoiceSettingsTest(unittest.TestCase):
    def setUp(self):
        from daemon.agentd_server import AgentdServer
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), \
                patch.object(AgentdServer, '_tick_loop'):
            self.server = AgentdServer(("127.0.0.1", 0), **TOKENS)
        self.addCleanup(self.server.server_close)
        self.server.speech = support.speech_relay("http://127.0.0.1/tts", epoch=1, token="old-token", engine=unittest.mock.Mock())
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
