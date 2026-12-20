"""Web access setting: kept and validated; on a native turn the kernel's own web tools serve it where the kernel has them."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.settings import RuntimeSettings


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


class KernelWebTests(unittest.TestCase):
    """Each kernel's own web tools serve the levels they cover on a native turn; the level turns the others off."""

    def test_claude_native_turn_disallows_the_web_tools_the_level_forbids(self):
        from character_agent.harness.claude_runner import cli_argv
        for mode, blocked in (('off', {'WebSearch', 'WebFetch'}), ('search', {'WebFetch'}), ('search_and_fetch', set())):
            with self.subTest(mode=mode):
                argv = cli_argv('/fixture/claude', {'native_tools': True, 'web_access': mode})
                tools = set(argv[argv.index('--disallowedTools') + 1].split(','))
                self.assertEqual(tools & {'WebSearch', 'WebFetch'}, blocked)
        restricted = cli_argv('/fixture/claude', {'native_tools': False, 'web_access': 'off'})
        self.assertEqual(restricted[restricted.index('--tools') + 1], '')
        self.assertNotIn('--disallowedTools', restricted)

    def test_codex_native_turn_searches_live_unless_web_access_is_off(self):
        from character_agent.harness.codex_runner import policy_settings
        for mode, value in (('off', 'disabled'), ('search', 'live'), ('search_and_fetch', 'live')):
            with self.subTest(mode=mode):
                config = {'model': 'default', 'native_tools': True, 'web_access': mode, 'auth_mode': 'existing_login'}
                self.assertEqual(policy_settings(Path('/fixture/state'), None, config)['web_search'], value)
        config = {'model': 'default', 'native_tools': False, 'web_access': 'search_and_fetch', 'auth_mode': 'existing_login'}
        self.assertEqual(policy_settings(Path('/fixture/state'), Path('/fixture/catalog'), config)['web_search'], 'disabled')


if __name__ == '__main__': unittest.main()
