"""GET /character/models: each kernel's own model and effort list, read with the login its sessions use."""
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from types import MethodType, SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import acp_agents, model_list
from character_agent.integration import CharacterAgentController
from character_agent.routes import http
from character_agent.services.settings import RuntimeSettings
from infra import paths

FIXTURES = Path(__file__).resolve().parent / "fixtures"
POSIX_FAKES = sys.platform == "win32"
# A Codex CLI: `debug models --bundled` lists gpt-a and gpt-b; the app-server answers initialize, account/read (signed
# in unless FAKE_CODEX_SIGNED_IN=0) and model/list in two pages, the second with gpt-c, which is not bundled.
FAKE_CODEX = r'''
import json, os, sys
if os.environ.get("FAKE_CODEX_LOG"):
    with open(os.environ["FAKE_CODEX_LOG"], "a") as log:
        log.write(json.dumps({"argv": sys.argv[1:], "codex_home": os.environ.get("CODEX_HOME"), "cwd": os.getcwd(),
                              "key": os.environ.get("AAC_CODEX_API_KEY")}) + "\n")
if sys.argv[1:4] == ["debug", "models", "--bundled"]:
    if os.environ.get("FAKE_CODEX_BUNDLED") == "fail": sys.exit(1)
    print(json.dumps({"models": [{"slug": "gpt-a"}, {"slug": "gpt-b"}]})); sys.exit(0)
efforts = [{"reasoningEffort": e, "description": e} for e in ("low", "medium", "high", "xhigh", "max", "ultra")]
rows = [{"id": "gpt-a", "model": "gpt-a", "displayName": "GPT A", "isDefault": True, "hidden": False,
         "supportedReasoningEfforts": efforts, "defaultReasoningEffort": "low"},
        {"id": "gpt-b", "model": "gpt-b", "displayName": "GPT B", "isDefault": False, "hidden": False,
         "supportedReasoningEfforts": [], "defaultReasoningEffort": "ultra"},
        {"id": "gpt-c", "model": "gpt-c", "displayName": "GPT C", "isDefault": False, "hidden": False,
         "supportedReasoningEfforts": efforts, "defaultReasoningEffort": "low"}]
for raw in sys.stdin:
    m = json.loads(raw)
    if "id" not in m:
        continue
    result = {}
    if m["method"] == "account/read":
        signed = os.environ.get("FAKE_CODEX_SIGNED_IN", "1") == "1"
        result = {"account": {"type": "chatgpt"} if signed else None, "requiresOpenaiAuth": True}
    elif m["method"] == "model/list":
        second = m["params"].get("cursor") == "p2"
        result = {"data": rows[2:] if second else rows[:2], "nextCursor": None if second else "p2"}
    sys.stdout.write(json.dumps({"id": m["id"], "result": result}) + "\n"); sys.stdout.flush()
'''


class KernelCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "cli.jsonl"

    def script(self, name, source, **env):
        exports = "".join(f"export {k}={v}\n" for k, v in env.items())
        path = self.bin / name
        path.write_text(f"#!/bin/sh\n{exports}exec {sys.executable} -I -B {source} \"$@\"\n", encoding="utf-8")
        path.chmod(0o755)
        return str(path)

    def codex(self, name="codex", **env):
        source = self.root / "fake_codex.py"
        source.write_text(FAKE_CODEX, encoding="utf-8")
        return self.script(name, source, FAKE_CODEX_LOG=self.log, **env)

    def integration(self, cli, **settings):
        state = self.root / "state"
        values = RuntimeSettings(state)
        values.save(settings)
        return SimpleNamespace(state_dir=state, settings=values, server=SimpleNamespace(models=None),
                               _selected_runtime=lambda config: {"entry_supported": True, "path": cli},
                               logins=SimpleNamespace(home=lambda backend: self.root / "login" / backend),
                               _credential=lambda config: "sk-fixture")

    def listed(self, integration, kernel, acp_agent=None):
        return model_list.listing(integration, model_list.kernel_config(integration.settings.snapshot(), kernel, acp_agent))

    def logged(self):
        with open(self.log, encoding="utf-8") as f:
            return [json.loads(line) for line in f]


GPT_A = {"id": "gpt-a", "name": "GPT A", "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": "low",
         "default": True}
GPT_B = {"id": "gpt-b", "name": "GPT B", "efforts": [], "default_effort": None, "default": False}


@unittest.skipIf(POSIX_FAKES, "the fake CLIs are /bin/sh scripts")
class CodexListingTest(KernelCase):
    def test_lists_the_bundled_models_of_model_list_with_their_efforts(self):
        cli = self.codex()
        with mock.patch.dict(os.environ, {"CODEX_HOME": str(self.root / "user-codex")}):
            rows = self.listed(self.integration(cli, backend="codex", runtime_source="local"), "codex")
        self.assertEqual(rows, [GPT_A, GPT_B])
        bundled, server = self.logged()
        self.assertEqual(bundled["argv"], ["debug", "models", "--bundled"])
        self.assertEqual(server["argv"][-3:], ["app-server", "--listen", "stdio://"])
        # The session's own CODEX_HOME, and no state or log directory of the listing's own.
        self.assertEqual({entry["codex_home"] for entry in (bundled, server)}, {str(self.root / "user-codex")})
        settings = [value.split("=", 1)[0] for value in server["argv"][1:-3:2]]
        self.assertFalse({"sqlite_home", "log_dir", "model_provider"} & set(settings))

    def test_a_product_login_and_an_api_key_list_in_the_profile_their_session_uses(self):
        cli = self.codex()
        self.listed(self.integration(cli, backend="codex", runtime_source="local", auth_source="product_login"), "codex")
        self.assertEqual(self.logged()[-1]["codex_home"], str(self.root / "login" / "codex"))
        self.listed(self.integration(cli, backend="codex", runtime_source="local", auth_source="api_key"), "codex")
        server = self.logged()[-1]
        self.assertEqual((server["codex_home"], server["key"]),
                         (str((paths.runner(self.root / "state") / "codex" / "codex").resolve()), "sk-fixture"))
        self.assertIn('model_provider="endfield_api"', server["argv"])

    def test_a_signed_out_codex_a_missing_cli_and_a_failed_catalog_are_reported(self):
        for cli, code in ((self.codex("signed-out", FAKE_CODEX_SIGNED_IN=0), "auth_required"),
                          (str(self.root / "missing" / "codex"), "runtime_unavailable"),
                          (self.codex("no-catalog", FAKE_CODEX_BUNDLED="fail"), "models_unavailable")):
            with self.subTest(code=code), self.assertRaisesRegex(ValueError, f"^{code}$"):
                self.listed(self.integration(cli, backend="codex", runtime_source="local"), "codex")


@unittest.skipIf(POSIX_FAKES, "the fake CLIs are /bin/sh scripts")
class ClaudeListingTest(KernelCase):
    def test_lists_the_initialize_models_and_marks_the_one_the_default_row_resolves_to(self):
        cli = self.script("claude", FIXTURES / "fake_claude_cli.py", FAKE_CLAUDE_LOG=self.log)
        rows = self.listed(self.integration(cli), "claude")
        self.assertEqual(rows, [
            {"id": "opus", "name": "Opus", "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": None,
             "default": False},
            {"id": "sonnet", "name": "Sonnet", "efforts": ["low", "medium", "high", "max"], "default_effort": None,
             "default": True},
            {"id": "claude-fake-1", "name": "Fake 1", "efforts": [], "default_effort": None, "default": False}])
        argv = next(entry for entry in self.logged() if entry["event"] == "argv")["argv"]
        self.assertNotIn("--mcp-config", argv)
        self.assertIn("--no-session-persistence", argv)

    def test_a_signed_out_cli_is_auth_required(self):
        cli = self.script("claude", FIXTURES / "fake_claude_cli.py", FAKE_CLAUDE_TOKEN_SOURCE="none")
        with self.assertRaisesRegex(ValueError, "^auth_required$"):
            self.listed(self.integration(cli), "claude")


@unittest.skipIf(POSIX_FAKES, "the fake ACP agent is a /bin/sh script")
class AcpListingTest(KernelCase):
    def setUp(self):
        super().setUp()
        for patch in (mock.patch.object(acp_agents, "SEARCH_DIRS", ()), mock.patch.dict(os.environ, {"PATH": str(self.bin)})):
            patch.start()
            self.addCleanup(patch.stop)

    def test_lists_the_model_option_with_the_sessions_thought_levels(self):
        self.script("claude-agent-acp", FIXTURES / "fake_acp_agent.py", FAKE_ACP_SESSION="levels")
        rows = self.listed(self.integration(None), "acp", "claude-acp")
        self.assertEqual(rows, [
            {"id": "fake-small", "name": "Small", "efforts": ["low", "medium", "high"], "default_effort": "medium",
             "default": True},
            {"id": "fake-large", "name": "Large", "efforts": ["low", "medium", "high"], "default_effort": "medium",
             "default": False}])
        self.script("claude-agent-acp", FIXTURES / "fake_acp_agent.py", FAKE_ACP_SESSION="dsh")
        rows = self.listed(self.integration(None), "acp", "claude-acp")
        self.assertEqual([(r["name"], r["efforts"], r["default_effort"], r["default"]) for r in rows],
                         [("deepseek-v4-flash", ["low", "high", "max"], "high", True),
                          ("deepseek-v4-pro", ["low", "high", "max"], "high", False)])
        self.assertEqual(rows[1]["id"], '["deepseek-official","deepseek-v4-pro"]')

    def test_a_missing_agent_is_runtime_unavailable(self):
        with self.assertRaisesRegex(ValueError, "^runtime_unavailable$"):
            self.listed(self.integration(None), "acp", "claude-acp")


class PiListingTest(KernelCase):
    def test_lists_the_saved_providers_catalog_with_its_thinking_levels(self):
        catalog = {"providers": [], "models": [
            {"id": "gpt-5.5", "name": "GPT-5.5", "thinking_levels": ["off", "minimal", "low", "medium", "high", "xhigh"]},
            {"id": "small", "name": "", "thinking_levels": None}]}
        integration = self.integration(None)
        integration.server.models = SimpleNamespace(catalog=lambda pi_models: catalog)
        integration._model = lambda config: "gpt-5.5"
        self.assertEqual(self.listed(integration, "pi"), [
            {"id": "gpt-5.5", "name": "GPT-5.5", "efforts": ["low", "medium", "high", "xhigh"], "default_effort": None,
             "default": True},
            {"id": "small", "name": "small", "efforts": [], "default_effort": None, "default": False}])
        integration.server.models = None
        with self.assertRaisesRegex(ValueError, "^models_unavailable$"):
            self.listed(integration, "pi")


class KernelModelsRouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.listings = []
        self.controller = SimpleNamespace(settings=RuntimeSettings(self.tmp.name), _kernel_models={}, _lock=threading.RLock())
        self.controller.kernel_models = MethodType(CharacterAgentController.kernel_models, self.controller)

    def listing(self, integration, config):
        self.listings.append((config["backend"], config["acp_agent"], config["auth_source"]))
        if self.failure:
            raise ValueError(self.failure)
        return [GPT_A]

    def get(self, query):
        replies = []
        server = SimpleNamespace(ui_token="token", resetting=False, closing=False, character_agent=self.controller)
        handler = SimpleNamespace(path="/character/models" + query, server=server, auth=lambda token: token == "token",
                                  json=lambda status, data: replies.append((status, data)))
        with mock.patch.object(model_list, "listing", self.listing):
            self.assertTrue(http.route(handler, "GET", "/character/models"))
        [reply] = replies
        return reply

    def test_reply_is_the_kernels_rows_and_is_kept_until_refreshed(self):
        self.failure = None
        status, body = self.get("?kernel=codex")
        self.assertEqual(status, 200)
        self.assertEqual(set(body), {"kernel", "models", "listed_at"})
        self.assertEqual((body["kernel"], body["models"]), ("codex", [GPT_A]))
        self.assertIsInstance(body["listed_at"], float)
        self.assertEqual(self.get("?kernel=codex"), (200, body))
        self.assertEqual(len(self.listings), 1)
        self.assertEqual(self.get("?kernel=codex&refresh=1")[0], 200)
        self.assertEqual(len(self.listings), 2)
        self.get("?kernel=acp&acp_agent=claude-acp")
        self.assertEqual(self.listings[-1], ("acp", "claude-acp", "existing_login"))
        with mock.patch.object(model_list, "CACHE_SECONDS", 0):
            self.get("?kernel=codex")
        self.assertEqual(len(self.listings), 4)

    def test_a_changed_auth_source_lists_again(self):
        self.failure = None
        self.controller.settings.save({"backend": "codex", "runtime_source": "local"})
        self.get("?kernel=codex")
        self.controller.settings.save({"backend": "codex", "runtime_source": "local", "auth_source": "product_login"})
        self.get("?kernel=codex")
        self.assertEqual([auth for _, _, auth in self.listings], ["existing_login", "product_login"])

    def test_listing_failures_and_bad_queries_are_errors(self):
        for code in ("runtime_unavailable", "auth_required", "models_unavailable"):
            self.failure = code
            with self.subTest(code=code):
                self.assertEqual(self.get("?kernel=claude&refresh=1"), (503, {"error": code}))
        self.failure = None
        self.listings.clear()
        for query, code in (("", "invalid_kernel"), ("?kernel=gemini", "invalid_kernel"),
                            ("?kernel=acp", "invalid_acp_agent"), ("?kernel=acp&acp_agent=no-such", "invalid_acp_agent"),
                            ("?kernel=codex&acp_agent=claude-acp", "invalid_acp_agent"),
                            ("?kernel=codex&refresh=yes", "invalid_query"), ("?kernel=codex&kernel=pi", "invalid_query"),
                            ("?kernel=codex&model=x", "invalid_query")):
            with self.subTest(query=query):
                self.assertEqual(self.get(query), (400, {"error": code}))
        self.assertEqual(self.listings, [])


if __name__ == "__main__":
    unittest.main()
