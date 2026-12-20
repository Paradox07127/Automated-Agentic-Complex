"""GET /character/models: each kernel's own model and effort list, read with the login its sessions use."""
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import MethodType, SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.harness import model_list
from character_agent.integration import CharacterAgentController
from character_agent.routes import http
from character_agent.services.settings import RuntimeSettings
from infra import paths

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
        return SimpleNamespace(state_dir=state, settings=values, server=SimpleNamespace(models=SimpleNamespace(snapshot=lambda: {"backends": {}})),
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


@unittest.skipIf(POSIX_FAKES, "the fake CLIs are /bin/sh scripts")
class CodexListingTest(KernelCase):
    def test_a_product_login_and_an_api_key_list_in_the_profile_their_session_uses(self):
        cli = self.codex()
        self.listed(self.integration(cli, backend="codex", runtime_source="local", auth_source="product_login"), "codex")
        self.assertEqual(self.logged()[-1]["codex_home"], str(self.root / "login" / "codex"))
        self.listed(self.integration(cli, backend="codex", runtime_source="local", auth_source="api_key"), "codex")
        server = self.logged()[-1]
        self.assertEqual((server["codex_home"], server["key"]),
                         (str((paths.runner(self.root / "state") / "codex" / "codex").resolve()), "sk-fixture"))
        self.assertIn('model_provider="agentic_complex_api"', server["argv"])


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
