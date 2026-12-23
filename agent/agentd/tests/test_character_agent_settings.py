"""Runtime choice and credential-source tests; never inspect real account state."""
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.settings import DEFAULTS, ROUTES, RuntimeSettings
from fsutil import atomic_write_json, atomic_write_text
from infra.secrets import ModelError
from support import assert_private, link_file


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.settings = RuntimeSettings(self.root)

    def tearDown(self): self.tmp.cleanup()

    def models(self, **values):
        config = {'base_url': 'https://api.anthropic.com', **values}
        return SimpleNamespace(snapshot=lambda: {'provider': 'compatible', 'vision': {'provider': 'openai'},
                                                'backends': {'anthropic': config}})

    def test_supported_backend_choice_persists_without_persona_or_memory(self):
        for values in ({'backend': 'pi'}, {'backend': 'codex', 'runtime_source': 'local'}):
            saved = self.settings.save({**values, 'model': 'some-model'})
            self.assertEqual(RuntimeSettings(self.root).snapshot(), saved)
        assert_private(self, self.settings.path)
        self.assertFalse(any(key in self.settings.snapshot() for key in ('persona', 'memory', 'api_key')))

    def test_models_by_backend_takes_known_kernels_with_models_as_model_takes_them(self):
        kept = {'codex': 'gpt-5', 'claude': '', 'acp': 'opus', 'pi': 'deepseek-chat'}
        self.assertEqual(RuntimeSettings.validate({'models_by_backend': kept})['models_by_backend'], kept)
        for value, code in (({'gemini': 'x'}, 'invalid_models_by_backend'), ([], 'invalid_models_by_backend'),
                            ({'codex': 'gpt 5'}, 'invalid_runtime_model'), ({'codex': None}, 'invalid_runtime_model'),
                            ({'codex': 'm' * 129}, 'invalid_runtime_model')):
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, code):
                RuntimeSettings.validate({'models_by_backend': value})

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

    def test_a_save_over_a_config_past_reading_keeps_it_aside_and_one_that_cannot_be_opened_is_not_written_over(self):
        path = self.settings.path
        for n, text in enumerate(('{corrupt', '[]'), 1):
            with self.subTest(text=text):
                atomic_write_text(path, text)
                loaded = RuntimeSettings(self.root)
                self.assertEqual(loaded.error, 'runtime_settings_unreadable')
                saved = loaded.save({'model': 'some-model'})
                aside = path.with_name('character-runtime.json.unreadable' + ('' if n == 1 else f'-{n}'))
                self.assertEqual(aside.read_text(encoding='utf-8'), text)
                assert_private(self, aside)
                reread = RuntimeSettings(self.root)
                self.assertEqual((reread.error, reread.snapshot()), (None, saved))
        atomic_write_text(path, '{"model": "kept"}')
        with patch('character_agent.services.settings.read_json', side_effect=ModelError('credential_permissions')):
            loaded = RuntimeSettings(self.root)
            with self.assertRaisesRegex(ValueError, 'runtime_settings_unreadable'):
                loaded.save({'model': 'other'})
        self.assertEqual(path.read_text(encoding='utf-8'), '{"model": "kept"}')
        self.assertEqual(len(list(self.root.glob('character-runtime.json.unreadable*'))), 2)
        # Opened again, a save built on the defaults is still refused once and the file's settings take their place.
        with self.assertRaisesRegex(ValueError, 'runtime_settings_unreadable'):
            loaded.save({'model': 'other'})
        self.assertEqual((loaded.error, loaded.snapshot()['model']), (None, 'kept'))
        self.assertEqual(path.read_text(encoding='utf-8'), '{"model": "kept"}')

    def test_runtime_config_symlink_is_not_followed(self):
        other = self.root / 'other.json'; atomic_write_json(other, {'backend': 'codex', 'runtime_source': 'local'})
        link_file(self, self.settings.path, other)
        loaded = RuntimeSettings(self.root)
        self.assertIsNotNone(loaded.error)
        self.assertEqual(loaded.snapshot(), DEFAULTS)

    def test_missing_api_key_is_refused(self):
        with self.assertRaisesRegex(ValueError, 'missing_anthropic_api_key'): self.settings.credential(self.models())


if __name__ == '__main__': unittest.main()
