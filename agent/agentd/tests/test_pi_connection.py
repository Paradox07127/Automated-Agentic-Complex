"""Pi without a runtime provider uses the 「pi 账号与凭据」 connection; fake credentials only."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.secrets import MemorySecrets, ModelError
from character_agent.harness.pi_transport import list_models
from character_agent.harness.registry import HARNESSES
from character_agent.harness.transport import HarnessError, join_reapers
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import DEFAULTS, RuntimeSettings
from models.model_backends import ModelSettings

# Fake runner: records every frame and its environment, answers ready and result.
FAKE_RUNNER = r'''
import json, os, sys
# The runner environment names its temporary directory TMPDIR on POSIX, TEMP on Windows.
log = os.path.join(os.environ.get("TMPDIR") or os.environ["TEMP"], "..", "frames.jsonl")
seq = 0
def emit(**frame):
    global seq; seq += 1
    sys.stdout.write(json.dumps({"v": 1, "seq": seq, **frame}) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    message = json.loads(line)
    with open(log, "a") as out: out.write(json.dumps({"frame": message, "env": dict(os.environ)}) + "\n")
    if message["type"] == "init":
        native = message["config"]["native_tools"]
        emit(type="ready", backend="pi", session_id="s", tool_names=[], tool_inventory_verified=True,
             model=message["config"]["model"], provider=message["config"]["provider"], sdk_version="9.9.9-fake",
             builtin_tools=["read", "write"] if native else [], builtin_tools_unavailable={"grep": "rg_not_found"} if native else {},
             shell={"bash": "/bin/bash" if native else None, "powershell": None},
             tool_approval=native and message["config"]["tool_approval"],
             workspace_dir=message["config"]["workspace_dir"] if native else None,
             capabilities={"cancel": "native", "tool_injection": "in_process", "builtin_tools": "disabled_verified",
                           "system_prompt": "native", "usage": "tokens", "event_scope": "session", "native_questions": False})
    elif message["type"] == "query":
        emit(type="result", run_id=message["run_id"], success=True, subtype="success", final_text="ok")
    elif message["type"] == "close":
        break
'''


class FakeAuth:
    """ChatGPT sign-in whose token changes on every read, like a refresh."""
    def __init__(self, connected=True):
        self.connected, self.issued = connected, []

    def access_token(self):
        if not self.connected:
            raise ModelError("sign_in_required")
        self.issued.append(f"chatgpt-token-{len(self.issued) + 1}")
        return self.issued[-1]

    def state(self):
        return {"profiles": [{"connected": self.connected}]}


class PiConnectionCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.models = ModelSettings(self.root / "models", MemorySecrets(), llm_url="http://127.0.0.1:11434/v1")
        self.auth = self.models.auth = FakeAuth()
        site = self.root / "harness.pi"
        node = site / ("node/node.exe" if sys.platform == "win32" else "node/bin/node")
        node.parent.mkdir(parents=True); node.write_text("", encoding="utf-8")
        package = site / "pi-runtime/node_modules/@earendil-works/pi-coding-agent"
        package.mkdir(parents=True); (package / "package.json").write_text("{}", encoding="utf-8")
        self.rows = []
        c = self.controller = CharacterAgentController.__new__(CharacterAgentController)
        c.server = SimpleNamespace(models=self.models)
        c.state_dir = self.root / "personal"
        c.settings = RuntimeSettings(c.state_dir)
        c.settings.data["workspace_dir"] = str(self.root / "workspace")
        c.harness_sites = {"harness.pi": str(site)}
        c.session_factory_override = c.credential_override = None
        c._auto_chosen = False
        c._pi_facts, c._pi_prices = None, {}
        c.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {"runtimes": self.rows, "scanned_at": 0})

    def tearDown(self):
        # A runner still open holds files in the directory, and Windows refuses to delete them.
        join_reapers()
        self.tmp.cleanup()

    def use(self, provider, api_key=None, **backend):
        self.models.save({"provider": provider, **backend})
        if api_key is not None:
            self.models.save({"provider": provider, "api_key": api_key})

    def config(self, **changes):
        return {**DEFAULTS, **changes}


class MappingTests(PiConnectionCase):
    def test_runtime_provider_reads_its_own_backend_key_never_the_compatible_one(self):
        self.use("compatible", api_key="fake-compatible-key")
        for provider, url in (("deepseek", "https://api.deepseek.com"), ("xai", "https://api.x.ai/v1")):
            with self.subTest(provider=provider):
                config = self.config(provider=provider, model="m", auth_source="api_key")
                with self.assertRaisesRegex(ValueError, "missing_provider_api_key"):
                    self.controller._credential(config)
                self.use(provider, api_key="fake-" + provider + "-key")
                self.assertEqual(self.controller._credential(config), "fake-" + provider + "-key")
                self.assertEqual(self.controller._pi_connection(config),
                                 {"provider": provider, "auth_source": "api_key", "base_url": url})

    def test_an_explicit_provider_sends_its_key_only_to_its_saved_endpoint(self):
        for provider, url in (("openai", "https://gateway.example/openai/v1"), ("anthropic", "https://gateway.example/anthropic")):
            with self.subTest(provider=provider):
                self.use(provider, api_key="fake-" + provider + "-key", base_url=url)
                config = self.config(provider=provider, model="m", auth_source="api_key")
                self.assertEqual(self.controller._pi_connection(config),
                                 {"provider": provider, "auth_source": "api_key", "base_url": url})

    def test_compatible_without_the_llm_url_is_off(self):
        self.use("compatible", api_key="fake-compatible-key", model="local-model")
        self.models.llm_url = None
        for config in (self.config(), self.config(provider="compatible", auth_source="local_no_auth")):
            with self.subTest(provider=config["provider"]), self.assertRaisesRegex(ValueError, "llm_service_off"):
                self.controller._pi_connection(config)


class CatalogPriceTests(PiConnectionCase):
    def test_only_pi_stops_a_run_at_the_cost_limit(self):
        self.assertEqual({key: h.cost_limit_supported for key, h in HARNESSES.items()},
                         {"codex": False, "pi": True, "acp": False, "claude": False})


class SavedProviderTests(PiConnectionCase):
    def test_pi_route_never_walks_to_another_keyed_provider(self):
        self.models.save({"provider": "openai", "model": "gpt-5.5", "api_key": "fake-openai-key"})
        self.models.save({"provider": "deepseek"})
        with self.assertRaisesRegex(ValueError, "pi_connection_missing"):
            self.controller._pi_route(self.config())

    def test_pi_route_says_why_a_saved_connection_does_not_read(self):
        self.use("openai", api_key="fake-openai-key", model="gpt-5.5")
        self.models.broken["openai"] = {"model": 5}
        with self.assertRaisesRegex(ValueError, "^settings_unreadable$"):
            self.controller._pi_route(self.config())
        # Pi is no choice to keep then, as with no connection at all: a logged-in Codex is taken.
        codex = {"backend": "codex", "entry_supported": True, "authenticated": True}
        with patch.object(self.controller, "available_backends", return_value=[{"id": "pi", "available": True}]), \
                patch.object(self.controller, "installed_runtimes", return_value=[codex]), \
                patch.object(self.controller.settings, "apply_default") as chosen:
            self.controller._auto_select(refresh=True)
        self.assertEqual(chosen.call_args.args[0]["backend"], "codex")


class SessionTests(PiConnectionCase):
    def test_every_query_carries_the_current_token_and_nothing_reads_pi_login(self):
        self.use("chatgpt", model="gpt-5.5")
        runner = self.root / "fake_runner.py"; runner.write_text(FAKE_RUNNER, encoding="utf-8")
        config = self.config(runtime_source="local", executable=sys.executable)
        session = self.controller._session_factory([], config)
        session.runner_path = runner
        try:
            for run in ("run-1", "run-2"):
                events = list(session.stream("hi", system_prompt="You are Mira.", run_id=run))
                self.assertTrue(events[-1]["success"], events)
        finally:
            session.close()
        records = [json.loads(line) for line in (self.controller.state_dir / "character-agent/runner/pi/frames.jsonl")
                   .read_text(encoding="utf-8").splitlines()]
        frames = [r["frame"] for r in records]
        init = next(f for f in frames if f["type"] == "init")
        queries = [f for f in frames if f["type"] == "query"]
        self.assertEqual((init["config"]["provider"], init["config"]["api"], init["config"]["base_url"]),
                         ("chatgpt", "openai-responses", "https://api.openai.com/v1"))
        self.assertNotIn("auth_file", init["config"])
        self.assertEqual([q["api_key"] for q in queries], self.auth.issued[-2:])
        self.assertNotEqual(queries[0]["api_key"], queries[1]["api_key"])
        pi_home = str(Path.home() / ".pi")
        for record in records:
            # Only the user's own mcp.json and Skills directories may name ~/.pi; Pi's login there is never passed.
            config = {k: v for k, v in record["frame"].get("config", {}).items() if k not in ("user_agent_dir", "skill_dirs")}
            self.assertNotIn(pi_home, json.dumps({**record, "frame": {**record["frame"], "config": config}}))
            self.assertNotEqual(record["env"]["HOME"], str(Path.home()))

    def compatible_queries(self, ready):
        """Two queries on a compatible session whose ensurer answers `ready`: (ensurer calls, results, query frames)."""
        self.use("compatible", api_key="fake-compatible-key", model="local-model")
        calls = []
        self.models.llm_ensurer = SimpleNamespace(request=lambda: calls.append("request"),
                                                  wait_ready=lambda timeout: calls.append(timeout) or ready)
        runner = self.root / "fake_runner.py"; runner.write_text(FAKE_RUNNER, encoding="utf-8")
        session = self.controller._session_factory([], self.config(runtime_source="local", executable=sys.executable))
        session.runner_path = runner
        results = []
        try:
            for run in ("run-1", "run-2"):
                try:
                    results.append(list(session.stream("hi", system_prompt="You are Mira.", run_id=run))[-1]["success"])
                except HarnessError as error:
                    results.append(error.code)
        finally:
            session.close()
        log = self.controller.state_dir / "character-agent/runner/pi/frames.jsonl"
        frames = [json.loads(line)["frame"] for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []
        return calls, results, [f for f in frames if f["type"] == "query"]

    def test_a_failed_llm_ensure_sends_no_query(self):
        calls, results, queries = self.compatible_queries(False)
        self.assertEqual((calls, results, queries), (["request", 0.1] * 2, ["llm_ensure_failed"] * 2, []))

    def test_a_cancel_ends_the_llm_ensure_wait_without_a_query(self):
        self.use("compatible", api_key="fake-compatible-key", model="local-model")
        waiting, release = threading.Event(), threading.Event()
        def wait_ready(timeout):
            waiting.set()
            release.wait(timeout)
            return False
        self.models.llm_ensurer = SimpleNamespace(request=lambda: None, wait_ready=wait_ready)
        self.addCleanup(release.set)
        runner = self.root / "fake_runner.py"; runner.write_text(FAKE_RUNNER, encoding="utf-8")
        session = self.controller._session_factory([], self.config(runtime_source="local", executable=sys.executable))
        session.runner_path = runner
        self.addCleanup(session.close)
        cancel, results = threading.Event(), []
        def run():
            try:
                results.append(list(session.stream("hi", system_prompt="You are Mira.", run_id="run-1", cancelled=cancel)))
            except HarnessError as error:
                results.append(error.code)
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        self.assertTrue(waiting.wait(5))
        cancel.set()
        thread.join(1)
        self.assertFalse(thread.is_alive())
        self.assertEqual(results[0][-1], {"type": "result", "success": False, "subtype": "cancelled", "run_id": "run-1"})
        log = self.controller.state_dir / "character-agent/runner/pi/frames.jsonl"
        frames = [json.loads(line)["frame"] for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []
        self.assertEqual([f for f in frames if f["type"] == "query"], [])


class PiRunnerOutputTests(unittest.TestCase):
    def test_a_catalog_runner_printing_a_non_object_fails_and_releases_its_process_tree(self):
        with tempfile.TemporaryDirectory() as directory:
            runner = Path(directory) / "catalog_runner.py"
            runner.write_text("import sys\nsys.stdin.readline()\nprint('[]', flush=True)\nsys.stdin.read()\n",
                              encoding="utf-8")
            with patch("character_agent.harness.pi_transport.RUNNER", runner), \
                    patch("character_agent.harness.pi_transport.release_group") as release, \
                    self.assertRaisesRegex(ValueError, "pi_runner_error"):
                list_models(sys.executable, directory, Path(directory) / "state", "groq")
        release.assert_called_once()


if __name__ == "__main__":
    unittest.main()
