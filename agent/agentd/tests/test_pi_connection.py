"""Pi without a runtime provider uses the 「pi 账号与凭据」 connection; fake credentials only."""
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.secrets import MemorySecrets, ModelError
from infra.store import open_store
from character_agent.harness import registry
from character_agent.harness.transport import HarnessError, join_reapers
from character_agent.engine import Engine
from character_agent.services.settings import DEFAULTS, RuntimeSettings
from models.model_backends import ModelSettings
from models.usage import NO_LIMITS, UsageMeter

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
             workspace_dir=message["config"]["workspace_dir"] if native else None)
    elif message["type"] == "query":
        emit(type="result", run_id=message["run_id"], success=True, subtype="success", text="ok")
    elif message["type"] == "close":
        break
'''


class FakeAuth:
    """ChatGPT sign-in whose token changes on every read, like a refresh; offline: how many reads find no network."""
    def __init__(self, connected=True):
        self.connected, self.issued, self.offline = connected, [], 0

    def access_token(self):
        if self.offline:
            self.offline -= 1
            raise ModelError("auth_unavailable")
        if not self.connected:
            raise ModelError("sign_in_required")
        self.issued.append(f"chatgpt-token-{len(self.issued) + 1}")
        return self.issued[-1]

    def saved_token(self):
        if not self.connected:
            raise ModelError("sign_in_required")
        return "saved-token"

    def state(self):
        return {"profiles": [{"connected": self.connected}]}


class PiConnectionCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        # A runner still open holds files in the directory, and Windows refuses to delete them.
        self.addCleanup(join_reapers)
        self.root = Path(tmp.name)
        self.models = ModelSettings(self.root / "models", MemorySecrets(), llm_url="http://127.0.0.1:11434/v1")
        self.auth = self.models.auth = FakeAuth()
        site = self.root / "harness.pi"
        node = site / ("node/node.exe" if sys.platform == "win32" else "node/bin/node")
        node.parent.mkdir(parents=True); node.write_text("", encoding="utf-8")
        package = site / "pi-runtime/node_modules/@earendil-works/pi-coding-agent"
        package.mkdir(parents=True); (package / "package.json").write_text("{}", encoding="utf-8")
        self.rows = []
        c = self.engine = Engine.__new__(Engine)
        c.server = SimpleNamespace(models=self.models, runtime_notice=None)
        c.state_dir = self.root / "personal"
        c.settings = RuntimeSettings(c.state_dir, lambda *_: None)
        c.settings.data["workspace_dir"] = str(self.root / "workspace")
        c.harness_sites = {"harness.pi": str(site)}
        c.session_factory_override = None
        c._auto_chosen = False
        c._pi_facts, c._served = None, {}
        c.discovery = SimpleNamespace(scan=lambda **_: {"runtimes": self.rows, "scanned_at": 0})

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
                    self.engine._credential(config)
                self.use(provider, api_key="fake-" + provider + "-key")
                self.assertEqual(self.engine._credential(config), "fake-" + provider + "-key")
                self.assertEqual(self.engine._pi_connection(config),
                                 {"provider": provider, "auth_source": "api_key", "base_url": url})

    def test_a_service_whose_key_is_gone_does_not_send_her_to_the_codex_that_is_signed_in(self):
        self.auth.connected = False
        self.rows.append({"backend": "codex", "path": "/bin/codex", "entry_supported": True, "authenticated": True, "auth_method": "chatgpt"})
        for provider, backend in (("deepseek", "pi"), ("chatgpt", "codex")):
            with self.subTest(provider=provider), patch.object(self.engine, "_pi_available", return_value=True), \
                    patch("character_agent.engine.plugins.on", return_value=True):
                self.use(provider)
                self.engine._auto_select(refresh=True)
                self.assertEqual(self.engine.settings.snapshot()["backend"], backend)

    def test_a_compatible_api_runs_without_a_key_at_any_address_the_user_says_needs_none(self):
        self.use("compatible", api_key="fake-key", model="m")
        for url in ("http://127.0.0.1:11434/v1", "http://192.168.1.5:11434/v1", "https://gateway.example/v1"):
            with self.subTest(url=url):
                self.models.llm_url = url
                connection = self.engine._session_factory([], self.config(auth_source="local_no_auth")).config
                self.assertEqual((connection.auth_source, connection.base_url, connection.api_key), ("none", url, ""))

    def test_an_explicit_provider_sends_its_key_only_to_its_saved_endpoint(self):
        for provider, url in (("openai", "https://gateway.example/openai/v1"), ("anthropic", "https://gateway.example/anthropic")):
            with self.subTest(provider=provider):
                self.use(provider, api_key="fake-" + provider + "-key", base_url=url)
                config = self.config(provider=provider, model="m", auth_source="api_key")
                self.assertEqual(self.engine._pi_connection(config),
                                 {"provider": provider, "auth_source": "api_key", "base_url": url})


class SavedProviderTests(PiConnectionCase):
    def test_pi_route_never_walks_to_another_keyed_provider(self):
        self.models.save({"provider": "openai", "model": "gpt-5.5", "api_key": "fake-openai-key"})
        self.models.save({"provider": "deepseek"})
        with self.assertRaisesRegex(ValueError, "pi_connection_missing"):
            self.engine._pi_route(self.config())


class SessionTests(PiConnectionCase):
    def test_switching_services_during_a_call_keeps_its_account_and_local_cost(self):
        self.engine.settings.on_this_computer = self.models.on_this_computer
        db = open_store(self.root / "agentd.sqlite")
        self.addCleanup(db.close)
        meter = self.engine.server.usage = UsageMeter(db)
        self.use("compatible", model="m")
        config = self.config()
        session = self.engine._session_factory([], config)
        self.addCleanup(session.close)
        self.use("deepseek", api_key="another-key", model="other")
        self.engine.meter("character_agent", config, "m", "completed", {"input_tokens": 1000}, None, 10)
        today = meter.today()
        self.assertEqual((self.engine.account(config), list(today["by_channel"]), today["estimated_usd"]),
                         (("compatible", "pi_none"), ["pi_none"], 0))

    def test_a_session_sends_no_key_saved_for_another_address_to_its_own(self):
        for name, config in (("the service in use", self.config()), ("a service of its own", self.config(provider="xai", auth_source="api_key"))):
            with self.subTest(name):
                self.use("xai", api_key="first-key", model="m", base_url="https://one.example/v1")
                session = self.engine._session_factory([], config)
                self.addCleanup(session.close)
                self.models.save({"provider": "xai", "api_key": "renewed-key"})
                self.assertEqual(session.credential(), "renewed-key")
                self.models.save({"provider": "xai", "api_key": "second-key", "base_url": "https://two.example/v1"})
                with self.assertRaisesRegex(ValueError, "connection_changed"):
                    session.credential()

    def test_a_service_changed_and_changed_back_while_its_key_is_read_sends_no_other_key(self):
        def first():
            self.models.save({"provider": "openai", "api_key": "first-key", "base_url": "https://one.example/v1"})

        def then_first(read):
            def reading():
                found = read()
                if not saving.ident:
                    saving.start()
                    saving.join(0.2)
                return found
            return reading
        for name, config, other, changed_back in (
                ("the sign-in renewed", self.config(), {"provider": "chatgpt"}, (self.auth, "access_token")),
                ("the key of its own provider", self.config(provider="openai", auth_source="api_key"),
                 {"provider": "openai", "api_key": "second-key", "base_url": "https://two.example/v1"}, (self.models, "snapshot"))):
            with self.subTest(name):
                saving = threading.Thread(target=first)
                self.use("openai", model="m")
                first()
                session = self.engine._session_factory([], config)
                self.addCleanup(session.close)
                self.models.save(other)
                with patch.object(*changed_back, then_first(getattr(*changed_back))), \
                        self.assertRaisesRegex(ValueError, "connection_changed"):
                    session.credential()
                saving.join()

    def test_a_service_saved_between_its_address_and_its_key_gives_no_key_for_the_old_address(self):
        self.use("openai", model="m", api_key="first-key", base_url="https://one.example/v1")
        session = self.engine._session_factory([], self.config(provider="openai", auth_source="api_key"))
        self.addCleanup(session.close)
        read = self.models.snapshot
        saving = threading.Thread(target=self.models.save, args=(
            {"provider": "openai", "api_key": "second-key", "base_url": "https://two.example/v1"},))

        def reading():
            if not saving.ident:
                saving.start()
                saving.join(0.2)
            return read()
        with patch.object(self.models, "snapshot", reading):
            self.assertEqual(session.credential(), "first-key")
            saving.join()
        with self.assertRaisesRegex(ValueError, "connection_changed"):
            session.credential()

    def test_a_service_changed_while_a_session_opens_gives_its_key_to_no_other(self):
        entry = {"name": "My relay", "baseUrl": "http://127.0.0.1:8000/v1", "api": "openai-completions",
                 "apiKey": "file-key", "models": [{"id": "fixture"}]}
        (self.root / "models.json").write_text(json.dumps({"providers": {"relay": entry}}), encoding="utf-8")
        opening = registry._pi_node

        def changed(*args):
            self.use("pi_catalog", pi_provider="relay")
            return opening(*args)
        self.use("openai", api_key="first-key", model="m")
        with patch.dict(os.environ, PI_CODING_AGENT_DIR=str(self.root)), patch.object(registry, "_pi_node", changed):
            session = self.engine._session_factory([], self.config(auth_source="api_key", model="m"))
        self.addCleanup(session.close)
        self.assertEqual((session.config.auth_source, session.config.api_key), ("user_config", ""))

    def test_a_provider_from_models_json_still_answers_with_the_key_saved_in_the_app(self):
        entry = {"name": "My relay", "baseUrl": "http://127.0.0.1:8000/v1", "api": "openai-completions",
                 "apiKey": "file-key", "models": [{"id": "fixture"}]}
        (self.root / "models.json").write_text(json.dumps({"providers": {"relay": entry}}), encoding="utf-8")
        runner = self.root / "fake_runner.py"
        runner.write_text(FAKE_RUNNER, encoding="utf-8")
        with patch.dict(os.environ, PI_CODING_AGENT_DIR=str(self.root)):
            self.use("pi_catalog", pi_provider="relay", model="fixture", api_key="app-key")
            session = self.engine._session_factory([], self.config(runtime_source="local", executable=sys.executable))
            session.RUNNER = runner
            self.addCleanup(session.close)
            list(session.stream("hi", system_prompt="Mira"))
            frames = [json.loads(line)["frame"] for line in (self.engine.state_dir / "character-agent/runner/pi/frames.jsonl")
                      .read_text(encoding="utf-8").splitlines()]
            self.assertEqual((session._address(), frames[-1]["api_key"]), (entry["baseUrl"], "app-key"))
            with patch.object(registry, "list_models", return_value={"providers": []}):
                self.assertIn({"id": "relay", "name": "My relay", "user_key": False},
                              registry.pi_catalog(self.engine, "relay")["providers"])

    def test_a_run_is_counted_under_the_connection_it_used(self):
        for provider, expected in (('chatgpt', ('openai', 'pi_chatgpt_plan')), ('compatible', ('compatible', 'pi_none'))):
            with self.subTest(provider=provider):
                self.use(provider, model='m')
                self.assertEqual(self.engine.account(self.config()), expected)

    def test_only_the_chatgpt_connection_is_a_plan(self):
        for provider, plan in (("chatgpt", True), ("openai", False)):
            self.use(provider, api_key=None if plan else "fake-key", model="gpt-5.5")
            self.assertEqual(self.engine._session_factory([], self.config()).config.plan, plan, provider)

    def test_only_a_model_on_this_computer_is_free_toward_the_daily_limit(self):
        self.engine.settings.on_this_computer = self.models.on_this_computer
        db = open_store(self.root / "agentd.sqlite")
        self.addCleanup(db.close)
        meter = self.engine.server.usage = UsageMeter(db, limits=lambda: {**NO_LIMITS, "daily_budget_usd": 5})
        tokens = {"input_tokens": 2_000_000, "output_tokens": 0}
        self.use("compatible", api_key="fake-key", model="m")
        for config in (self.config(), self.config(auth_source="local_no_auth")):
            self.engine.meter("character_agent", config, "m", "completed", tokens, None, 10)
        self.assertEqual((meter.today()["estimated_usd"], meter.refusal("memory_extract")), (0, None))
        self.models.llm_url = "https://gateway.example/v1"
        self.engine.meter("character_agent", self.config(auth_source="local_no_auth"), "m", "completed", tokens, None, 10)
        self.assertEqual((meter.today()["estimated_usd"], meter.refusal("memory_extract")), (6, "usage_cap"))

    def test_a_model_of_the_users_pi_runs_where_its_own_address_is(self):
        entry = {"baseUrl": "https://relay.example/v1", "models": [{"id": "far"}, {"id": "near", "baseUrl": "http://127.0.0.1:1/v1"}]}
        with patch("models.model_backends.user_providers", return_value={"relay": entry}):
            self.assertEqual([self.models.on_this_computer("relay", model) for model in ("far", "near")], [False, True])

    def chatgpt_session(self):
        self.use("chatgpt", model="gpt-5.5")
        runner = self.root / "fake_runner.py"; runner.write_text(FAKE_RUNNER, encoding="utf-8")
        session = self.engine._session_factory([], self.config(runtime_source="local", executable=sys.executable))
        session.RUNNER = runner
        self.addCleanup(session.close)
        return session

    def test_a_readiness_check_refreshes_no_token(self):
        self.use("chatgpt", model="gpt-5.5")
        self.engine.server.no_character, self.engine.server.mouth = False, object()
        self.auth.offline = 9
        with patch("character_agent.engine.plugins.on", return_value=True):
            self.assertIsNone(self.engine.route_error(self.config()))
        self.assertEqual((self.auth.offline, self.auth.issued), (9, []))
        self.auth.connected = False
        with patch("character_agent.engine.plugins.on", return_value=True):
            self.assertEqual(self.engine.route_error(self.config()), "sign_in_required")

    def test_a_run_without_a_network_says_so_and_goes_on_when_the_token_is_renewed(self):
        self.auth.offline = 3
        with patch("character_agent.harness.pi_transport.ManagedPiSession.REFRESH_WAIT", 0):
            events = list(self.chatgpt_session().stream("hi", system_prompt="You are Mira.", run_id="run-1"))
        self.assertEqual([event["type"] for event in events], ["network", "network", "ready", "result"])
        self.assertEqual(([event["ok"] for event in events[:2]], events[-1]["success"]), ([False, True], True))

    def test_a_run_waiting_for_the_network_ends_at_a_stop_and_at_a_lost_sign_in(self):
        session = self.chatgpt_session()
        self.auth.offline = 10 ** 9
        run = session.stream("hi", system_prompt="You are Mira.", run_id="run-1", cancelled=lambda: self.stopped)
        self.stopped = False
        self.assertEqual(next(run)["type"], "network")
        self.stopped = True
        self.assertEqual([event["subtype"] for event in run], ["cancelled"])
        self.auth.offline, self.auth.connected = 0, False
        with self.assertRaisesRegex(HarnessError, "sign_in_required"):
            next(session.stream("hi", system_prompt="You are Mira.", run_id="run-2"))

    def test_every_query_carries_the_current_token_and_nothing_reads_pi_login(self):
        session = self.chatgpt_session()
        try:
            for run in ("run-1", "run-2"):
                events = list(session.stream("hi", system_prompt="You are Mira.", run_id=run))
                self.assertTrue(events[-1]["success"], events)
        finally:
            session.close()
        records = [json.loads(line) for line in (self.engine.state_dir / "character-agent/runner/pi/frames.jsonl")
                   .read_text(encoding="utf-8").splitlines()]
        frames = [r["frame"] for r in records]
        init = next(f for f in frames if f["type"] == "init")
        queries = [f for f in frames if f["type"] == "query"]
        self.assertEqual((init["config"]["provider"], init["config"]["api"], init["config"]["base_url"]),
                         ("openai", "openai-responses", "https://api.openai.com/v1"))
        self.assertEqual(init["config"]["auth_source"], "chatgpt_plan")
        self.assertNotIn("auth_file", init["config"])
        self.assertEqual(init["config"]["api_key"], "saved-token")
        self.assertEqual([q["api_key"] in self.auth.issued for q in queries], [True, True])
        self.assertNotEqual(queries[0]["api_key"], queries[1]["api_key"])
        pi_home = str(Path.home() / ".pi")
        for record in records:
            # Only the user's own Pi configuration may name ~/.pi; Pi's login there is never passed.
            config = {k: v for k, v in record["frame"].get("config", {}).items() if k != "user_agent_dir"}
            self.assertNotIn(pi_home, json.dumps({"frame": {**record["frame"], "config": config}, "agent": record["env"]["PI_CODING_AGENT_DIR"]}))
            self.assertEqual(record["env"]["HOME"], str(Path.home()))
