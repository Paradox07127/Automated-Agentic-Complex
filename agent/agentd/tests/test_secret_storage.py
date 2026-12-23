"""Save through the settings handlers, then inspect every file in a fresh state directory."""
import json
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from voice.credential import TtsCredential
from infra.secrets import MemorySecrets
from api.speech import SpeechMixin
from models.model_backends import ModelSettings
from motion.settings import MotionSettings
from mocap.settings import MocapSettings


class CredentialStorageTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        self.store = MemorySecrets()

    def assert_private(self, *values):
        for path in self.state.rglob("*"):
            if path.is_file():
                for value in values:
                    with self.subTest(path=path.name, credential=value):
                        self.assertNotIn(value.encode(), path.read_bytes())

    def test_provider_keys(self):
        settings = ModelSettings(self.state, self.store)
        for provider, extra in (("openai", {}), ("pi_catalog", {"pi_provider": "groq"})):
            key = "dummy-private-" + provider
            settings.save({"provider": provider, "model": "m", **extra})
            settings.save({"provider": provider, "api_key": key, **extra})
            self.assertEqual(settings.connection()[2], key)
        self.assertEqual(ModelSettings(self.state, self.store).connection()[2], "dummy-private-pi_catalog")
        self.assert_private("dummy-private-openai", "dummy-private-pi_catalog")

    def test_oauth_tokens(self):
        auth = ModelSettings(self.state, self.store).auth
        auth.pending = {"id": "profile", "state": "state", "client_id": None, "verifier": "v", "nonce": "n",
                        "redirect": "http://localhost/", "expires": time.time() + 60}
        tokens = {key: "dummy-private-" + key for key in ("access_token", "refresh_token", "id_token")}
        with patch.object(auth, "_token", return_value={**tokens, "expires_in": 3600, "token_type": "Bearer",
                                                       "scope": "chatgpt.tokens.use.direct"}), patch.object(
                auth, "_identity", return_value={"sub": "account", "iss": "issuer", "email": "user@example.com"}):
            self.assertTrue(auth.finish({"state": ["state"], "code": ["code"], "client_id": ["client"]}))
        self.assertEqual(auth.access_token(), tokens["access_token"])
        profile = auth.data["active"]
        auth.data["profiles"][profile]["expires_at"] = 0
        auth._save()
        reopened = ModelSettings(self.state, self.store).auth
        with patch.object(reopened, "_token", return_value={"access_token": "new-dummy-access", "token_type": "bearer",
                                                           "expires_in": 3600}) as refresh:
            self.assertEqual(reopened.access_token(), "new-dummy-access")
        self.assertEqual(refresh.call_args.args[0]["refresh_token"], tokens["refresh_token"])
        self.assert_private(*tokens.values(), "new-dummy-access")
        with patch("httpx.get") as discover, patch("httpx.post") as revoke:
            discover.return_value.json.return_value = {"revocation_endpoint": "https://auth.openai.com/revoke"}
            revoke.return_value.status_code = 200
            self.assertEqual(reopened.logout(profile), {"revoked": True})
        self.assertFalse(self.store._values)
        self.assertFalse(reopened.state()["profiles"][0]["connected"])

    def test_motion_token(self):
        motion = MotionSettings(self.state, self.store)
        key = "dummy-private-motion"
        status, public = motion.update({"backend": "generated", "token": key})
        self.assertEqual((status, public["token_set"], motion.token()), (200, True, key))
        self.assert_private(key)

    def test_motion_settings_past_reading_are_kept_aside_and_ones_that_cannot_be_opened_are_not_written_over(self):
        path = self.state / "motion-settings.json"
        damaged = '{"backend": "generated", "token_ref": "motion-x"'
        path.write_text(damaged, encoding="utf-8")
        motion = MotionSettings(self.state, self.store)
        self.assertEqual((self.state / "motion-settings.json.unreadable").read_text(encoding="utf-8"), damaged)
        self.assertEqual(motion.update({"backend": "generated", "ambient": False})[0], 200)
        kept = path.read_text(encoding="utf-8")
        self.assertEqual(json.loads(kept)["ambient"], False)
        with patch.object(Path, "read_text", side_effect=PermissionError(13, "in use")):
            refused = MotionSettings(self.state, self.store)
            refused_mocap = MocapSettings(self.state, self.store)
        unreadable = (409, {"error": "settings_unreadable"})
        self.assertEqual(refused.update({"backend": "generated", "token": "dummy-private-motion"}), unreadable)
        self.assertEqual(refused_mocap.update({"engine": "instant", "token": "dummy-private-mocap"}), unreadable)
        self.assertFalse(refused.clear_token())
        self.assertFalse(refused_mocap.clear_token())
        self.assertEqual(path.read_text(encoding="utf-8"), kept)
        self.assertEqual(sorted(p.name for p in self.state.iterdir()), ["motion-settings.json", "motion-settings.json.unreadable"])
        self.assertFalse(self.store._values)

    def test_a_service_token_goes_only_to_its_endpoint_and_one_moved_while_its_settings_cannot_be_opened_waits(self):
        from daemon.main import clear_moved_credentials
        endpoints = self.state / "service-endpoints.json"
        a = {"url": "http://127.0.0.1:9100", "ssh_host": "gpu"}
        b = {**a, "ssh_host": "gpu2"}
        for name, settings, body in (("motion", MotionSettings, {"backend": "generated"}), ("mocap", MocapSettings, {})):
            with self.subTest(service=name):
                key = f"dummy-private-{name}"
                saved = settings(self.state, self.store)
                self.assertEqual(saved.update({**body, "token": key})[0], 200)
                clear_moved_credentials(self.state, {name: (a, saved.clear_token)})
                # The same endpoint: the token stays and goes out.
                same = settings(self.state, self.store)
                with self.assertNoLogs("daemon.main"):
                    clear_moved_credentials(self.state, {name: (a, same.clear_token)})
                self.assertEqual(same.token(), key)
                # Moved while the settings file cannot be opened: the token is neither sent nor deleted.
                with patch.object(Path, "read_text", side_effect=PermissionError(13, "in use")):
                    refused = settings(self.state, self.store)
                with self.assertLogs("daemon.main"):
                    clear_moved_credentials(self.state, {name: (b, refused.clear_token)})
                self.assertIsNone(refused.token())
                self.assertEqual(settings(self.state, self.store).token(), key)
                self.assertEqual(json.loads(endpoints.read_text(encoding="utf-8"))[name], a)
                # The next start reads it: the move is seen and the token cleared.
                opened = settings(self.state, self.store)
                with self.assertLogs("daemon.main") as logs:
                    clear_moved_credentials(self.state, {name: (b, opened.clear_token)})
                self.assertEqual(logs.output, [f"WARNING:daemon.main:{name} endpoint changed; credential cleared"])
                self.assertIsNone(opened.token())
                self.assertIsNone(settings(self.state, self.store).token())
                self.assertEqual(json.loads(endpoints.read_text(encoding="utf-8"))[name], b)
        self.assertFalse(self.store._values)

    def test_tts_token(self):
        handler = SpeechMixin()
        handler.json = Mock()
        handler.server = SimpleNamespace(tts_credentials={"tts": TtsCredential(self.state / "tts-token", self.store)}, speech=SimpleNamespace(), voice_kind="gsv_remote")
        key = "dummy-private-tts"
        handler._voice_token({"token": key})
        handler.json.assert_called_once_with(200, {"ok": True})
        self.assertEqual(handler.server.speech.token, key)
        self.assert_private(key)

    def test_tts_address_change_discards_the_stored_token(self):
        path = self.state / "tts-token"
        handler = SpeechMixin()
        handler.json = Mock()
        handler.server = SimpleNamespace(tts_credentials={"tts": TtsCredential(path, self.store)}, speech=SimpleNamespace(), voice_kind="gsv_remote")
        handler._voice_token({"token": "old-service"})
        handler.server.tts_credentials["tts"].ref.rename(path.with_suffix(".revoked"))
        self.assertIsNone(handler.server.tts_credentials["tts"].get())
        self.assertFalse(self.store._values)
        self.assertFalse(path.with_suffix(".revoked").exists())

    def test_provider_store_failure_reaches_settings(self):
        from api.settings import SettingsMixin
        from infra.secrets import ModelError
        handler = SettingsMixin()
        handler.json = Mock()
        models = ModelSettings(self.state, self.store)
        models.secrets = Mock()
        models.secrets.put.side_effect = ModelError("secret_store_unavailable")
        handler.server = SimpleNamespace(models=models, character_agent=None)
        handler.path = "/model/settings"
        handler._models_post({"provider": "openai", "api_key": "dummy-private-failed"})
        handler.json.assert_called_once_with(400, {"error": "secret_store_unavailable"})
        self.assert_private("dummy-private-failed")

    def test_failed_delete_after_the_commit_leaves_only_an_unreferenced_entry(self):
        from infra.secrets import ModelError
        settings = ModelSettings(self.state, self.store)
        settings.save({"provider": "openai", "api_key": "dummy-private-key"})
        motion = MotionSettings(self.state, self.store)
        service = {"backend": "generated"}
        motion.update({**service, "token": "dummy-private-motion"})
        stored = dict(self.store._values)
        with patch.object(self.store, "delete", side_effect=ModelError("secret_store_unavailable")), \
                self.assertLogs("infra.secrets", "WARNING"):
            settings.save({"provider": "openai", "clear_key": True})
            motion.update({**service, "token": ""})
        self.assertEqual(self.store._values, stored)
        for saved in (settings, ModelSettings(self.state, self.store)):
            with self.assertRaisesRegex(ModelError, "sign_in_required"):
                saved.connection()
        self.assertIsNone(motion.token())
        self.assertIsNone(MotionSettings(self.state, self.store).token())

    def test_a_failed_commit_keeps_the_old_credential(self):
        from infra.secrets import ModelError, setting_secret
        self.store.put("key-old", b"dummy-private-old")
        for error in (ModelError("settings_write_failed"), TypeError("bad field")):
            with self.subTest(error=type(error).__name__):
                self.store._values = {"key-old": b"dummy-private-old"}
                with self.assertRaises(type(error)):
                    with setting_secret(self.store, "key-old", "key-", b"dummy-private-new"):
                        raise error
                self.assertEqual(self.store._values, {"key-old": b"dummy-private-old"})
