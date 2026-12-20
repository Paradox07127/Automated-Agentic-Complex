"""Runtime choice and credential-source tests; never inspect real account state."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.settings import DEFAULTS, ROUTES, RuntimeSettings
from fsutil import atomic_write_json


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.settings = RuntimeSettings(self.root)

    def tearDown(self): self.tmp.cleanup()

    def models(self, **values):
        config = {'base_url': 'https://api.anthropic.com', **values}
        return SimpleNamespace(snapshot=lambda: {'provider': 'compatible', 'vision': {'provider': 'openai'},
                                                'backends': {'anthropic': config}})

    @unittest.skipIf(sys.platform == "win32", "POSIX mode bits, uid or FIFO; on Windows the state directory's DACL protects these files")
    def test_supported_backend_choice_persists_without_persona_or_memory(self):
        for values in ({'backend': 'pi'}, {'backend': 'codex', 'runtime_source': 'local'}):
            saved = self.settings.save({**values, 'model': 'some-model'})
            self.assertEqual(RuntimeSettings(self.root).snapshot(), saved)
        self.assertEqual(self.settings.path.stat().st_mode & 0o777, 0o600)
        self.assertFalse(any(key in self.settings.snapshot() for key in ('persona', 'memory', 'api_key')))

    def test_route_applies_its_kernel_model_and_effort_to_the_main_config(self):
        main = RuntimeSettings.validate({'backend': 'pi', 'runtime_source': 'local', 'executable': '/usr/local/bin/node',
                                         'auth_source': 'api_key', 'provider': 'deepseek', 'model': 'deepseek-chat'})
        for purpose in ROUTES:
            with self.subTest(follows=purpose):
                self.assertEqual(RuntimeSettings.route(main, purpose), {**main, '_turn_effort': None})
        codex = RuntimeSettings.validate({'backend': 'codex', 'runtime_source': 'local', 'model': 'gpt-5'})
        self.assertIsNone(RuntimeSettings.route(codex, 'chat')['_turn_effort'])
        self.assertIsNone(RuntimeSettings.route(codex, 'background')['_turn_effort'])
        routes = {'chat': {'backend': 'claude', 'acp_agent': None, 'model': 'sonnet', 'effort': 'high'},
                  'background': {'backend': 'pi', 'acp_agent': None, 'model': None, 'effort': 'inherit'},
                  'judge': {'backend': 'acp', 'acp_agent': 'claude-acp', 'model': None, 'effort': 'low'},
                  'memory': {'backend': 'codex', 'acp_agent': None, 'model': None, 'effort': None}}
        config = {**main, 'routes': routes}
        local = {'runtime_source': 'local', 'executable': None, 'auth_source': 'existing_login', 'provider': ''}
        self.assertEqual(RuntimeSettings.route(config, 'chat'),
                         {**config, **local, 'backend': 'claude', 'model': 'sonnet', '_turn_effort': 'high'})
        self.assertEqual(RuntimeSettings.route(config, 'background'), {**config, '_turn_effort': None})
        self.assertEqual(RuntimeSettings.route(config, 'judge'),
                         {**config, **local, 'backend': 'acp', 'acp_agent': 'claude-acp', 'model': '', '_turn_effort': 'low'})
        self.assertEqual(RuntimeSettings.route(config, 'memory'),
                         {**config, **local, 'backend': 'codex', 'model': '', '_turn_effort': None})
        self.assertEqual(RuntimeSettings.route(config, 'understand'), {**config, '_turn_effort': None})
        on_codex = {**codex, 'routes': {'chat': {'backend': 'pi', 'acp_agent': None, 'model': 'gpt-5.5', 'effort': None}}}
        self.assertEqual(RuntimeSettings.route(on_codex, 'chat'),
                         {**on_codex, 'backend': 'pi', 'runtime_source': 'bundled', 'model': 'gpt-5.5', '_turn_effort': None})
        on_acp = RuntimeSettings.validate({'backend': 'acp', 'runtime_source': 'local', 'acp_agent': 'claude-acp',
                                           'acp_launcher': 'npx', 'routes': {
            'chat': {'backend': 'acp', 'acp_agent': 'claude-acp', 'model': 'opus', 'effort': None},
            'judge': {'backend': 'acp', 'acp_agent': 'opencode', 'model': None, 'effort': None}}})
        self.assertEqual(RuntimeSettings.route(on_acp, 'chat'), {**on_acp, 'model': 'opus', '_turn_effort': None})
        self.assertEqual(RuntimeSettings.route(on_acp, 'judge'),
                         {**on_acp, 'acp_agent': 'opencode', 'acp_launcher': 'local', '_turn_effort': None})
        for purpose in ROUTES:
            RuntimeSettings.validate({k: v for k, v in RuntimeSettings.route(config, purpose).items() if k != '_turn_effort'})

    def test_corrupt_config_is_diagnosed_without_overwriting_it(self):
        for text in ('{corrupt', '[]'):
            with self.subTest(text=text):
                self.settings.path.write_text(text, encoding='utf-8')
                loaded = RuntimeSettings(self.root)
                self.assertEqual(loaded.error, 'runtime_settings_unreadable')
                self.assertEqual(loaded.snapshot(), DEFAULTS)
                self.assertEqual(self.settings.path.read_text(encoding='utf-8'), text)

    def test_runtime_config_symlink_is_not_followed(self):
        other = self.root / 'other.json'; atomic_write_json(other, {'backend': 'codex', 'runtime_source': 'local'})
        self.settings.path.symlink_to(other)
        loaded = RuntimeSettings(self.root)
        self.assertIsNotNone(loaded.error)
        self.assertEqual(loaded.snapshot(), DEFAULTS)

    def test_missing_api_key_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'missing_anthropic_api_key'): self.settings.credential(self.models())


if __name__ == '__main__': unittest.main()
