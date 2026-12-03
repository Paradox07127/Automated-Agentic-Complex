"""Web access setting: kept and validated; on a native turn the kernel's own web tools serve it where the kernel has them."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.capabilities import describe
from character_agent.services.settings import RuntimeSettings
from support import enable_plugins


class WebSettingsTests(unittest.TestCase):
    def test_default_validation_and_persistence(self):
        with tempfile.TemporaryDirectory() as directory:
            settings = RuntimeSettings(directory)
            self.assertEqual(settings.snapshot()['web_access'], 'search')
            for mode in ('off', 'search', 'search_and_fetch'):
                settings.save({'web_access': mode})
                self.assertEqual(RuntimeSettings(directory).snapshot()['web_access'], mode)
            for mode in (None, True, 1, [], {}, 'on', 'fetch'):
                with self.subTest(mode=mode), self.assertRaisesRegex(ValueError, 'invalid_web_access'):
                    settings.save({'web_access': mode})

    def test_codex_and_pi_report_the_bridge_web_tools_enabled_unless_off(self):
        for values in ({'backend': 'codex', 'runtime_source': 'local'}, {'backend': 'pi'}):
            for mode in ('off', 'search', 'search_and_fetch'):
                with self.subTest(values=values, mode=mode):
                    config = RuntimeSettings.validate({**values, 'web_access': mode})
                    feature = describe(config)['features']['web_access']
                    self.assertTrue(feature['implemented'])
                    self.assertEqual(feature['enabled'], mode != 'off')
                    self.assertEqual(feature['mode'], mode)
                    self.assertIsNone(feature['reason'])

    @unittest.skipIf(sys.platform == "win32", "the test writes POSIX absolute paths or POSIX path spellings")
    def test_controller_passes_web_setting_to_the_cli_kernels_and_not_to_pi(self):
        from character_agent.integration import CharacterAgentController
        enable_plugins(self, 'harness_bridge', 'light_ai')
        with tempfile.TemporaryDirectory() as directory:
            controller = SimpleNamespace(server=SimpleNamespace(models=None), session_factory_override=None, state_dir=Path(directory), python=sys.executable, harness_sites={},
                settings=SimpleNamespace(workspace=lambda: Path(directory)), _harness_permission=None,
                _model=lambda config: 'fixture', _selected_runtime=lambda config: {'entry_supported': True, 'path': '/fixture'},
                _pi_connection=lambda config: {'provider': 'fixture', 'auth_source': 'none', 'base_url': 'http://127.0.0.1:1/v1'},
                _pi_ready=lambda event: None)
            for mode in ('off', 'search', 'search_and_fetch'):
                for values in ({'backend': 'codex', 'runtime_source': 'local'}, {'backend': 'claude', 'runtime_source': 'local'}):
                    with self.subTest(values=values, mode=mode):
                        config = RuntimeSettings.validate({**values, 'web_access': mode})
                        session = CharacterAgentController._session_factory(controller, [], config)
                        self.assertEqual(session.config.wire()['web_access'], mode)
            config = RuntimeSettings.validate({'backend': 'pi', 'web_access': 'search_and_fetch'})
            self.assertNotIn('web_access', CharacterAgentController._session_factory(controller, [], config).config.wire())


class KernelWebTests(unittest.TestCase):
    """Each kernel's own web tools serve the levels they cover on a native turn; the level turns the others off."""

    def test_each_kernel_names_its_own_web_tools(self):
        from character_agent.harness.registry import native_web
        for config, expected in (({'backend': 'claude'}, {'search', 'fetch'}), ({'backend': 'codex'}, {'search'}),
                                 ({'backend': 'pi'}, set()), ({'backend': 'acp', 'acp_agent': 'claude-acp'}, {'search', 'fetch'}),
                                 ({'backend': 'acp', 'acp_agent': 'antigravity-acp'}, set())):
            with self.subTest(config=config):
                self.assertEqual(native_web(config), expected)

    def test_claude_native_turn_disallows_the_web_tools_the_level_forbids(self):
        from character_agent.harness.claude_runner import cli_argv
        for mode, blocked in (('off', 'WebSearch,WebFetch'), ('search', 'WebFetch'), ('search_and_fetch', None)):
            with self.subTest(mode=mode):
                argv = cli_argv('/fixture/claude', {'native_tools': True, 'web_access': mode}, 'prompt', {'mcpServers': {}}, set())
                if blocked:
                    self.assertEqual(argv[argv.index('--disallowedTools') + 1], blocked)
                else:
                    self.assertNotIn('--disallowedTools', argv)
        restricted = cli_argv('/fixture/claude', {'native_tools': False, 'web_access': 'off'}, 'prompt', {'mcpServers': {}}, set())
        self.assertEqual(restricted[restricted.index('--tools') + 1], '')
        self.assertNotIn('--disallowedTools', restricted)

    def test_codex_native_turn_searches_live_unless_web_access_is_off(self):
        from character_agent.harness.codex_runner import policy_settings
        for mode, value in (('off', 'disabled'), ('search', 'live'), ('search_and_fetch', 'live')):
            with self.subTest(mode=mode):
                config = {'model': 'default', 'native_tools': True, 'web_access': mode}
                self.assertEqual(policy_settings(Path('/fixture/state'), None, config)['web_search'], value)
        config = {'model': 'default', 'native_tools': False, 'web_access': 'search_and_fetch'}
        self.assertEqual(policy_settings(Path('/fixture/state'), Path('/fixture/catalog'), config)['web_search'], 'disabled')


if __name__ == '__main__': unittest.main()
