"""Runtime choice and credential-source tests; never inspect real account state."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from support import assert_private
from character_agent.services.settings import RuntimeSettings
from fsutil import atomic_write_text
from infra.secrets import ModelError


class SettingsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.settings = RuntimeSettings(self.root)

    def tearDown(self): self.tmp.cleanup()

    def test_supported_backend_choice_persists_without_persona_or_memory(self):
        for values in ({'backend': 'pi'}, {'backend': 'codex', 'runtime_source': 'local'}):
            saved = self.settings.save({**values, 'model': 'some-model'})
            self.assertEqual(RuntimeSettings(self.root).snapshot(), saved)
        assert_private(self, self.settings.path)
        self.assertFalse(any(key in self.settings.snapshot() for key in ('persona', 'memory', 'api_key')))

    def test_the_table_of_purposes_becomes_the_choice_of_its_background_row(self):
        row = {'backend': 'claude', 'acp_agent': None, 'model': 'sonnet', 'effort': 'high'}
        kept = {'backend': 'claude', 'acp_agent': None, 'model': 'sonnet'}
        for routes, background in (({'background': row, 'memory': {**row, 'model': 'haiku'}}, kept),
                                   ({'memory': row}, None), ({'background': {**row, 'backend': 'gone'}}, None), ('bad', None)):
            with self.subTest(routes=routes):
                atomic_write_text(self.settings.path, json.dumps({'model': 'kept', 'routes': routes,
                                                                  'unpriced_usd_per_mtok': {'input': 1, 'output': 2}}))
                loaded = RuntimeSettings(self.root)
                self.assertEqual((loaded.error, loaded.snapshot()['model'], loaded.snapshot()['background']), (None, 'kept', background))
                self.assertEqual(loaded.save(loaded.snapshot()), loaded.snapshot())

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
