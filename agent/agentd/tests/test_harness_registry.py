from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import DEFAULTS, RuntimeSettings
from support import enable_plugins
from character_agent.services.capabilities import describe


class DescribeGuardTest(unittest.TestCase):
    def test_pi_shell_row_is_off_while_the_tasks_plugin_is(self):
        actual = describe({**DEFAULTS, "auth_source": "api_key"})
        self.assertEqual(actual["features"]["native_shell"], {"implemented": True, "enabled": False, "reason": "tasks_plugin_off"})

    def test_pi_shell_row_says_whether_its_tools_wait_for_a_card(self):
        enable_plugins(self, "personal_agent")
        for setting, reason in ((True, "approval_cards"), (False, "runs_without_approval")):
            with self.subTest(setting=setting):
                actual = describe({**DEFAULTS, "auth_source": "api_key", "pi_tool_approval": setting})
                self.assertEqual(actual["features"]["native_shell"], {"implemented": True, "enabled": True, "reason": reason})

class SessionConfigTests(unittest.TestCase):
    """What _session_factory hands a harness: the Workspace, whether its own tools are on, the approval card."""

    def setUp(self):
        enable_plugins(self, "harness_bridge")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        patcher = mock.patch.object(Path, "home", return_value=self.home)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.approvals = []
        self.controller = SimpleNamespace(session_factory_override=None, state_dir=self.root, python=sys.executable,
            harness_sites={"harness.pi": str(self.root / "pi-site")}, settings=RuntimeSettings(self.root), _model=lambda config: "fixture",
            server=SimpleNamespace(models=SimpleNamespace(snapshot=lambda: {"backends": {"openai": {"api_key": "fixture-key"}}})),
            _selected_runtime=lambda config: {"entry_supported": True, "path": str(self.root / "fixture" / "cli")},
            _pi_connection=lambda config: {"provider": "fixture", "auth_source": "none", "base_url": "http://127.0.0.1:1/v1"},
            _harness_permission=lambda request, source, name: self.approvals.append((request, source, name)) or "allow-once",
            _pi_ready=lambda event: None)

    def session(self, backend, **options):
        values = {"backend": backend} if backend == "pi" else {"backend": backend, "runtime_source": "local"}
        config = {**RuntimeSettings.validate({**self.controller.settings.snapshot(), **values}), "_turn_effort": None}
        return CharacterAgentController._session_factory(self.controller, [], config, **options)

    def test_bridged_sessions_work_in_the_chosen_workspace(self):
        chosen = self.root / "projects" / "work"
        self.controller.settings.save({"workspace_dir": str(chosen)})
        for backend in ("claude", "codex", "pi"):
            with self.subTest(backend=backend):
                self.assertEqual(self.session(backend).config.wire()["workspace_dir"], str(chosen))
        self.assertTrue(chosen.is_dir())

    def test_claude_codex_and_pi_permission_requests_go_to_the_approval_card(self):
        request = {"run_id": "run-1", "request_id": "r", "title": "Bash", "options": []}
        for backend, name in (("claude", "Claude Code"), ("codex", "Codex"), ("pi", "Pi")):
            with self.subTest(backend=backend):
                self.assertEqual(self.session(backend).permission_handler(request), "allow-once")
                self.assertEqual(self.approvals[-1], (request, backend, name))

    def test_only_pi_gets_the_cost_cap(self):
        self.controller.settings.save({"max_budget_usd": 2.5})
        wire = self.session("pi").config.wire()
        self.assertEqual(wire["max_budget_usd"], 2.5)
        for backend in ("claude", "codex"):
            with self.subTest(backend=backend):
                self.assertNotIn("max_budget_usd", self.session(backend).config.wire())

    def test_pi_tool_approval_follows_the_setting(self):
        self.assertIs(self.session("pi").config.wire()["tool_approval"], True)
        self.controller.settings.save({"pi_tool_approval": False})
        self.assertIs(self.session("pi").config.wire()["tool_approval"], False)


class SessionCredentialTests(unittest.TestCase):
    """Which key _session_factory resolves per harness on an API key."""

    def setUp(self):
        SessionConfigTests.setUp(self)
        controller = self.controller
        controller.credential_override = None
        controller._credential = lambda config=None: CharacterAgentController._credential(controller, config)
        controller.deepseek_key = lambda: "deepseek-fixture-key"
        controller.logins = SimpleNamespace(deepseek_patch=lambda: self.root / "dsh.patch.json")
        controller._acp_logins = {}

    def keyed(self, backend, **values):
        values = {"backend": backend, "auth_source": "api_key", **values}
        if backend != "pi":
            values["runtime_source"] = "local"
        config = {**RuntimeSettings.validate({**self.controller.settings.snapshot(), **values}), "_turn_effort": None}
        return CharacterAgentController._session_factory(self.controller, [], config)

    def test_deepseek_harness_on_a_key_starts_with_the_deepseek_key(self):
        agent = {"id": "deepseek-harness", "name": "DeepSeek Harness", "source": "local", "command": ["dsh", "acp"]}
        with mock.patch("character_agent.harness.registry.acp_agent", return_value=agent):
            session = self.keyed("acp", acp_agent="deepseek-harness")
        self.assertEqual(session.config.agent_env["DEEPSEEK_API_KEY"], "deepseek-fixture-key")

    def test_codex_and_pi_keys_still_come_from_their_provider_slot(self):
        self.controller.server.models.snapshot = lambda: {"backends": {
            "openai": {"api_key": "fixture-key"}, "compatible": {"api_key": "compatible-key", "base_url": "http://127.0.0.1:1/v1"}}}
        self.assertEqual(self.keyed("codex").config.api_key, "fixture-key")
        self.assertEqual(self.keyed("pi", provider="openai").config.api_key, "fixture-key")
        self.assertEqual(self.keyed("pi", provider="compatible").config.api_key, "compatible-key")
        # Claude Code holds its own login: no key is resolved for it.
        self.assertEqual(self.keyed("claude", auth_source="existing_login").config.api_key, "")
        self.controller.server.models.snapshot = lambda: {"backends": {}}
        for backend, values in (("codex", {}), ("pi", {"provider": "openai"}), ("pi", {"provider": "compatible"})):
            with self.subTest(backend=backend, **values), self.assertRaisesRegex(ValueError, "missing_provider_api_key"):
                self.keyed(backend, **values)


if __name__ == "__main__":
    unittest.main()
