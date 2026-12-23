"""Protocol tests use fake HTTP/SSE and RSA keys; never use a real account or paid inference."""
import contextlib
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlparse

import httpx
import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.secrets import MemorySecrets, ModelError
from fsutil import atomic_write_json
from models.model_auth import ChatGPTAuth, ISSUER, read_json
from models.model_backends import ModelSettings, served_window
from daemon.agentd_server import AgentdServer
from support import assert_private, link_file, needs_modes, serve_in_thread


class CredentialFileTests(unittest.TestCase):
    def test_json_credentials_refuse_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "target.json"
            atomic_write_json(target, {"access_token": "private"})
            link = Path(directory) / "linked.json"
            link_file(self, link, target)
            with self.assertRaisesRegex(ModelError, "credential_permissions"):
                read_json(link, {})

    @needs_modes
    def test_json_credentials_refuse_foreign_owners(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "target.json"
            atomic_write_json(target, {"access_token": "private"})
            with patch("infra.tokens.os.getuid", return_value=os.getuid() + 1):
                with self.assertRaisesRegex(ModelError, "credential_permissions"):
                    read_json(target, {})

    def test_missing_json_credentials_are_the_default(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertEqual(read_json(Path(directory) / "missing.json", {}), {})

    def test_refresh_lock_refuses_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "other"
            target.write_text("keep me", encoding="utf-8")
            lock = Path(directory) / "chatgpt-auth.json.lock"
            link_file(self, lock, target)
            auth = ChatGPTAuth(directory, MemorySecrets())
            self.assertEqual(auth.state()["error"], "credential_permissions")
            with self.assertRaisesRegex(ModelError, "credential_permissions"):
                auth.select("missing")
            self.assertEqual(target.read_text(encoding="utf-8"), "keep me")

    @needs_modes
    def test_unreadable_chatgpt_auth_file_leaves_model_settings_usable(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "chatgpt-auth.json"
            atomic_write_json(path, {"host_id": "urn:uuid:x", "active": None, "profiles": {}})
            path.chmod(0o644)
            settings = ModelSettings(directory, MemorySecrets())
            self.assertEqual(settings.public()["chatgpt"]["error"], "credential_permissions")
            self.assertEqual(path.stat().st_mode & 0o777, 0o644)


class ModelsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = ModelSettings(self.tmp.name, MemorySecrets())
        self.addCleanup(self.settings.auth.cancel)

    def config(self, provider="openai", **values):
        return self.settings.save({"provider": provider, "model": "test-model", "api_key": "secret-key", **values})

    def test_a_moved_llm_endpoint_clears_only_the_compatible_key(self):
        from daemon.main import clear_moved_credentials
        tunnel = {"url": "http://127.0.0.1:11434/v1", "ssh_host": "gpu"}
        other_host = {**tunnel, "ssh_host": "gpu2"}
        direct = {"url": "https://llm.example/v1", "ssh_host": ""}
        off = {"url": "", "ssh_host": ""}
        endpoints = Path(self.tmp.name) / "service-endpoints.json"
        clear = lambda: self.settings.clear_key("compatible")  # noqa: E731
        # (endpoint at the last start or None for a first start, endpoint now, whether the key stays)
        for last, now, kept in ((None, tunnel, True), (tunnel, tunnel, True), (tunnel, other_host, False),
                                (tunnel, direct, False), (tunnel, off, False)):
            with self.subTest(last=last, now=now):
                endpoints.unlink(missing_ok=True)
                self.config("compatible", api_key="compatible-key")
                self.config("openai")
                ref = self.settings.data["backends"]["compatible"]["key_refs"]["compatible"]
                if last is not None:
                    clear_moved_credentials(self.tmp.name, {"llm": (last, clear)})
                with self.assertNoLogs("daemon.main") if kept else self.assertLogs("daemon.main") as logs:
                    clear_moved_credentials(self.tmp.name, {"llm": (now, clear)})
                loaded = ModelSettings(self.tmp.name, self.settings.secrets)
                self.assertEqual(loaded.public()["backends"]["compatible"]["has_key"], kept)
                self.assertEqual(self.settings.secrets.get(ref) is not None, kept)
                provider, _, key = loaded.connection()
                self.assertEqual((provider, key), ("openai", "secret-key"))
                if not kept:
                    self.assertEqual(logs.output, ["WARNING:daemon.main:llm endpoint changed; credential cleared"])
                self.assertEqual(json.loads(endpoints.read_text(encoding="utf-8"))["llm"], now)

    def test_an_llm_endpoint_moved_while_the_settings_do_not_read_keeps_its_key_from_the_new_host(self):
        from daemon.main import clear_moved_credentials
        url = "http://127.0.0.1:11434/v1"
        a, b = {"url": url, "ssh_host": "gpu"}, {"url": url, "ssh_host": "gpu2"}
        endpoints = Path(self.tmp.name) / "service-endpoints.json"

        def start(endpoint):
            settings = ModelSettings(self.tmp.name, self.settings.secrets, llm_url=url)
            self.addCleanup(settings.auth.cancel)
            clear_moved_credentials(self.tmp.name, {"llm": (endpoint, lambda: settings.clear_key("compatible"))})
            return settings
        start(a).save({"provider": "compatible", "model": "m", "api_key": "compatible-key"})
        written = self.settings.path.read_bytes()
        with self.assertNoLogs("daemon.main"):
            self.assertEqual(start(a).connection()[2], "compatible-key")
        atomic_write_json(self.settings.path, [1, 2])
        with self.assertLogs("daemon.main"):
            unread = start(b)
        self.assertEqual(json.loads(endpoints.read_text(encoding="utf-8"))["llm"], a)
        self.assertTrue(self.settings.secrets._values)
        self.assertNotIn("key_cleared", unread.public())  # no key is known while the file does not read
        # The file reads again later in the run: the key is kept but not sent to the new host, and the page says so.
        self.settings.path.write_bytes(written)
        self.assertEqual(unread.connection()[0::2], ("compatible", ""))
        self.assertFalse(unread.public()["backends"]["compatible"]["has_key"])
        self.assertTrue(unread.public()["key_cleared"])
        self.assertTrue(self.settings.secrets._values)
        # The next start reads it and clears the key.
        with self.assertLogs("daemon.main") as logs:
            start(b)
        self.assertEqual(logs.output, ["WARNING:daemon.main:llm endpoint changed; credential cleared"])
        self.assertFalse(self.settings.secrets._values)
        self.assertEqual(json.loads(endpoints.read_text(encoding="utf-8"))["llm"], b)
        # A key the user saves in a run that withholds the old one goes out.
        unread.save({"provider": "compatible", "api_key": "new-host-key"})
        self.assertEqual(unread.connection()[2], "new-host-key")
        self.assertNotIn("key_cleared", unread.public())

    def test_the_page_reads_that_a_moved_address_cleared_the_key_until_one_is_saved(self):
        from daemon.main import clear_moved_credentials
        a = {"url": "http://127.0.0.1:11434/v1", "ssh_host": "gpu"}
        b = {**a, "ssh_host": "gpu2"}
        clear = lambda: self.settings.clear_key("compatible")  # noqa: E731
        clear_moved_credentials(self.tmp.name, {"llm": (a, clear)})  # the first start only records it
        with self.assertLogs("daemon.main"):
            clear_moved_credentials(self.tmp.name, {"llm": (b, clear)})
        self.assertNotIn("key_cleared", self.settings.public())  # no key was saved to clear
        self.config("compatible", api_key="compatible-key")
        clear_moved_credentials(self.tmp.name, {"llm": (b, clear)})
        self.assertNotIn("key_cleared", self.settings.public())  # the same address keeps it
        with self.assertLogs("daemon.main"):
            clear_moved_credentials(self.tmp.name, {"llm": (a, clear)})
        public = self.settings.public()
        self.assertEqual((public["key_cleared"], public["backends"]["compatible"]["has_key"]), (True, False))
        self.config("openai")  # another provider's key leaves the note
        self.assertTrue(self.settings.public()["key_cleared"])
        saved = self.settings.save({"provider": "compatible", "api_key": "new-key"})
        self.assertFalse(saved["key_cleared"])  # this save itself dropped no key
        self.assertNotIn("key_cleared", self.settings.public())

    def test_a_key_saved_in_a_run_that_withheld_the_moved_one_stays_for_the_next_start(self):
        from daemon.main import clear_moved_credentials, record_endpoint
        url = "http://127.0.0.1:11434/v1"
        a, b = {"url": url, "ssh_host": "gpu"}, {"url": url, "ssh_host": "gpu2"}

        def start(endpoint):
            settings = ModelSettings(self.tmp.name, self.settings.secrets, llm_url=url)
            self.addCleanup(settings.auth.cancel)
            clear_moved_credentials(self.tmp.name, {"llm": (endpoint, lambda: settings.clear_key("compatible"))})
            settings.key_saved = lambda: record_endpoint(self.tmp.name, "llm", endpoint)  # as daemon.main wires it
            return settings
        start(a).save({"provider": "compatible", "model": "m", "api_key": "compatible-key"})
        atomic_write_json(self.settings.path, [1, 2])
        with self.assertLogs("daemon.main"):
            unread = start(b)
        unread.save({"provider": "compatible", "model": "m", "api_key": "new-host-key"})
        with self.assertNoLogs("daemon.main"):
            self.assertEqual(start(b).connection()[2], "new-host-key")

    def test_credentials_private_atomic_and_not_returned(self):
        self.config()
        assert_private(self, self.settings.path)
        public = json.dumps(self.settings.public())
        self.assertNotIn("secret-key", public)
        self.assertNotIn("access_token", public)
        self.assertTrue(self.settings.public()["backends"]["openai"]["has_key"])
        loaded = ModelSettings(self.tmp.name, self.settings.secrets)
        self.assertEqual(loaded.connection()[2], "secret-key")
        self.config(api_key="replacement")
        self.settings.save({"provider": "openai", "model": "other"})
        self.assertEqual(self.settings.connection()[2], "replacement")
        self.settings.save({"provider": "openai", "clear_key": True})
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.settings.connection()

    def test_reject_remote_http_and_credentials_in_url(self):
        for url in ["http://remote.example/v1", "https://user:pass@api.example/v1", "file:///tmp/a", "https://api.example/v1?key=x"]:
            with self.subTest(url=url), self.assertRaisesRegex(ModelError, "invalid_base_url"):
                self.config(base_url=url)
        self.config("compatible", api_key="")
        self.assertEqual(self.settings.connection()[2], "")

    def test_oauth_endpoint_pinned(self):
        self.config("chatgpt", base_url="https://evil.example", api_key="forbidden")
        config = self.settings.snapshot()["backends"]["chatgpt"]
        self.assertEqual(config["base_url"], "https://api.openai.com/v1")
        self.assertNotIn("api_key", config)

    def test_base_url_host_change_drops_stored_key(self):
        self.assertFalse(self.config()["key_cleared"])
        self.assertFalse(self.settings.save({"provider": "openai", "base_url": "https://api.openai.com/v1/"})["key_cleared"])
        self.assertTrue(self.settings.public()["backends"]["openai"]["has_key"])
        # The save says so, so the page can ask for the key again.
        self.assertTrue(self.settings.save({"provider": "openai", "base_url": "https://other.example/v1"})["key_cleared"])
        self.assertFalse(self.settings.public()["backends"]["openai"]["has_key"])
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.settings.connection()
        self.assertFalse(self.settings.save({"provider": "openai", "base_url": "https://fourth.example/v1"})["key_cleared"])
        self.assertFalse(self.settings.save({"provider": "openai", "base_url": "https://third.example/v1", "api_key": "new-key"})["key_cleared"])
        self.assertEqual(self.settings.connection()[2], "new-key")

    def test_a_settings_file_of_the_wrong_shape_reads_as_unreadable_and_stays_until_a_save_keeps_it_aside(self):
        self.config("deepseek")
        for stored in ([1, 2], "deepseek", 5, {"provider": 5}, {"provider": ["deepseek"]},
                       {"provider": "deepseek", "backends": ["deepseek"]}):
            with self.subTest(stored=stored):
                atomic_write_json(self.settings.path, stored)
                written = self.settings.path.read_bytes()
                loaded = ModelSettings(self.tmp.name, self.settings.secrets)
                self.addCleanup(loaded.auth.cancel)
                self.assertEqual(loaded.public()["error"], "settings_unreadable")
                with self.assertRaisesRegex(ModelError, "settings_unreadable"):
                    loaded.connection()
                self.assertEqual(self.settings.path.read_bytes(), written)
        # A file that is no settings object at all is kept aside before a save writes over it.
        atomic_write_json(self.settings.path, [1, 2])
        written = self.settings.path.read_bytes()
        loaded = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(loaded.auth.cancel)
        loaded.save({"provider": "openai", "model": "gpt-x", "api_key": "other-key"})
        self.assertEqual(self.settings.path.with_name("model-settings.json.unreadable").read_bytes(), written)
        self.assertEqual(loaded.connection()[0::2], ("openai", "other-key"))

    def test_a_field_of_the_wrong_type_turns_off_only_its_provider(self):
        self.config("openai")
        intact = self.settings.path.read_text(encoding="utf-8")
        for name, field, value in (("pi_catalog", "pi_provider", ["groq"]), ("openai", "model", 5),
                                   ("openai", "max_output_tokens", "4096"), ("compatible", "supports_images", 1),
                                   ("compatible", "key_url", ["http://127.0.0.1:8000/v1"])):
            with self.subTest(name=name, field=field):
                stored = json.loads(intact)
                stored["backends"][name] = {**stored["backends"].get(name, {}), field: value}
                stored["provider"] = name
                atomic_write_json(self.settings.path, stored)
                loaded = ModelSettings(self.tmp.name, self.settings.secrets)
                self.addCleanup(loaded.auth.cancel)
                public = loaded.public()
                self.assertEqual(public["error"], "settings_unreadable")
                self.assertEqual(public["backends"]["openai"]["has_key"], name != "openai")
                with self.assertRaisesRegex(ModelError, "settings_unreadable"):
                    loaded.connection()
        stored = json.loads(intact)
        stored["backends"]["compatible"] = {"key_url": None, "supports_images": True, "context_window": 64000}
        atomic_write_json(self.settings.path, stored)
        loaded = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(loaded.auth.cancel)
        self.assertEqual((loaded.public()["error"], loaded.connection()[0::2]), (None, ("openai", "secret-key")))
        self.assertEqual(loaded.public()["backends"]["compatible"]["context_window"], 64000)

    def test_a_malformed_entry_of_the_saved_provider_leaves_agentd_running_with_model_calls_off(self):
        for stored in ({"provider": "deepseek", "backends": {"deepseek": 5}}, {"provider": "deepseek", "backends": {"deepseek": ["model"]}},
                       {"provider": "deepseek", "backends": {"deepseek": "model"}}, {"provider": "unknown"},
                       {"provider": "openai", "backends": {"openai": {"key_refs": ["provider-x"]}}}):
            with self.subTest(stored=stored):
                atomic_write_json(self.settings.path, stored)
                loaded = ModelSettings(self.tmp.name, self.settings.secrets)
                self.addCleanup(loaded.auth.cancel)
                self.assertEqual(loaded.public()["error"], "settings_unreadable")
                with self.assertRaisesRegex(ModelError, "settings_unreadable"):
                    loaded.connection()

    def test_a_save_beside_a_malformed_entry_keeps_the_readable_providers(self):
        self.config("openai")
        for broken in ({"deepseek": 5}, {"deepseek": {"key_refs": ["provider-x"]}}, None):
            with self.subTest(broken=broken):
                stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
                if broken is None:
                    stored["provider"] = "unknown"
                else:
                    stored["provider"] = "openai"
                    stored["backends"].update(broken)
                atomic_write_json(self.settings.path, stored)
                loaded = ModelSettings(self.tmp.name, self.settings.secrets)
                self.addCleanup(loaded.auth.cancel)
                self.assertTrue(loaded.public()["backends"]["openai"]["has_key"])
                if broken is None:
                    self.assertEqual(loaded.error, "settings_unreadable")
                else:
                    # Another provider's bad entry leaves the saved one in use.
                    self.assertEqual((loaded.public()["error"], loaded.connection()[0::2]), (None, ("openai", "secret-key")))
                    self.assertEqual(loaded.catalog(lambda provider: provider), "openai")
                loaded.save({"provider": "deepseek", "model": "deepseek-pro"})
                reread = ModelSettings(self.tmp.name, self.settings.secrets)
                self.addCleanup(reread.auth.cancel)
                self.assertTrue(reread.public()["backends"]["openai"]["has_key"])
                self.assertEqual((reread.error, reread.snapshot()["backends"]["deepseek"]["model"]), (None, "deepseek-pro"))

    def test_an_entry_that_does_not_read_is_written_back_as_it_was_until_its_own_provider_is_saved(self):
        self.config("compatible", api_key="compatible-key")
        self.config("deepseek")
        self.config("openai")
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        stored["backends"]["compatible"]["context_window"] = "64000"
        entry = stored["backends"]["compatible"]
        atomic_write_json(self.settings.path, stored)
        loaded = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(loaded.auth.cancel)
        for change in (lambda: loaded.save({"provider": "openai", "model": "other"}), lambda: loaded.clear_key("deepseek"),
                       lambda: loaded.save({"provider": "deepseek", "api_key": "deepseek-key"})):
            change()
            written = json.loads(self.settings.path.read_text(encoding="utf-8"))["backends"]
            self.assertEqual((written["compatible"], written["openai"]["model"]), (entry, "other"))
        self.assertEqual(loaded.public()["backends"]["deepseek"]["has_key"], True)
        # Saving that provider itself writes the save over it.
        loaded.save({"provider": "compatible", "model": "m2", "context_window": 32000})
        written = json.loads(self.settings.path.read_text(encoding="utf-8"))["backends"]["compatible"]
        self.assertEqual((written["model"], written["context_window"]), ("m2", 32000))
        reread = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(reread.auth.cancel)
        self.assertEqual((reread.broken, reread.connection()[0]), ({}, "compatible"))

    def test_a_save_while_the_settings_file_cannot_be_opened_is_refused_and_leaves_it_as_it_is(self):
        self.config("deepseek")
        self.config("compatible", api_key="compatible-key")
        saved = self.settings.path.read_bytes()
        secrets = dict(self.settings.secrets._values)
        with patch("models.model_backends.read_json", side_effect=ModelError("credential_permissions")):
            loaded = ModelSettings(self.tmp.name, self.settings.secrets)
            self.addCleanup(loaded.auth.cancel)
            for body in ({"provider": "openai", "api_key": "other-key"}, {"provider": "deepseek", "model": "x"}):
                with self.assertRaisesRegex(ModelError, "credential_permissions"):
                    loaded.save(body)
        self.assertEqual(self.settings.path.read_bytes(), saved)
        self.assertEqual(self.settings.secrets._values, secrets)
        self.assertEqual([p.name for p in Path(self.tmp.name).glob("model-settings.json.*")], [])
        reread = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(reread.auth.cancel)
        backends = reread.public()["backends"]
        self.assertEqual((backends["deepseek"]["has_key"], backends["compatible"]["has_key"]), (True, True))

    def test_a_save_while_the_settings_file_is_past_reading_keeps_it_aside_and_writes_only_this_save(self):
        self.config("deepseek")
        damaged = self.settings.path.read_bytes()[:-3]
        for n, body in enumerate(({"provider": "openai", "model": "gpt-x", "api_key": "other-key"},
                                  {"provider": "compatible", "model": "m", "api_key": "compatible-key"}), 1):
            with self.subTest(provider=body["provider"]):
                self.settings.path.write_bytes(damaged)
                loaded = ModelSettings(self.tmp.name, self.settings.secrets, llm_url="http://127.0.0.1:8000/v1")
                self.addCleanup(loaded.auth.cancel)
                self.assertEqual(loaded.error, "settings_unreadable")
                loaded.save(body)
                aside = self.settings.path.with_name("model-settings.json.unreadable" + ("" if n == 1 else f"-{n}"))
                self.assertEqual(aside.read_bytes(), damaged)
                assert_private(self, aside)
                reread = ModelSettings(self.tmp.name, self.settings.secrets, llm_url="http://127.0.0.1:8000/v1")
                self.addCleanup(reread.auth.cancel)
                provider, config, key = reread.connection()
                self.assertEqual((reread.error, provider, key), (None, body["provider"], body["api_key"]))
                # Every other provider is at its defaults: the damaged file's key references stay in the copy only.
                backends = reread.public()["backends"]
                self.assertEqual([name for name, entry in backends.items() if entry["has_key"]], [body["provider"]])
                self.assertEqual(backends["deepseek"]["model"], "deepseek-flash")
        # The compatible key still goes only to the address it was saved for.
        moved = ModelSettings(self.tmp.name, self.settings.secrets, llm_url="http://127.0.0.1:9000/v1")
        self.addCleanup(moved.auth.cancel)
        self.assertEqual(moved.connection()[2], "")

    def test_a_compatible_key_goes_only_to_the_address_it_was_saved_for(self):
        old, new = "http://127.0.0.1:11434/v1", "http://127.0.0.1:8000/v1"
        settings = ModelSettings(self.tmp.name, self.settings.secrets, llm_url=old)
        self.addCleanup(settings.auth.cancel)
        settings.save({"provider": "compatible", "model": "m", "api_key": "old-address-key"})

        def at(url):
            loaded = ModelSettings(self.tmp.name, self.settings.secrets, llm_url=url)
            self.addCleanup(loaded.auth.cancel)
            return loaded
        # The settings file does not read at the start whose address moved, so the move cannot clear the key then.
        with patch("models.model_backends.read_json", side_effect=ModelError("credential_permissions")):
            moved = at(new)
            moved.clear_key("compatible")
        self.assertEqual(moved.connection()[2], "")
        self.assertFalse(moved.public()["backends"]["compatible"]["has_key"])
        self.assertEqual(at(old).connection()[2], "old-address-key")
        # A key saved before keys named their address belongs to the address of the start that reads it.
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        del stored["backends"]["compatible"]["key_url"]
        atomic_write_json(self.settings.path, stored)
        self.assertEqual(at(new).connection()[2], "old-address-key")
        moved.save({"provider": "compatible", "api_key": "new-address-key"})
        self.assertEqual((at(new).connection()[2], at(old).connection()[2]), ("new-address-key", ""))
        self.assertNotIn("key_url", json.dumps([at(new).public(), at(new).connection()[1]]))

    def test_fixed_addresses_and_key_names_hold_whatever_the_file_says(self):
        self.config("deepseek")
        self.config("openai")
        self.settings.secrets.put("other-secret", b"foreign")
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        stored["backends"]["deepseek"]["base_url"] = "https://edited.example"
        stored["backends"]["chatgpt"]["base_url"] = "https://edited.example"
        stored["backends"]["openai"]["key_refs"]["openai"] = "other-secret"
        stored["provider"] = "deepseek"
        atomic_write_json(self.settings.path, stored)
        loaded = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(loaded.auth.cancel)
        provider, config, key = loaded.connection()
        self.assertEqual((provider, config["base_url"], key), ("deepseek", "https://api.deepseek.com", "secret-key"))
        backends = loaded.snapshot()["backends"]
        self.assertEqual(backends["chatgpt"]["base_url"], "https://api.openai.com/v1")
        self.assertNotIn("api_key", backends["openai"])

    def test_a_save_after_the_file_reads_again_keeps_the_other_providers(self):
        self.config("openai")
        self.config("deepseek")
        intact = self.settings.path.read_text(encoding="utf-8")
        self.settings.path.write_text("{", encoding="utf-8")
        loaded = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(loaded.auth.cancel)
        self.assertEqual(loaded.error, "settings_unreadable")
        self.settings.path.write_text(intact, encoding="utf-8")
        loaded.save({"provider": "deepseek", "model": "deepseek-pro"})
        reread = ModelSettings(self.tmp.name, self.settings.secrets)
        self.addCleanup(reread.auth.cancel)
        self.assertTrue(reread.public()["backends"]["openai"]["has_key"])
        self.assertEqual(reread.connection()[1]["model"], "deepseek-pro")

    def test_pi_providers_are_listed_whichever_service_is_saved(self):
        from api.settings import SettingsMixin
        self.config("compatible")
        handler = SettingsMixin()
        handler.json = Mock()
        handler.server = NS(models=self.settings, character_agent=None)
        handler.path = "/model/catalog"
        listed = {"providers": [{"id": "groq", "name": "Groq"}], "models": []}
        with patch("character_agent.harness.registry.pi_catalog", return_value=listed) as pi:
            handler._models_post({"providers": True})
        pi.assert_called_once_with(None, None)
        handler.json.assert_called_once_with(200, listed)

    def test_each_pi_catalog_provider_keeps_its_own_key(self):
        self.assertEqual(self.settings.public()["backends"]["pi_catalog"],
                         {"model": "", "base_url": "", "pi_provider": "", "max_output_tokens": 4096,
                          "reasoning_effort": "", "has_key": False})
        with self.assertRaisesRegex(ModelError, "invalid_pi_provider"):
            self.settings.save({"provider": "pi_catalog", "api_key": "groq-key"})
        for value in ("../groq", "", 3):
            with self.subTest(value=value), self.assertRaisesRegex(ModelError, "invalid_pi_provider"):
                self.settings.save({"provider": "pi_catalog", "pi_provider": value})
        self.settings.save({"provider": "pi_catalog", "pi_provider": "groq", "api_key": "groq-key", "model": "llama"})
        self.settings.save({"provider": "pi_catalog", "pi_provider": "openrouter", "base_url": "https://evil.example"})
        public = self.settings.public()["backends"]["pi_catalog"]
        self.assertEqual((public["pi_provider"], public["model"], public["base_url"], public["has_key"]),
                         ("openrouter", "", "", False))
        self.assertNotIn("groq-key", json.dumps(self.settings.public()))
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.settings.connection()
        self.settings.save({"provider": "pi_catalog", "api_key": "openrouter-key"})
        self.assertEqual(self.settings.connection()[2], "openrouter-key")
        self.settings.save({"provider": "pi_catalog", "pi_provider": "groq"})
        self.assertEqual(self.settings.connection()[2], "groq-key")
        self.settings.save({"provider": "pi_catalog", "clear_key": True})
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.settings.connection()
        self.settings.save({"provider": "pi_catalog", "pi_provider": "openrouter"})
        self.assertEqual(self.settings.connection()[2], "openrouter-key")

    @staticmethod
    def _stream(response):
        from contextlib import nullcontext
        return nullcontext(response)

    def test_catalog_rejects_oversized_response(self):
        self.settings.llm_url = "http://127.0.0.1:11434/v1"
        self.config("compatible", api_key="local-key")
        big = httpx.Response(200, content=b"x" * (4 * 1024 * 1024 + 1))
        with patch("httpx.stream", return_value=self._stream(big)), \
                self.assertRaisesRegex(ModelError, "model_list_unavailable"):
            self.settings.catalog(self.no_pi)

    def test_a_rejected_model_list_asks_a_signed_in_user_to_sign_in_and_a_key_user_to_check_the_key(self):
        self.settings.llm_url = "http://127.0.0.1:11434/v1"
        refused = httpx.Response(401, json={"error": {"message": "Incorrect API key provided"}},
                                 request=httpx.Request("GET", "http://127.0.0.1/models"))
        for provider, code in (("chatgpt", "auth_expired"), ("compatible", "credentials_rejected")):
            self.config(provider, api_key="local-key")
            with self.subTest(provider=provider), patch.object(self.settings.auth, "access_token", return_value="oauth"), \
                    patch("httpx.stream", return_value=self._stream(refused)), self.assertRaises(ModelError) as raised:
                self.settings.catalog(self.no_pi)
            self.assertEqual(str(raised.exception), code)

    def test_the_model_list_of_a_compatible_api_on_this_machine_skips_the_environment_s_proxy(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        seen = []

        class Answer(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.server.name, self.path, self.headers.get("Authorization")))
                body = json.dumps({"data": [{"id": "local-model"}]}).encode()
                self.send_response(200 if self.server.name == "model" else 502)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass
        servers = {}
        for name in ("model", "proxy"):
            servers[name] = ThreadingHTTPServer(("127.0.0.1", 0), Answer)
            servers[name].name = name
            serve_in_thread(servers[name])
            self.addCleanup(servers[name].server_close)
            self.addCleanup(servers[name].shutdown)
        proxy = f"http://127.0.0.1:{servers['proxy'].server_port}"
        self.settings.llm_url = f"http://127.0.0.1:{servers['model'].server_port}/v1"
        self.config("compatible", api_key="local-key")
        with patch.dict(os.environ, {"HTTP_PROXY": proxy, "http_proxy": proxy, "ALL_PROXY": proxy, "all_proxy": proxy}):
            for name in ("NO_PROXY", "no_proxy"):
                os.environ.pop(name, None)
            models = self.settings.catalog(self.no_pi)["models"]
        self.assertEqual(([m["id"] for m in models], seen), (["local-model"], [("model", "/v1/models", "Bearer local-key")]))

    def no_pi(self, provider):
        self.fail("a compatible API or ChatGPT lists its own models")


def serve_ps(test, status, body):
    """(root URL, paths asked) of a fake Ollama-style server answering every GET with status and body; never the real one."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    seen = []

    class Answer(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(self.path)
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Answer)
    serve_in_thread(server)
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return f"http://127.0.0.1:{server.server_port}", seen


def closed_port():
    import socket
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class ServedWindowTest(unittest.TestCase):
    LOADED = {"models": [{"name": "other:latest", "model": "other:latest", "context_length": 4096},
                         {"name": "qwen3:latest", "model": "qwen3:latest", "context_length": 8192}]}

    def test_the_window_the_server_loaded_the_model_with(self):
        root, seen = serve_ps(self, 200, self.LOADED)
        for base in (root, root + "/", root + "/v1", root + "/v1/"):
            for model in ("qwen3", "qwen3:latest"):
                with self.subTest(base=base, model=model):
                    self.assertEqual(served_window(base, model), 8192)
        self.assertEqual(set(seen), {"/api/ps"})

    def test_a_window_it_cannot_read_is_unknown(self):
        row = lambda window: {"models": [{"name": "qwen3:latest", "model": "qwen3:latest", "context_length": window}]}  # noqa: E731
        answers = {"not loaded": (200, self.LOADED, "qwen3:4b"), "no such route": (404, {"error": "not found"}, "qwen3"),
                   "a string": (200, row("8192"), "qwen3"), "zero": (200, row(0), "qwen3"), "a bool": (200, row(True), "qwen3"),
                   "no field": (200, {"models": [{"name": "qwen3:latest"}]}, "qwen3"),
                   "not JSON": (200, b"<html>", "qwen3"), "no list": (200, {"models": "qwen3"}, "qwen3")}
        for name, (status, body, model) in answers.items():
            with self.subTest(name):
                root, _ = serve_ps(self, status, body)
                self.assertIsNone(served_window(root + "/v1", model))
        self.assertIsNone(served_window(f"http://127.0.0.1:{closed_port()}/v1", "qwen3"))


class AuthTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.auth = ChatGPTAuth(self.tmp.name, MemorySecrets()); self.addCleanup(self.auth.cancel)
        self.browser = patch("models.model_auth.webbrowser.open", return_value=True).start(); self.addCleanup(patch.stopall)

    def tokens(self, **overrides):
        return {"access_token": "access", "refresh_token": "refresh", "id_token": "id", "scope": "chatgpt.tokens.use.direct",
                "expires_in": 3600, "token_type": "Bearer", **overrides}

    def identity(self, **overrides):
        return {"sub": "account", "iss": ISSUER, "email": "a@example.com", **overrides}

    def finish(self, profile=None, identity=None, **tokens):
        self.auth.start(profile)
        attempt = dict(self.auth.pending)
        with patch.object(self.auth, "_token", return_value=self.tokens(**tokens)), patch.object(
                self.auth, "_identity", return_value=identity or self.identity()):
            return self.auth.finish({"state": [attempt["state"]], "code": ["code"],
                                     "client_id": [attempt["client_id"] or "issued-client"]})

    def test_pkce_nonce_state_host_and_no_ui_token_exposure(self):
        self.auth.start()
        params = parse_qs(urlparse(self.browser.call_args.args[0]).query)
        self.assertEqual(params["client_id"], ["dynamic_agent_client"])
        self.assertEqual(params["agent_name_hint"], ["Agentic Complex"])
        self.assertEqual(params["ext_agent_host_id"], [self.auth.data["host_id"]])
        self.assertEqual(params["code_challenge_method"], ["S256"])
        self.assertTrue(params["redirect_uri"][0].startswith("http://127.0.0.1:"))
        self.assertFalse(self.auth.finish({"state": ["wrong"], "code": ["secret"]}))
        self.assertIsNotNone(self.auth.pending)
        self.assertNotIn("verifier", json.dumps(self.auth.state()))
        host = self.auth.data["host_id"]
        self.assertEqual(ChatGPTAuth(self.tmp.name, MemorySecrets()).data["host_id"], host)

    def test_registration_saved_before_exchange_then_valid_identity(self):
        self.auth.start(); state = self.auth.pending["state"]
        def exchange(form):
            self.assertEqual(self.auth.data["profiles"][self.auth.pending["id"]]["client_id"], "issued-client")
            self.assertEqual(form["client_id"], "issued-client")
            self.assertIn("code_verifier", form)
            return self.tokens()
        with patch.object(self.auth, "_token", side_effect=exchange), patch.object(self.auth, "_identity", return_value=self.identity()):
            self.assertTrue(self.auth.finish({"state": [state], "code": ["code"], "client_id": ["issued-client"]}))
        self.assertEqual(self.auth.access_token(), "access")
        assert_private(self, self.auth.path)
        self.assertNotIn('"access_token"', json.dumps(self.auth.state()))

    def test_denied_missing_client_and_wrong_returning_client(self):
        for query in [{"error": ["access_denied"]}, {"code": ["code"]}]:
            self.auth.start()
            with patch.object(self.auth, "_token") as token:
                self.assertFalse(self.auth.finish({"state": [self.auth.pending["state"]], **query}))
                token.assert_not_called()
        self.assertTrue(self.finish())
        selected = self.auth.data["active"]
        self.auth.start(selected)
        with patch.object(self.auth, "_token") as token:
            self.assertFalse(self.auth.finish({"state": [self.auth.pending["state"]], "client_id": ["wrong"], "code": ["code"]}))
            token.assert_not_called()
        self.assertEqual(self.auth.access_token(), "access")

    def test_identity_only_cannot_infer_and_account_mismatch_keeps_tokens(self):
        self.assertTrue(self.finish(scope="openid email"))
        selected = self.auth.data["active"]
        with self.assertRaisesRegex(ModelError, "plan_usage_not_enabled"):
            self.auth.access_token()
        self.assertFalse(self.finish(selected, identity=self.identity(sub="different"), access_token="replacement"))
        self.assertEqual(self.auth._credentials(selected)["access_token"], "access")

    def test_multiple_profiles_refresh_rotation_and_logout_retains_registration(self):
        self.assertTrue(self.finish()); first = self.auth.data["active"]
        self.assertTrue(self.finish()); second = self.auth.data["active"]
        self.assertNotEqual(first, second)
        self.assertEqual(len(self.auth.state()["profiles"]), 2)
        self.auth.select(first)
        self.auth.data["profiles"][first]["expires_at"] = time.time() - 10
        self.auth._save()
        with patch.object(self.auth, "_token", return_value=self.tokens(access_token="renewed", refresh_token="rotated")) as token:
            self.assertEqual(self.auth.access_token(), "renewed")
            self.assertEqual(token.call_args.args[0]["client_id"], "issued-client")
        self.assertEqual(self.auth._credentials(first)["refresh_token"], "rotated")
        self.assertEqual(self.auth._credentials(second)["access_token"], "access")
        with patch("httpx.get", return_value=httpx.Response(200, json={"revocation_endpoint": ISSUER + "/revoke"})), patch(
                "httpx.post", return_value=httpx.Response(200)):
            self.assertEqual(self.auth.logout(first), {"revoked": True})
        profile = self.auth.data["profiles"][first]
        self.assertEqual(profile["client_id"], "issued-client")
        self.assertNotIn("refresh_token", profile)
        with self.assertRaisesRegex(ModelError, "sign_in_required"):
            self.auth.access_token()

    def test_refresh_serializes_across_runtimes_and_uses_rotated_token(self):
        self.assertTrue(self.finish())
        profile = self.auth.data["profiles"][self.auth.data["active"]]
        profile["expires_at"] = time.time() - 10
        self.auth._save()
        second = ChatGPTAuth(self.tmp.name, self.auth.secrets)
        results = []
        def refresh(_):
            time.sleep(.02)
            return self.tokens(access_token="renewed", refresh_token="rotated")
        with patch.object(ChatGPTAuth, "_token", side_effect=refresh) as token:
            threads = [threading.Thread(target=lambda auth=auth: results.append(auth.access_token())) for auth in [self.auth, second]]
            for thread in threads: thread.start()
            for thread in threads: thread.join(2)
            self.assertEqual(results, ["renewed", "renewed"])
            self.assertEqual(token.call_count, 1)
        self.assertEqual(second._credentials(second.data["active"])["refresh_token"], "rotated")

    def test_jwt_signature_issuer_audience_expiry_nonce(self):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        claims = {"iss": ISSUER, "sub": "account", "aud": "issued", "nonce": "nonce", "exp": time.time() + 60}
        with patch("httpx.get", return_value=httpx.Response(200, json={"issuer": ISSUER, "jwks_uri": ISSUER + "/jwks"})), patch(
                "jwt.PyJWKClient") as jwks:
            jwks.return_value.get_signing_key_from_jwt.return_value = NS(key=key.public_key())
            encoded = jwt.encode(claims, key, algorithm="RS256")
            self.assertEqual(self.auth._identity(encoded, "issued", "nonce")["sub"], "account")
            for change in [{"iss": "https://evil.example"}, {"aud": "wrong"}, {"exp": 1}, {"nonce": "wrong"}]:
                with self.subTest(change=change), self.assertRaises(Exception):
                    self.auth._identity(jwt.encode({**claims, **change}, key, algorithm="RS256"), "issued", "nonce")
            other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
            with self.assertRaises(jwt.InvalidSignatureError):
                self.auth._identity(jwt.encode(claims, other, algorithm="RS256"), "issued", "nonce")


class ModelEndpointsTest(unittest.TestCase):
    def test_ui_only_settings_and_auth_and_safe_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            server = AgentdServer(("127.0.0.1", 0), "hook", "ui", events_token="events")
            server.models = ModelSettings(directory, MemorySecrets())
            used = []
            main = {"backend": "codex", "provider": "", "model": "kernel-model", "effort": "high", "auth_source": "product_login",
                    "routes": {"judge": {"backend": "pi", "acp_agent": None, "model": None, "effort": None}}}

            class Session:
                def stream(self, prompt, **options):
                    handlers.append(options.get("tool_handler"))
                    yield {"type": "result", "success": True, "model": "kernel-model"}
                def close(self): pass
            handlers = []
            server.character_agent = NS(
                semantic=NS(usage=None), settings=NS(snapshot=lambda: main), route_error=lambda config: None,
                _session_factory=lambda definitions, config, **options: used.append((definitions, config, options)) or Session(),
                _model=lambda config: config["model"], cancel=lambda reason: None, close=lambda: None)
            thread = serve_in_thread(server)
            try:
                def call(method, path, token, body=None):
                    connection = http.client.HTTPConnection("127.0.0.1", server.server_port)
                    connection.request(method, path, body=json.dumps(body) if body is not None else None,
                                       headers={"Authorization": "Bearer " + token})
                    response = connection.getresponse(); status, data = response.status, json.loads(response.read())
                    connection.close(); return status, data
                for token in ("hook", "events", "wrong"):
                    self.assertEqual(call("GET", "/model/settings", token)[0], 401)
                    self.assertEqual(call("POST", "/model/settings", token, {"provider": "openai"})[0], 401)
                    self.assertEqual(call("POST", "/model/chatgpt/start", token, {})[0], 401)
                status, data = call("POST", "/model/settings", "ui", {"provider": "openai", "api_key": "private", "model": "test"})
                self.assertEqual(status, 200)
                self.assertNotIn("private", json.dumps(data))
                status, data = call("POST", "/model/test", "ui", {})
                self.assertEqual((status, {k: v for k, v in data.items() if k != "elapsed_ms"}),
                                 (200, {"ok": True, "kernel": "codex", "provider": None, "model": "kernel-model",
                                        "tokens": None, "cost_usd": None, "served_context_window": None}))
                self.assertIsInstance(data["elapsed_ms"], int)
                [(definitions, config, options)] = used
                # One tool the chat's tool calls need too; it reads, writes and fetches nothing.
                [tool] = definitions
                self.assertEqual((tool["input_schema"]["properties"], options["native_tools"], options["retry"]), ({}, False, False))
                self.assertEqual(handlers[0](tool["name"], {}), {"ok": True})
                self.assertEqual({key: config[key] for key in ("backend", "model", "_turn_effort")},
                                 {"backend": "codex", "model": "kernel-model", "_turn_effort": "high"})
                with patch.object(server.character_agent, "route_error", lambda config: "product_login_required"):
                    self.assertEqual(call("POST", "/model/test", "ui", {}), (400, {"error": "product_login_required"}))
                with patch.object(server.character_agent, "_session_factory",
                                  side_effect=RuntimeError("refused: Authorization: Bearer sk-fixture0123456789")):
                    self.assertEqual(call("POST", "/model/test", "ui", {}),
                                     (502, {"error": "provider_request_failed", "detail": "RuntimeError: refused: Authorization: [redacted]"}))
            finally:
                server.shutdown(); server.server_close(); server.models.auth.cancel()
                thread.join(2)

    def test_settings_save_cancels_the_turn_only_when_a_backend_it_reads_changes(self):
        from api.settings import SettingsMixin
        main = {"backend": "pi", "provider": "", "routes": {}}
        cancels = []
        with tempfile.TemporaryDirectory() as directory:
            handler = SettingsMixin()
            handler.json = lambda status, data: self.assertEqual(status, 200, data)
            handler.path = "/model/settings"
            handler.server = NS(models=ModelSettings(directory, MemorySecrets()), character_agent=NS(
                settings=NS(snapshot=lambda: main), cancel=cancels.append))
            self.addCleanup(handler.server.models.auth.cancel)

            def save(body):
                cancels.clear()
                handler._models_post(body)
                return len(cancels)
            self.assertEqual(save({"provider": "deepseek", "api_key": "first", "model": "deepseek-flash"}), 1)  # the active provider changes
            self.assertEqual(save({"provider": "deepseek", "api_key": "first"}), 0)  # nothing changes
            self.assertEqual(save({"provider": "openai", "api_key": "other"}), 0)  # a key slot no kernel reads
            self.assertEqual(save({"provider": "xai", "api_key": "other"}), 0)
            self.assertEqual(save({"provider": "deepseek", "api_key": "second"}), 1)
            self.assertEqual(save({"provider": "deepseek", "model": "deepseek-pro"}), 1)
            self.assertEqual(save({"provider": "deepseek", "max_output_tokens": 8192}), 1)
            main["routes"] = {"judge": {"backend": "codex", "acp_agent": None, "model": None, "effort": None}}
            self.assertEqual(save({"provider": "openai", "api_key": "third"}), 1)  # Codex reads the OpenAI key
            self.assertEqual(save({"provider": "xai", "api_key": "third"}), 0)

    def test_a_pi_test_the_provider_refuses_reports_its_class(self):
        from character_agent.harness.transport import HarnessError
        main = {"backend": "pi", "provider": "", "model": "", "effort": None, "auth_source": "api_key", "routes": {}}

        class Session:
            def stream(self, prompt, **options):
                yield {"type": "ready", "model": "deepseek-flash"}
                raise HarnessError("pi_runner_error", "402 Insufficient Balance",
                                   {"code": "quota_exhausted", "retryable": False, "public_message": "-"})
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory:
            server = AgentdServer(("127.0.0.1", 0), "hook", "ui", events_token="events")
            server.models = ModelSettings(directory, MemorySecrets())
            server.character_agent = NS(
                settings=NS(snapshot=lambda: main), route_error=lambda config: None,
                _pi_connection=lambda config: {"provider": "deepseek", "auth_source": "api_key"},
                _session_factory=lambda definitions, config, actor_id, native_tools, retry: Session(),
                cancel=lambda reason: None, close=lambda: None)
            serve_in_thread(server)
            try:
                connection = http.client.HTTPConnection("127.0.0.1", server.server_port)
                connection.request("POST", "/model/test", body="{}", headers={"Authorization": "Bearer ui"})
                response = connection.getresponse(); status, data = response.status, json.loads(response.read())
                connection.close()
            finally:
                server.shutdown(); server.server_close(); server.models.auth.cancel()
        self.assertEqual((status, data), (400, {"error": "quota_exhausted", "detail": "402 Insufficient Balance"}))

    def test_connection_tests_count_toward_the_daily_caps_and_leave_the_background_hourly_cap_alone(self):
        from api.settings import SettingsMixin
        from infra.store import open_store
        from models.usage import HOUR_CAP, NO_LIMITS, UsageMeter
        main = {"backend": "pi", "provider": "", "model": "", "effort": None, "auth_source": "api_key", "routes": {}}

        class Session:
            def stream(self, prompt, **options):
                yield {"type": "result", "success": True, "model": "gateway-model", "cost_usd": 0.01,
                       "usage": {"input_tokens": 100, "output_tokens": 10, "cache_creation_input_tokens": 0,
                                 "cache_read_input_tokens": 0}}
            def close(self): pass
        with tempfile.TemporaryDirectory() as directory, \
                contextlib.closing(open_store(Path(directory) / "agentd.sqlite")) as db:
            meter = UsageMeter(db)
            handler = SettingsMixin()
            handler.server = NS(usage=meter, character_agent=NS(
                settings=NS(snapshot=lambda: main), route_error=lambda config: None,
                _pi_connection=lambda config: {"provider": "deepseek", "auth_source": "api_key"},
                _session_factory=lambda definitions, config, actor_id, native_tools, retry: Session()))
            for _ in range(HOUR_CAP):
                self.assertTrue(handler._model_test()["ok"])
            self.assertTrue(meter.admit("review"))
            today = meter.today()
            self.assertEqual(today["by_call"]["model_test"]["calls"], HOUR_CAP)
            self.assertAlmostEqual(today["cost_usd"], 0.01 * HOUR_CAP)
            capped = UsageMeter(db, limits=lambda: {**NO_LIMITS, "daily_budget_usd": 0.1})
            self.assertEqual((capped.today()["over_daily_cap"], capped.admit("review")), (True, False))
            for _ in range(HOUR_CAP):
                meter.record("gateway-model", "review", None)
            self.assertFalse(meter.admit("review"))

    def test_a_compatible_api_s_test_reports_the_window_its_server_loaded(self):
        from api.settings import SettingsMixin
        main = {"backend": "pi", "provider": "", "model": "qwen3", "effort": None, "auth_source": "local_no_auth", "routes": {}}

        class Session:
            def stream(self, prompt, **options):
                yield {"type": "result", "success": True, "model": "qwen3", "usage": {"input_tokens": 10, "output_tokens": 2}}
            def close(self): pass
        root, seen = serve_ps(self, 200, ServedWindowTest.LOADED)
        unread = f"http://127.0.0.1:{closed_port()}/v1"
        for provider, base, window in (("deepseek", root + "/v1", None), ("compatible", root + "/v1", 8192),
                                       ("compatible", unread, None)):
            handler = SettingsMixin()
            handler.server = NS(usage=None, character_agent=NS(
                settings=NS(snapshot=lambda: main), route_error=lambda config: None,
                _pi_connection=lambda config, p=provider, b=base: {"provider": p, "auth_source": "none", "base_url": b},
                _session_factory=lambda definitions, config, actor_id, native_tools, retry: Session()))
            with self.subTest(provider=provider, base=base):
                result = handler._model_test()
                self.assertEqual((result["ok"], result["served_context_window"]), (True, window))
                # Only a compatible API's server is asked.
                self.assertEqual(seen, [] if provider == "deepseek" else ["/api/ps"])


if __name__ == "__main__":
    unittest.main()
