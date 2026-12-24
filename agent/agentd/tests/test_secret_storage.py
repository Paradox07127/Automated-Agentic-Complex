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
from daemon.remote_services import earlier_addresses
from infra.urls import same_origin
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
        self.assertEqual(motion.update({"backend": "game"})[0], 200)
        kept = path.read_text(encoding="utf-8")
        self.assertEqual(json.loads(kept)["backend"], "game")
        with patch.object(Path, "read_bytes", side_effect=PermissionError(13, "in use")):
            refused = MotionSettings(self.state, self.store)
            refused_mocap = MocapSettings(self.state, self.store)
        unreadable = (409, {"error": "settings_unreadable"})
        self.assertEqual(refused.update({"backend": "generated", "token": "dummy-private-motion"}), unreadable)
        self.assertEqual(refused_mocap.update({"include_hands": False, "token": "dummy-private-mocap"}), unreadable)
        self.assertEqual(path.read_text(encoding="utf-8"), kept)
        self.assertEqual(sorted(p.name for p in self.state.iterdir()), ["motion-settings.json", "motion-settings.json.unreadable"])
        self.assertFalse(self.store._values)

    def test_a_service_token_goes_only_to_the_origin_it_was_saved_for(self):
        a, b = "http://127.0.0.1:9100", "http://127.0.0.1:9200"
        for name, settings in (("motion", MotionSettings), ("mocap", MocapSettings)):
            with self.subTest(service=name):
                token = lambda url, *earlier: settings(self.state, self.store, url, *earlier).token()  # noqa: E731
                self.assertEqual(settings(self.state, self.store, a).update({"token": "dummy-private"})[0], 200)
                self.assertEqual([token(url) for url in (a, a + "/v2", b, None, a)], ["dummy-private", "dummy-private", None, None, "dummy-private"])
                said = lambda public: (public["token_set"], public["token_elsewhere"])  # noqa: E731
                self.assertEqual([said(settings(self.state, self.store, url).public()) for url in (a, b)], [(True, False), (False, True)])
                with patch.object(Path, "read_bytes", side_effect=PermissionError(13, "in use")):
                    self.assertIsNone(token(b))
                # A token from before they named their address: the one the earlier version last sent it to.
                path = self.state / f"{name}-settings.json"
                stored = json.loads(path.read_text(encoding="utf-8"))
                del stored["token_url"]
                path.write_text(json.dumps(stored), encoding="utf-8")
                self.assertEqual((token(b, a), token(a), token(b)), (None, "dummy-private", None))
                # Removed while the service is at another address.
                self.assertEqual(said(settings(self.state, self.store, b).update({"token": ""})[1]), (False, False))
                self.assertIsNone(token(a))
                self.assertFalse(self.store._values)

    def test_the_addresses_an_earlier_version_kept_are_those_of_its_credentials(self):
        path, now = self.state / "service-endpoints.json", {"motion": "http://127.0.0.1:9100", "llm": None}
        self.assertEqual(earlier_addresses(path, now), now)
        path.write_text(json.dumps({"llm": {"url": "https://llm.example/v1", "ssh_host": ""}}), encoding="utf-8")
        self.assertEqual(earlier_addresses(path, now), {**now, "llm": "https://llm.example/v1"})
        for damaged in ("{", "[]", "null", '{"motion": {}}', '{"motion": "x"}'):  # no credential goes to any address, nor to none
            with self.subTest(damaged=damaged):
                path.write_text(damaged, encoding="utf-8")
                self.assertFalse([kept for kept in earlier_addresses(path, now).values() for at in now.values() if same_origin(kept, at)])

    def test_tts_address_change_discards_the_stored_token(self):
        path = self.state / "tts-token"
        handler = SpeechMixin()
        handler.json = Mock()
        handler.server = SimpleNamespace(tts_credentials={"tts_api": TtsCredential(path, self.store)}, speech=SimpleNamespace(), voice_kind="gsv_api")
        handler._voice_token({"token": "old-service", "service": "tts_api"})
        self.assertEqual(handler.server.speech.token, "old-service")
        self.assert_private("old-service")
        handler.server.tts_credentials["tts_api"].ref.rename(path.with_suffix(".revoked"))
        self.assertIsNone(handler.server.tts_credentials["tts_api"].get())
        self.assertFalse(self.store._values)
        self.assertFalse(path.with_suffix(".revoked").exists())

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
