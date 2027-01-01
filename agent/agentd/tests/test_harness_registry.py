import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.engine import Engine
from character_agent.harness.claude_runner import cli_argv
from character_agent.services.settings import RuntimeSettings
from support import enable_plugins


class SessionConfigTests(unittest.TestCase):
    """What _session_factory hands a harness: the Workspace, whether its own tools are on, the approval card."""

    def setUp(self):
        enable_plugins(self, "light_ai")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        patcher = mock.patch.object(Path, "home", return_value=self.home)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.approvals = []
        self.engine = SimpleNamespace(session_factory_override=None, state_dir=self.root, harness_sites={"harness.pi": str(self.root / "pi-site")}, settings=RuntimeSettings(self.root, lambda *_: None), _model=lambda config: "fixture",
            server=SimpleNamespace(models=SimpleNamespace(snapshot=lambda: {"backends": {"openai": {"api_key": "fixture-key"}}})),
            _selected_runtime=lambda config: {"entry_supported": True, "path": str(self.root / "fixture" / "cli")},
            _pi_connection=lambda config: {"provider": "fixture", "auth_source": "none", "base_url": "http://127.0.0.1:1/v1"},
            _harness_permission=lambda request, source, name: self.approvals.append((request, source, name)) or "allow-once",
            _pi_ready=lambda event: None)

    def session(self, backend, **options):
        values = {"backend": backend} if backend == "pi" else {"backend": backend, "runtime_source": "local"}
        config = {**self.engine.settings.snapshot(), **values}
        return Engine._session_factory(self.engine, [], config, **options)

    def test_claude_codex_and_pi_permission_requests_go_to_the_approval_card(self):
        request = {"run_id": "run-1", "request_id": "r", "title": "Bash", "options": []}
        for backend, name in (("claude", "Claude Code"), ("codex", "Codex"), ("pi", "Pi")):
            with self.subTest(backend=backend):
                self.assertEqual(self.session(backend).permission_handler(request), "allow-once")
                self.assertEqual(self.approvals[-1], (request, backend, name))

    def test_the_app_s_own_sign_in_points_the_cli_at_the_app_s_profile_directory(self):
        self.engine.logins = SimpleNamespace(home=lambda backend: self.root / "logins" / backend)
        for backend, variable in (("claude", "CLAUDE_CONFIG_DIR"), ("codex", "CODEX_HOME")):
            with self.subTest(backend=backend):
                self.engine.settings.save({"backend": backend, "runtime_source": "local", "auth_source": "product_login"})
                self.assertEqual(self.session(backend)._environment()[variable], str(self.root / "logins" / backend))

    def test_claude_code_on_a_key_goes_to_the_keys_own_address_and_keeps_the_key_to_itself(self):
        address = "https://proxy.example/claude"
        self.engine.server.models.key_command = lambda provider: (f"print-key-of {provider}", address)
        self.engine.settings.save({"backend": "claude", "runtime_source": "local", "auth_source": "api_key"})
        # A gateway, a cloud and the desktop app's sign-in, each of which the CLI would take before the key or send it to.
        theirs = {"ANTHROPIC_BASE_URL": "https://gateway.example", "ANTHROPIC_API_KEY": "their-key", "ANTHROPIC_AUTH_TOKEN": "gateway-token",
                  "CLAUDE_CODE_USE_BEDROCK": "1", "CLAUDE_CODE_ENTRYPOINT": "claude-desktop"}
        own = {"CLAUDE_CONFIG_DIR": str(self.root / "own-claude")}
        with mock.patch.dict("os.environ", {**theirs, **own}):
            session = self.session("claude")
            env, argv = session._environment(), cli_argv("/fixture/claude", session.config.wire())
        self.assertEqual({name: env.get(name) for name in (*theirs, *own)}, {**dict.fromkeys(theirs), **own})
        # A collaboration checked where its key goes: one saved since is not taken.
        config = {**self.engine.settings.snapshot(), "_key": {"apiKeyHelper": "print-first", "env": {}}}
        self.assertEqual(Engine._session_factory(self.engine, [], config).config.settings["apiKeyHelper"], "print-first")
        # The same in the user's settings file, which outranks the environment.
        ours = json.loads(argv[argv.index("--settings") + 1])
        self.assertEqual(ours["apiKeyHelper"], "print-key-of anthropic")
        self.assertEqual({name: ours["env"][name] for name in theirs if name != "CLAUDE_CODE_ENTRYPOINT"},
                         {"ANTHROPIC_BASE_URL": address, "ANTHROPIC_API_KEY": "", "ANTHROPIC_AUTH_TOKEN": "", "CLAUDE_CODE_USE_BEDROCK": ""})

    def test_only_pi_gets_the_cost_cap(self):
        self.engine.settings.save({"max_budget_usd": 2.5})
        wire = self.session("pi").config.wire()
        self.assertEqual(wire["max_budget_usd"], 2.5)
        for backend in ("claude", "codex"):
            with self.subTest(backend=backend):
                self.assertNotIn("max_budget_usd", self.session(backend).config.wire())

    def test_the_approval_mode_reaches_the_cli_engines_and_what_they_run_in_comes_back(self):
        told = self.engine._approval_runs_in = mock.Mock()
        for mode in ("auto", "ask", "all"):
            self.engine.settings.save({"approval_mode": mode})
            for backend in ("claude", "codex"):
                with self.subTest(backend=backend, mode=mode):
                    session = self.session(backend)
                    self.assertEqual(session.config.wire()["approval_mode"], mode)
                    session.on_approval_mode("ask")
                    self.assertEqual(told.call_args.args, (backend, mode, "ask"))
