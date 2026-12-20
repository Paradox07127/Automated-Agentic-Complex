from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import RuntimeSettings
from support import enable_plugins
from character_agent.services.capabilities import describe


class DescribeGuardTest(unittest.TestCase):
    def test_pi_shell_row_is_off_while_the_tasks_plugin_is(self):
        actual = describe({"backend": "pi", "auth_source": "api_key", "pi_tool_approval": True})
        self.assertEqual(actual["features"]["native_shell"], {"implemented": True, "enabled": False, "reason": "tasks_plugin_off"})

    def test_pi_shell_row_says_whether_its_tools_wait_for_a_card(self):
        enable_plugins(self, "personal_agent")
        for setting, reason in ((True, "approval_cards"), (False, "runs_without_approval")):
            with self.subTest(setting=setting):
                actual = describe({"backend": "pi", "auth_source": "api_key", "pi_tool_approval": setting})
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


if __name__ == "__main__":
    unittest.main()
