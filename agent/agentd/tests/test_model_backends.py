"""Protocol tests use fake HTTP/SSE and RSA keys; never use a real account or paid inference."""
import contextlib
import functools
import gzip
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
from infra.secrets import MemorySecrets, ModelError, saved_key
from fsutil import atomic_write_json
from models.model_auth import ChatGPTAuth, ISSUER, read_json
from models.model_backends import ModelSettings, check_response
from daemon.agentd_server import AgentdServer
import support
from support import give_stores, assert_private, link_file, serve_in_thread


def service(test, answers, *, compressed=False):
    """A model service on this machine: answers holds the JSON of each path. Returns its address and what it was asked."""
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    asked = []

    class Answer(BaseHTTPRequestHandler):
        def answer(self):
            sent = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            asked.append((self.path, self.headers.get("Authorization") or self.headers.get("x-api-key"), json.loads(sent) if sent else None))
            found = answers.get(self.path)
            body = json.dumps({} if found is None else found).encode()
            self.send_response(404 if found is None else 200)
            if compressed:
                body = gzip.compress(body)
                self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        do_GET = do_POST = answer

        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Answer)
    serve_in_thread(server)
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return f"http://127.0.0.1:{server.server_port}", asked


class CredentialFileTests(unittest.TestCase):
    def test_json_credentials_refuse_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "target.json"
            atomic_write_json(target, {"access_token": "private"})
            link = Path(directory) / "linked.json"
            link_file(self, link, target)
            with self.assertRaisesRegex(ModelError, "credential_permissions"):
                read_json(link, {})


class CheckResponseTests(unittest.TestCase):
    def test_a_refused_key_is_told_whatever_the_service_puts_in_its_code(self):
        for code in ("bad", ["bad"], {"bad": 1}):
            refused = httpx.Response(401, json={"error": {"code": code, "message": "no"}}, request=httpx.Request("GET", "https://m.example/v1"))
            for signed_in, told in ((False, "credentials_rejected"), (True, "auth_expired")):
                with self.subTest(code=code, signed_in=signed_in), self.assertRaisesRegex(ModelError, told):
                    check_response(refused, "key", signed_in)


class ModelsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.settings = ModelSettings(self.tmp.name, MemorySecrets())
        self.addCleanup(self.settings.auth.cancel)
        self.pi_models = Path(self.tmp.name) / "pi" / "models.json"
        self.pi_models.parent.mkdir()
        environment = patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(self.pi_models.parent)})
        environment.start()
        self.addCleanup(environment.stop)

    def reload(self, **options):
        """The settings as the next start reads them."""
        settings = ModelSettings(self.tmp.name, self.settings.secrets, **options)
        self.addCleanup(settings.auth.cancel)
        return settings

    def config(self, provider="openai", **values):
        return self.settings.save({"provider": provider, "model": "test-model", "api_key": "secret-key", **values})

    def test_credentials_private_atomic_and_not_returned(self):
        self.config()
        assert_private(self, self.settings.path)
        public = json.dumps(self.settings.public())
        self.assertNotIn("secret-key", public)
        self.assertNotIn("access_token", public)
        self.assertTrue(self.settings.public()["backends"]["openai"]["has_key"])
        loaded = self.reload()
        self.assertEqual(loaded.connection()[2], "secret-key")
        self.config(api_key="replacement")
        self.settings.save({"provider": "openai", "model": "other"})
        self.assertEqual(self.settings.connection()[2], "replacement")
        self.settings.save({"provider": "openai", "clear_key": True})
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.settings.connection()

    def test_a_key_no_request_can_carry_is_refused_and_the_saved_one_stays(self):
        self.config()
        for key in ("ｓｋ-123", "密钥", "sk-1\nsk-2", "sk-1 sk-2"):
            with self.subTest(key=key), self.assertRaisesRegex(ModelError, "invalid_api_key"):
                self.config(api_key=key)
        self.assertEqual(self.settings.connection()[2], "secret-key")

    def test_pasted_key_url_and_model_are_cleaned_on_save(self):
        self.config("openai", api_key='\u200bexport OPENAI_API_KEY="sk-clean";', base_url="api.example.com/v1/chat/completions/",
                    model='"gpt-5",')
        provider, cfg, key = self.settings.connection()
        self.assertEqual((provider, cfg["base_url"], cfg["model"], key), ("openai", "https://api.example.com/v1", "gpt-5", "sk-clean"))
        self.config("anthropic", api_key="Authorization: Bearer sk-ant", base_url="https://api.anthropic.com/v1/messages",
                    model="`claude-sonnet-4`")
        provider, cfg, key = self.settings.connection()
        self.assertEqual((provider, cfg["base_url"], cfg["model"], key), ("anthropic", "https://api.anthropic.com", "claude-sonnet-4", "sk-ant"))

    def test_reject_remote_http_and_credentials_in_url(self):
        for url in ["http://remote.example/v1", "https://user:pass@api.example/v1", "file:///tmp/a", "https://api.example/v1?key=x"]:
            with self.subTest(url=url), self.assertRaisesRegex(ModelError, "invalid_base_url"):
                self.config(base_url=url)
        self.config("compatible", api_key="")
        self.assertEqual(self.settings.connection()[2], "")

    def test_a_key_goes_only_to_the_origin_it_was_saved_for(self):
        elsewhere = lambda **fields: self.settings.save({"provider": "openai", **fields}).get("key_elsewhere")  # noqa: E731
        self.config()
        self.assertIsNone(elsewhere(base_url="https://api.openai.com/v2/"))
        self.assertEqual(self.settings.connection()[2], "secret-key")
        # The save says so, so the page can ask for the key again.
        for moved in ("https://other.example/v1", "https://api.openai.com:8443/v1"):
            self.assertEqual(elsewhere(base_url=moved), ["openai"])
            self.assertFalse(self.settings.public()["backends"]["openai"]["has_key"])
            with self.assertRaisesRegex(ModelError, "missing_api_key"):
                self.reload().connection()
        self.assertIsNone(elsewhere(base_url="https://api.openai.com/v1"))
        self.assertEqual(self.reload().connection()[2], "secret-key")
        self.assertIsNone(elsewhere(base_url="https://third.example/v1", api_key="new-key"))
        self.assertEqual(self.settings.connection()[2], "new-key")
        self.assertEqual(elsewhere(base_url="https://fourth.example/v1"), ["openai"])
        self.assertIsNone(elsewhere(clear_key=True))
        self.assertIsNone(elsewhere(base_url="https://third.example/v1"))
        self.assertFalse(self.settings.public()["backends"]["openai"]["has_key"])

    def test_a_settings_file_of_the_wrong_shape_reads_as_unreadable_and_stays(self):
        self.config("deepseek")
        for stored in ([1, 2], {"provider": ["deepseek"]}, {"provider": "deepseek", "backends": {"deepseek": 5}},
                       {"provider": "openai", "backends": {"openai": {"key_refs": ["provider-x"]}}}):
            with self.subTest(stored=stored):
                atomic_write_json(self.settings.path, stored)
                written = self.settings.path.read_bytes()
                loaded = self.reload()
                self.assertEqual(loaded.public()["error"], "settings_unreadable")
                with self.assertRaisesRegex(ModelError, "settings_unreadable"):
                    loaded.connection()
                self.assertEqual(self.settings.path.read_bytes(), written)

    def test_an_entry_that_does_not_read_is_written_back_as_it_was_until_its_own_provider_is_saved(self):
        self.config("compatible", api_key="compatible-key")
        self.config("deepseek")
        self.config("openai")
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        stored["backends"]["compatible"]["context_window"] = "64000"
        entry = stored["backends"]["compatible"]
        atomic_write_json(self.settings.path, stored)
        loaded = self.reload()
        for change in (lambda: loaded.save({"provider": "openai", "model": "other"}), lambda: loaded.save({"provider": "deepseek", "clear_key": True}),
                       lambda: loaded.save({"provider": "deepseek", "api_key": "deepseek-key"})):
            change()
            written = json.loads(self.settings.path.read_text(encoding="utf-8"))["backends"]
            self.assertEqual((written["compatible"], written["openai"]["model"]), (entry, "other"))
        self.assertEqual(loaded.public()["backends"]["deepseek"]["has_key"], True)
        # Saving that provider itself writes the save over it.
        loaded.save({"provider": "compatible", "model": "m2", "context_window": 32000})
        written = json.loads(self.settings.path.read_text(encoding="utf-8"))["backends"]["compatible"]
        self.assertEqual((written["model"], written["context_window"]), ("m2", 32000))
        reread = self.reload()
        self.assertEqual((reread.broken, reread.connection()[0]), ({}, "compatible"))

    def test_a_save_while_the_settings_file_cannot_be_opened_is_refused_and_leaves_it_as_it_is(self):
        self.config("deepseek")
        self.config("compatible", api_key="compatible-key")
        saved = self.settings.path.read_bytes()
        secrets = dict(self.settings.secrets._values)
        with patch("models.model_backends.read_json", side_effect=ModelError("credential_permissions")):
            loaded = self.reload()
            for body in ({"provider": "openai", "api_key": "other-key"}, {"provider": "deepseek", "model": "x"}):
                with self.assertRaisesRegex(ModelError, "credential_permissions"):
                    loaded.save(body)
        self.assertEqual(self.settings.path.read_bytes(), saved)
        self.assertEqual(self.settings.secrets._values, secrets)
        self.assertEqual([p.name for p in Path(self.tmp.name).glob("model-settings.json.*")], [])
        reread = self.reload()
        backends = reread.public()["backends"]
        self.assertEqual((backends["deepseek"]["has_key"], backends["compatible"]["has_key"]), (True, True))

    def test_a_save_writes_no_defaults_over_a_settings_file_that_opens_again_while_it_is_checked(self):
        self.config("deepseek")
        refused, real = iter((True, True)), read_json  # the start and the save's first look

        def read(path, default):
            if next(refused, False):
                raise ModelError("credential_permissions")
            return real(path, default)
        with patch("models.model_backends.read_json", side_effect=read):
            loaded = self.reload()
            with contextlib.suppress(ModelError):
                loaded.save({"provider": "openai", "model": "gpt-x", "api_key": "other-key"})
        self.assertTrue(self.reload().public()["backends"]["deepseek"]["has_key"])

    def test_an_entry_put_right_on_disk_works_without_a_restart(self):
        self.config("compatible")
        intact = self.settings.path.read_text(encoding="utf-8")
        stored = json.loads(intact)
        stored["backends"]["compatible"]["context_window"] = "64000"
        atomic_write_json(self.settings.path, stored)
        loaded = self.reload()
        self.assertEqual(loaded.public()["error"], "settings_unreadable")
        self.settings.path.write_text(intact, encoding="utf-8")
        self.assertEqual((loaded.connection()[0], loaded.public()["error"]), ("compatible", None))

    def test_the_settings_in_use_stay_while_a_file_with_a_damaged_entry_cannot_be_opened(self):
        self.settings.save({"provider": "openai", "model": "m", "api_key": "dummy-key"})
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        stored["backends"]["anthropic"] = None
        self.settings.path.write_text(json.dumps(stored), encoding="utf-8")
        settings = self.reload()
        with patch("models.model_auth.read_token", side_effect=PermissionError(13, "in use")):
            provider, _, key = settings.connection()
        self.assertEqual((provider, key), ("openai", "dummy-key"))

    def test_a_credential_that_does_not_read_stops_only_its_own_provider(self):
        for provider in ("openai", "anthropic"):
            self.settings.save({"provider": provider, "model": "m", "api_key": "dummy-" + provider})
        damaged = [self.settings.data["backends"]["openai"]["key_refs"]["openai"], "chatgpt-old"]
        self.settings.auth.data["profiles"]["old"] = {"client_id": "c", "expires_at": 0, "scopes": []}
        self.settings.auth._save()
        read = self.settings.secrets.get

        def get(name):
            if name in damaged:
                raise ModelError("secret_store_unavailable")
            return read(name)
        with patch.object(self.settings.secrets, "get", side_effect=get):
            self.assertEqual(self.settings.connection()[2], "dummy-anthropic")
            self.assertEqual(saved_key(self.settings.snapshot()["backends"]["anthropic"]), "dummy-anthropic")
            public = self.settings.save({"provider": "anthropic", "model": "other"})
            self.assertEqual([public["backends"][name]["has_key"] for name in ("openai", "anthropic", "deepseek")], [True, True, False])
            self.assertEqual([row["connected"] for row in public["chatgpt"]["profiles"]], [True])
            self.assertNotIn("key_error", json.dumps(public))
            self.settings.save({"provider": "openai", "model": "m"})
            for needs in (self.settings.connection, lambda: saved_key(self.settings.snapshot()["backends"]["openai"])):
                with self.assertRaisesRegex(ModelError, "secret_store_unavailable"):
                    needs()
            self.assertEqual(self.settings.auth.logout("old"), {"revoked": False})
            self.assertFalse(self.settings.auth.state()["profiles"][0]["connected"])
            self.settings.save({"provider": "openai", "api_key": "dummy-again"})
            self.assertEqual(self.settings.connection()[2], "dummy-again")

    def test_a_save_while_the_settings_file_is_past_reading_keeps_it_aside_and_writes_only_this_save(self):
        self.config("deepseek")
        # Cut short, and no settings object at all.
        for n, damaged in enumerate((self.settings.path.read_bytes()[:-3], b"[1, 2]", b"null"), 1):
            with self.subTest(damaged=damaged):
                self.settings.path.write_bytes(damaged)
                self.reload().save({"provider": "openai", "model": "gpt-x", "api_key": "other-key"})
                aside = self.settings.path.with_name("model-settings.json.unreadable" + ("" if n == 1 else f"-{n}"))
                self.assertEqual(aside.read_bytes(), damaged)
                assert_private(self, aside)
                reread = self.reload()
                self.assertEqual((reread.error, reread.connection()[0::2]), (None, ("openai", "other-key")))
                # The damaged file's key references stay in the copy only.
                self.assertEqual([name for name, entry in reread.public()["backends"].items() if entry["has_key"]], ["openai"])

    def test_a_compatible_key_goes_only_to_the_origin_it_was_saved_for(self):
        old, new = "http://127.0.0.1:11434/v1", "http://127.0.0.1:8000/v1"
        self.reload(llm_url=old).save({"provider": "compatible", "model": "m", "api_key": "old-address-key"})
        at = lambda url: self.reload(llm_url=url)  # noqa: E731
        key = lambda url: at(url).connection()[2]  # noqa: E731
        self.assertEqual((key(new), at(new).public()["key_elsewhere"], key("http://127.0.0.1:11434/v2")),
                         ("", ["compatible"], "old-address-key"))
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        del stored["backends"]["compatible"]["key_url"]
        atomic_write_json(self.settings.path, stored)
        self.assertEqual((key(old), key(new), at(old).public()["key_elsewhere"]), ("", "", ["compatible"]))
        at(new).save({"provider": "compatible", "api_key": "new-address-key"})
        self.assertEqual((key(new), key(old)), ("new-address-key", ""))
        self.assertNotIn("key_url", json.dumps([at(new).public(), at(new).connection()[1]]))

    def test_a_pi_provider_key_goes_only_to_the_addresses_it_was_saved_for(self):
        def users(**providers):
            self.pi_models.write_text(json.dumps({"providers": providers}), encoding="utf-8")
        def sent():
            try:
                return self.settings.connection()[2]
            except ModelError as error:
                return str(error)
        relay = {"baseUrl": "https://relay.example/v1", "models": [{"id": "near", "baseUrl": "https://near.example/v1"}, {"id": "far"}]}
        users(relay=relay)
        self.settings.save({"provider": "pi_catalog", "pi_provider": "groq", "api_key": "groq-key"})
        self.settings.save({"provider": "pi_catalog", "pi_provider": "relay", "api_key": "relay-key", "model": "far"})
        users(relay={**relay, "baseUrl": "https://relay.example/v2"})
        self.assertEqual((sent(), self.settings.public().get("key_elsewhere")), ("relay-key", None))
        for moved in ({**relay, "baseUrl": "https://other.example/v1"}, {**relay, "models": [{"id": "far", "baseUrl": "https://other.example/v1"}]},
                      {**relay, "models": [*relay["models"], {"id": "far", "baseUrl": "https://other.example/v1"}]}):  # Pi takes the last
            users(relay=moved)
            self.settings = self.reload()
            self.assertEqual((sent(), self.settings.public()["key_elsewhere"]), ("missing_api_key", ["pi_catalog"]))
        self.settings.save({"provider": "pi_catalog", "api_key": "other-key"})
        self.assertEqual((sent(), self.settings.public().get("key_elsewhere")), ("other-key", None))
        self.settings.save({"provider": "pi_catalog", "pi_provider": "groq"})
        self.assertEqual(sent(), "groq-key")
        users(relay=relay, groq={"baseUrl": "https://other.example/v1"})
        self.assertEqual(sent(), "missing_api_key")
        self.assertNotIn("key_urls", json.dumps([self.settings.public(), self.settings.snapshot()]))

    def test_a_mistyped_entry_in_the_users_pi_config_leaves_the_other_providers_working(self):
        self.pi_models.write_text('{"providers": {"relay": {"baseUrl": "https://relay.example/v1"}}}', encoding="utf-8")
        self.settings.save({"provider": "pi_catalog", "pi_provider": "relay", "api_key": "relay-key", "model": "far"})
        for entry in ({"models": ["far"]}, {"models": {"id": "far"}}, {"models": True}, {"baseUrl": 1}, {"baseUrl": ["https://relay.example"]},
                      {"models": [{"id": "far", "baseUrl": 1}]}):
            with self.subTest(entry=entry):
                self.pi_models.write_text(json.dumps({"providers": {"relay": entry}}), encoding="utf-8")
                self.assertTrue(self.settings.save({"provider": "deepseek", "api_key": "deepseek-key"})["backends"]["deepseek"]["has_key"])
                self.assertEqual(self.settings.snapshot()["backends"]["deepseek"]["api_key"], "deepseek-key")
                self.settings.save({"provider": "pi_catalog"})
                with self.assertRaisesRegex(ModelError, "pi_models_unreadable"):
                    self.settings.connection()

    def test_a_pi_provider_key_of_an_earlier_version_is_held_to_the_address_of_the_next_save(self):
        users = lambda url: self.pi_models.write_text(json.dumps({"providers": {"relay": {"baseUrl": url}}}), encoding="utf-8")  # noqa: E731
        users("https://relay.example/v1")
        self.settings.save({"provider": "pi_catalog", "pi_provider": "relay", "api_key": "relay-key", "model": "near"})
        stored = json.loads(self.settings.path.read_text(encoding="utf-8"))
        stored["backends"]["pi_catalog"].pop("key_urls", None)
        atomic_write_json(self.settings.path, stored)
        self.settings = self.reload()
        self.assertEqual(self.settings.connection()[2], "relay-key")
        self.settings.save({"provider": "pi_catalog", "model": "far"})
        users("https://other.example/v1")
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.reload().connection()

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
        loaded = self.reload()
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
        loaded = self.reload()
        self.assertEqual(loaded.error, "settings_unreadable")
        self.settings.path.write_text(intact, encoding="utf-8")
        loaded.save({"provider": "deepseek", "model": "deepseek-pro"})
        reread = self.reload()
        self.assertTrue(reread.public()["backends"]["openai"]["has_key"])
        self.assertEqual(reread.connection()[1]["model"], "deepseek-pro")

    def test_the_address_of_claude_code_is_saved_without_moving_pi_to_it(self):
        for fields in ({"api_key": "relay-key", "base_url": "https://relay.example"}, {"base_url": "https://api.anthropic.com"}):
            self.settings.save({"provider": "deepseek", "model": "m"})
            saved = self.settings.save({"provider": "anthropic", **fields})
            self.assertEqual((saved["provider"], saved["backends"]["anthropic"]["base_url"]), ("deepseek", fields["base_url"]))

    def test_each_pi_catalog_provider_keeps_its_own_key(self):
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

    def test_a_provider_without_a_key_in_the_app_uses_the_one_in_the_users_pi_config(self):
        self.pi_models.write_text('''{ // written by a switcher
          "providers": {
            "relay": {"baseUrl": "https://relay.example/v1", "apiKey": "relay-file-key"},
            "groq": {"apiKey": "groq-file-key"},
            "elsewhere": {"apiKey": "$RELAY_KEY"},
            "anthropic": {"baseUrl": "https://relay.example", "apiKey": "anthropic-file-key"},
          }}''', encoding="utf-8")
        for name in ("relay", "groq"):
            self.settings.save({"provider": "pi_catalog", "pi_provider": name})
            public = self.settings.public()["backends"]["pi_catalog"]
            self.assertEqual((public["has_key"], public["user_key"]), (True, True))
            _, config, key = self.settings.connection()
            self.assertEqual((config["user_key"], key), (True, ""))
        self.settings.save({"provider": "pi_catalog", "api_key": "groq-app-key"})
        self.assertFalse(self.settings.public()["backends"]["pi_catalog"]["user_key"])
        self.assertEqual(self.settings.connection()[2], "groq-app-key")
        self.settings.save({"provider": "pi_catalog", "pi_provider": "elsewhere"})
        self.assertFalse(self.settings.public()["backends"]["pi_catalog"]["has_key"])
        self.settings.save({"provider": "anthropic"})
        with self.assertRaisesRegex(ModelError, "missing_api_key"):
            self.settings.connection()
        self.settings.save({"provider": "pi_catalog", "pi_provider": "relay"})
        self.pi_models.write_text('{"providers": {"relay": {"apiKey": "relay-file-key" oops', encoding="utf-8")
        with self.assertRaises(ModelError) as failed:
            self.settings.connection()
        self.assertEqual((str(failed.exception), failed.exception.detail), ("pi_models_unreadable", None))
        self.assertFalse(self.settings.public()["backends"]["pi_catalog"]["has_key"])

    def test_a_local_compatible_api_lists_compressed_models_without_using_the_proxy(self):
        url, asked = service(self, {"/v1/models": {"data": [{"id": "local-model"}]}}, compressed=True)
        proxied = support.environment_proxy(self)
        self.settings.llm_url = url + "/v1"
        self.config("compatible", api_key="local-key")
        models = self.settings.catalog(self.no_pi)["models"]
        self.assertEqual([m["id"] for m in models], ["local-model"])
        self.assertEqual(asked, [("/v1/models", "Bearer local-key", None)])
        self.assertFalse(proxied())

    def no_pi(self, provider):
        self.fail("a compatible API lists its own models")

    PI_ROW = {"id": "gpt-known", "name": "GPT Known", "context_window": 272000, "max_tokens": 128000, "input": ["text", "image"],
              "reasoning": True, "thinking_levels": ["low", "high"], "priced": True}

    def test_the_chatgpt_list_takes_what_a_model_can_do_from_pis_openai_catalog(self):
        url, asked = service(self, {"/v1/models": {"models": [{"slug": "gpt-known", "display_name": "Known", "visibility": "list"},
                                                            {"slug": "gpt-new", "visibility": "list"}, {"slug": "gpt-hidden", "visibility": "hide"}]}})
        self.settings.save({"provider": "chatgpt"})
        self.settings.data["backends"]["chatgpt"]["base_url"] = url + "/v1"
        self.settings.auth = NS(access_token=lambda: "plan-token", saved_token=lambda: "saved-token", cancel=lambda: None)
        rows = self.settings.catalog(lambda provider: {"providers": [], "models": [self.PI_ROW]} if provider == "openai" else self.fail(provider))["models"]
        self.assertEqual(asked, [("/v1/models", "Bearer plan-token", None)])
        self.assertEqual([(row["id"], row["name"], row["context_window"], row["input"], row["thinking_levels"], row["priced"]) for row in rows],
                         [("gpt-known", "Known", 272000, ["text", "image"], ["low", "high"], None), ("gpt-new", "gpt-new", None, None, None, None)])

    def test_a_refreshed_list_adds_the_models_the_service_has_and_pi_does_not_know(self):
        url, asked = service(self, {"/v1/models": {"data": [{"id": "old", "created": 1}, {"id": "gpt-known", "created": 2}, {"id": "new", "created": 3}]},
                                   "/v1/models?limit=1000": {"data": [{"id": "claude-new", "display_name": "Claude New"}]}})
        usual = {"api": "openai-responses", "base_url": "https://api.openai.com/v1"}
        pi = lambda provider: {"providers": [{"id": "groq"}], "models": [self.PI_ROW], "usual": usual}  # noqa: E731
        self.config("openai", base_url=url + "/v1")
        self.assertEqual([m["id"] for m in self.settings.catalog(pi)["models"]], ["gpt-known"])
        self.assertEqual(asked, [])
        listed = self.settings.catalog(pi, refresh=True)
        self.assertEqual([m["id"] for m in listed["models"]], ["gpt-known", "new", "old"])
        self.assertEqual((listed["models"][0], listed["providers"]), (self.PI_ROW, [{"id": "groq"}]))
        usual["api"] = "anthropic-messages"
        self.config("anthropic", base_url=url)
        self.assertEqual([m["name"] for m in self.settings.catalog(pi, refresh=True)["models"]], ["GPT Known", "Claude New"])
        # A service of Pi's catalog is asked at the address the catalog calls it at.
        usual.update(api="openai-completions", base_url=url + "/v1")
        self.settings.save({"provider": "pi_catalog", "pi_provider": "groq"})
        self.settings.save({"provider": "pi_catalog", "pi_provider": "groq", "api_key": "groq-key"})
        self.assertEqual(len(self.settings.catalog(pi, refresh=True)["models"]), 3)
        self.assertEqual([key for _, key, _ in asked], ["Bearer secret-key", "secret-key", "Bearer groq-key"])

    def test_a_local_models_abilities_come_from_its_server_and_give_way_to_what_the_user_set(self):
        shown = {"capabilities": ["completion", "vision", "thinking"],
                 "model_info": {"general.architecture": "gemma3", "gemma3.context_length": 262144}}
        url, asked = service(self, {"/api/show": shown})
        self.settings.llm_url = url + "/v1"
        abilities = lambda settings: [settings.public()["backends"]["compatible"][key] for key in ("supports_images", "reasoning", "context_window")]  # noqa: E731
        self.settings.save({"provider": "compatible", "model": "sees"})
        self.assertEqual(asked, [])
        self.assertTrue(self.settings.read_abilities())
        self.assertEqual(asked, [("/api/show", None, {"model": "sees"})])
        self.assertEqual(abilities(self.settings), [True, True, 262144])
        self.assertFalse(self.settings.read_abilities())
        # A value of the user's own stays, the one that equals the default too.
        self.settings.save({"provider": "compatible", "supports_images": False, "context_window": 32768})
        reloaded = self.reload(llm_url=url + "/v1")
        self.assertFalse(reloaded.read_abilities())
        self.assertEqual(abilities(reloaded), [False, True, 32768])
        # Another model has none of the last one's.
        shown.update(capabilities=["completion"])
        reloaded.save({"provider": "compatible", "model": "text only"})
        self.assertEqual(abilities(reloaded), [False, False, 32768])
        self.assertFalse(reloaded.read_abilities())

    def test_a_new_server_does_not_inherit_discovered_abilities_for_the_same_model(self):
        old, new = "https://gateway.example/one/v1", "https://gateway.example/two/v1"
        settings = self.reload(llm_url=old)
        settings.save({"provider": "compatible", "model": "m", "reasoning": True})
        shown = {"supports_images": True, "context_window": 262144, "reasoning": False}
        with patch("models.model_backends.model_abilities", return_value=shown):
            self.assertTrue(settings.read_abilities())
            del settings.data["backends"]["compatible"]["abilities_url"]  # as 0.3.0 left them
            self.assertFalse(settings.read_abilities())
        self.assertTrue(self.reload(llm_url=old).connection()[1]["supports_images"])
        with patch("models.model_backends.model_abilities", return_value={}):
            for changed in (self.reload(llm_url=new), settings):
                changed.llm_url = new
                changed.read_abilities()
                config = changed.connection()[1]
                self.assertEqual((config["supports_images"], config["context_window"], config["reasoning"]),
                                 (False, 128000, True))

    def test_a_compatible_model_is_given_at_least_16384_tokens(self):
        atomic_write_json(self.settings.path, {"provider": "compatible", "backends": {"compatible": {
            "model": "m", "reasoning_effort": "", "supports_images": False, "context_window": 4096, "reasoning": False}}})
        self.assertEqual(self.reload().snapshot()["backends"]["compatible"]["context_window"], 16384)
        with self.assertRaisesRegex(ModelError, "invalid_context_window"):
            self.settings.save({"provider": "compatible", "context_window": 16383})
        url, _ = service(self, {"/api/show": {"capabilities": [], "model_info": {"llama.context_length": 8192}}})
        self.settings.llm_url = url + "/v1"
        self.settings.save({"provider": "compatible", "model": "small"})
        self.assertTrue(self.settings.read_abilities())
        self.assertEqual(self.settings.snapshot()["backends"]["compatible"]["context_window"], 16384)

    def test_a_value_saved_before_the_app_read_abilities_counts_as_the_users(self):
        url, _ = service(self, {"/api/show": {"capabilities": ["vision"], "model_info": {"llama.context_length": 262144}}})
        atomic_write_json(self.settings.path, {"provider": "compatible", "backends": {"compatible": {
            "model": "m", "reasoning_effort": "", "supports_images": False, "context_window": 16384, "reasoning": True}}})
        loaded = self.reload(llm_url=url + "/v1")
        self.assertTrue(loaded.read_abilities())
        config = loaded.public()["backends"]["compatible"]
        self.assertEqual((config["supports_images"], config["reasoning"], config["context_window"]), (True, True, 16384))
        self.assertNotIn("chosen", config)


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

    def test_a_sign_in_that_does_not_start_leaves_none_waiting(self):
        for broken, told in ((patch("models.model_auth.webbrowser.open", side_effect=OSError("no launcher")), "browser_unavailable"),
                             (patch.object(self.auth, "state", side_effect=ModelError("credential_permissions")), "credential_permissions")):
            with self.subTest(told=told):
                with broken, self.assertRaisesRegex(ModelError, told):
                    self.auth.start()
                self.assertEqual((self.auth.pending, self.auth.listener), (None, None))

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
        with patch.object(self.auth, "on_change", Mock()) as changed:
            self.auth.select(first)
        changed.assert_called_once_with()  # its engine stops waiting for the other account's quota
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

    def expire(self):
        self.assertTrue(self.finish())
        active = self.auth.data["active"]
        self.auth.data["profiles"][active]["expires_at"] = time.time() - 10
        self.auth._save()
        return active

    def test_an_expired_token_that_can_be_refreshed_counts_as_connected_and_nobody_waits_for_the_refresh(self):
        self.expire()
        asked, answer = threading.Event(), threading.Event()

        def token(_form):
            asked.set()
            self.assertTrue(answer.wait(10))
            return self.tokens(access_token="renewed")
        with patch.object(self.auth, "_token", side_effect=token):
            self.assertEqual(self.auth.saved_token(), "access")
            self.assertFalse(asked.is_set())
            got = []
            refresh = threading.Thread(target=lambda: got.append(self.auth.access_token()))
            refresh.start()
            self.assertTrue(asked.wait(10))
            seen = []
            check = threading.Thread(target=lambda: seen.append((self.auth.state()["profiles"][0]["connected"], self.auth.saved_token())))
            check.start()
            check.join(2)
            answer.set()
            refresh.join(10)
        self.assertEqual((seen, got), ([(True, "access")], ["renewed"]))

    def while_asking(self, act, look, reply):
        """(What act returned, what look had returned before act's request was answered), each in a list."""
        asked, answer, acted, looked = threading.Event(), threading.Event(), [], []

        def post(*_args, **_options):
            asked.set()
            self.assertTrue(answer.wait(10))
            return reply
        with patch("httpx.post", side_effect=post):
            acting = threading.Thread(target=lambda: acted.append(act()))
            acting.start()
            self.assertTrue(asked.wait(10))
            looking = threading.Thread(target=lambda: looked.append(look()))
            looking.start()
            looking.join(2)
            seen = list(looked)
            answer.set()
            acting.join(10)
            looking.join(10)
        return acted, seen

    def test_nobody_waits_for_the_requests_of_a_sign_in_or_a_sign_out(self):
        self.auth.start()
        state = self.auth.pending["state"]
        callback = {"state": [state], "code": ["code"], "client_id": ["issued-client"]}
        with patch.object(self.auth, "_identity", return_value=self.identity()):
            # Neither the page loaded again nor the end of the 180 s takes the sign-in from the callback that is at it.
            self.assertEqual(self.while_asking(
                lambda: self.auth.finish(callback),
                lambda: (self.auth.finish(callback), self.auth._expire(state), self.auth.state()["pending"]),
                httpx.Response(200, json=self.tokens())), ([True], [(False, None, True)]))
        [profile] = self.auth.state()["profiles"]
        self.assertTrue(profile["connected"])
        with patch("httpx.get", return_value=httpx.Response(200, json={"revocation_endpoint": ISSUER + "/revoke"})):
            self.assertEqual(self.while_asking(
                lambda: self.auth.logout(profile["id"]), lambda: self.auth.state()["profiles"][0]["connected"],
                httpx.Response(503)), ([{"revoked": False}], [False]))

    def test_a_callback_with_a_state_in_other_letters_is_another_pages(self):
        self.auth.start()
        self.assertFalse(self.auth.finish({"state": ["\u72b6\u6001"], "code": ["code"]}))
        self.assertIsNotNone(self.auth.pending)

    def test_a_token_answer_that_is_not_one_is_refused_and_the_saved_account_stays(self):
        active = self.expire()
        whole = self.tokens()
        for answer in ([whole], {**whole, "access_token": 5}, {**whole, "scope": None}, {**whole, "expires_in": "NaN"},
                       {**whole, "token_type": None}, {key: whole[key] for key in whole if key != "expires_in"}):
            with self.subTest(answer=answer), patch("httpx.post", return_value=httpx.Response(200, json=answer)):
                with self.assertRaisesRegex(ModelError, "invalid_token_response"):
                    self.auth.access_token()
                self.assertEqual(self.auth._credentials(active)["access_token"], "access")

    def test_an_answer_that_names_no_scope_grants_what_was_asked_for(self):
        self.auth.start()
        attempt, answer = dict(self.auth.pending), self.tokens()
        del answer["scope"]
        with patch.object(self.auth, "_token", return_value=answer), patch.object(self.auth, "_identity", return_value=self.identity()):
            self.assertTrue(self.auth.finish({"state": [attempt["state"]], "code": ["code"], "client_id": ["issued-client"]}))
        self.assertEqual(self.auth.access_token(), "access")

    def test_a_damaged_account_file_is_kept_aside_and_signing_in_works_again(self):
        for n, damaged in enumerate((b"{", b"null", b"{}", b'{"host_id": "h", "active": null, "profiles": [1]}'), 1):
            with self.subTest(damaged=damaged):
                self.auth.path.write_bytes(damaged)
                self.auth = ChatGPTAuth(self.tmp.name, MemorySecrets()); self.addCleanup(self.auth.cancel)
                self.assertEqual(self.auth.state()["error"], "settings_unreadable")
                aside = self.auth.path.with_name("chatgpt-auth.json.unreadable" + ("" if n == 1 else f"-{n}"))
                self.assertEqual(aside.read_bytes(), damaged)
                self.assertTrue(self.finish())
                self.assertEqual((self.auth.state()["error"], self.auth.access_token()), (None, "access"))

    def test_a_disk_that_takes_no_write_stops_no_start_and_signs_nobody_out(self):
        self.assertTrue(self.finish())
        with patch("models.model_auth.atomic_write_json", side_effect=OSError(28, "No space left on device")):
            self.assertTrue(ChatGPTAuth(self.tmp.name, self.auth.secrets).state()["profiles"][0]["connected"])
            self.auth.path.unlink()
            self.assertEqual(ChatGPTAuth(self.tmp.name, self.auth.secrets).state()["profiles"], [])

    def test_an_account_that_cannot_be_saved_leaves_nothing_of_it(self):
        full = patch("models.model_auth.atomic_write_json", side_effect=OSError(28, "No space left on device"))
        with full, self.assertLogs("models.model_auth", "ERROR"):
            self.assertFalse(self.finish())
        self.assertEqual(self.auth.secrets._values, {})
        state = self.auth.state()
        self.assertEqual((state["profiles"], state["active"], state["pending"]), ([], None, False))
        self.assertTrue(self.finish()); first = self.auth.data["active"]
        self.assertTrue(self.finish()); second = self.auth.data["active"]
        kept = dict(self.auth.secrets._values)
        with full, self.assertLogs("models.model_auth", "ERROR"):
            self.assertFalse(self.finish(first, self.identity(email="new@example.com"), access_token="new", refresh_token="new refresh"))
        self.assertEqual(self.auth.secrets._values, kept)
        with full, self.assertRaises(OSError):
            self.auth.select(first)
        state = self.auth.state()
        self.assertEqual((state["active"], [(p["id"], p["email"], p["connected"]) for p in state["profiles"]]),
                         (second, [(ident, "a@example.com", True) for ident in (first, second)]))

    def test_a_sign_in_canceled_during_its_request_connects_nothing_and_leaves_the_next_one_alone(self):
        self.auth.start()
        callback = {"state": [self.auth.pending["state"]], "code": ["code"], "client_id": ["issued-client"]}

        def again():
            self.auth.cancel()
            self.auth.start()
            return self.auth.pending
        for reply in (httpx.Response(200, json=self.tokens()), httpx.Response(400)):
            with self.subTest(status=reply.status_code), patch.object(self.auth, "_identity", return_value=self.identity()):
                done, seen = self.while_asking(lambda: self.auth.finish(callback), again, reply)
                self.assertEqual((done, len(seen)), ([False], 1))
                self.assertIs(self.auth.pending, seen[0])
                state = self.auth.state()
                self.assertEqual((state["active"], state["error"], state["profiles"]), (None, None, []))
                callback["state"] = [self.auth.pending["state"]]

    def test_an_account_whose_refresh_is_refused_is_signed_out_and_one_without_a_network_is_not(self):
        self.expire()
        for code, connected in (("auth_unavailable", True), ("sign_in_required", False)):
            with self.subTest(code=code), patch.object(self.auth, "_token", side_effect=ModelError(code)):
                with self.assertRaisesRegex(ModelError, code):
                    self.auth.access_token()
                self.assertEqual(self.auth.state()["profiles"][0]["connected"], connected)
        with self.assertRaisesRegex(ModelError, "sign_in_required"):
            self.auth.saved_token()

    def test_an_account_signed_out_during_its_refresh_stays_signed_out(self):
        active = self.expire()

        def token(_form):
            with patch("httpx.get", side_effect=httpx.ConnectError("offline")):
                self.auth.logout(active)
            return self.tokens(access_token="renewed")
        with patch.object(self.auth, "_token", side_effect=token), self.assertRaisesRegex(ModelError, "sign_in_required"):
            self.auth.access_token()
        self.assertEqual((self.auth._credentials(active), self.auth.state()["profiles"][0]["connected"]), ({}, False))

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
    def test_only_the_ui_token_reaches_the_model_settings_and_no_answer_holds_the_key(self):
        with tempfile.TemporaryDirectory() as directory:
            server = AgentdServer(("127.0.0.1", 0), "hook", "ui", events_token="events")
            give_stores(self, server)
            server.models = ModelSettings(directory, MemorySecrets())
            server.character_agent = support.KernelLines(server)
            self.addCleanup(server.server_close)
            for token in ("hook", "events", "wrong"):
                self.assertEqual(support.fetch(server, "GET", "/model/settings", token=token)[0], 401)
                self.assertEqual(support.fetch(server, "POST", "/model/settings", {"provider": "openai"}, token)[0], 401)
                self.assertEqual(support.fetch(server, "POST", "/model/chatgpt/start", {}, token)[0], 401)
            status, data = support.fetch(server, "POST", "/model/settings",
                                         {"provider": "openai", "api_key": "private", "model": "test"})
            self.assertEqual(status, 200)
            self.assertNotIn("private", json.dumps(data))

    def test_saving_a_local_model_answers_with_what_its_server_says_it_can_do(self):
        url, _ = service(self, {"/api/show": {"capabilities": ["vision"], "model_info": {"llama.context_length": 262144}}})
        with tempfile.TemporaryDirectory() as directory:
            server = AgentdServer(("127.0.0.1", 0), "hook", "ui", events_token="events")
            give_stores(self, server)
            server.models = ModelSettings(directory, MemorySecrets(), llm_url=url + "/v1")
            server.character_agent = support.KernelLines(server)
            self.addCleanup(server.server_close)
            _, data = support.fetch(server, "POST", "/model/settings", {"provider": "compatible", "model": "sees"})
        saved = data["backends"]["compatible"]
        self.assertEqual((saved["supports_images"], saved["reasoning"], saved["context_window"]), (True, False, 262144))

    def test_connection_tests_count_toward_the_daily_budget_and_no_background_cap(self):
        from api.settings import SettingsMixin
        from character_agent.engine import Engine
        from infra.store import open_store
        from models.usage import NO_LIMITS, PURPOSES, UsageMeter
        tests = PURPOSES["memory_extract"].day
        main = {"backend": "pi", "provider": "", "model": "", "effort": None, "auth_source": "api_key"}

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
            handler.json = lambda status, body: (status, body)
            handler.server = NS(usage=meter, models=True, character_agent=NS(
                engine=NS(meter=functools.partial(Engine.meter, NS(account=lambda config: ('deepseek', 'pi_api_key'), server=NS(usage=meter), settings=NS(runs_here=lambda engine: False))), config=lambda wait: main, route_error=lambda config: None,
                _pi_connection=lambda config: {"provider": "deepseek", "auth_source": "api_key"}, mended=lambda: None,
                _session_factory=lambda definitions, config, actor_id, native_tools, retry: Session())))
            for _ in range(tests):
                self.assertEqual(handler._model_test(body={})[0], 200)
            self.assertIsNone(meter.refusal("memory_extract"))
            today = meter.today()
            self.assertEqual(today["by_call"]["model_test"]["calls"], tests)
            self.assertAlmostEqual(today["cost_usd"], 0.01 * tests)
            capped = UsageMeter(db, limits=lambda: {**NO_LIMITS, "daily_budget_usd": 0.1})
            self.assertEqual((capped.today()["over_daily_cap"], capped.refusal("memory_extract")), (True, "usage_cap"))
