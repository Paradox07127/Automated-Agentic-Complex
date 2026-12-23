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

    def test_the_table_of_purposes_keeps_the_conversation_and_the_screen_where_they_were(self):
        on = lambda backend, model=None, effort=None: {'backend': backend, 'acp_agent': None, 'model': model, 'effort': effort}  # noqa: E731
        codex, sonnet = {'backend': 'codex', 'runtime_source': 'local', 'model': 'gpt'}, on('claude', 'sonnet')
        keyless = {'backend': 'pi', 'auth_source': 'local_no_auth', 'model': 'qwen'}
        work = ('background', 'judge', 'understand', 'memory')
        # main, its routes, whether Pi's model is on this computer -> the conversation, background
        for main, routes, here, chat, background in (
                (keyless, {'chat': on('codex', 'gpt', 'high')}, False, ('codex', 'gpt', 'existing_login', 'high'), ('pi', 'qwen')),
                (codex, {'chat': on('codex', 'fast')}, False, ('codex', 'fast', 'existing_login', None), ('codex', 'gpt')),
                (codex, dict.fromkeys(work, sonnet), False, ('codex', 'gpt', 'existing_login', None), ('claude', 'sonnet')),
                (codex, {'chat': sonnet, **dict.fromkeys(work, sonnet)}, False, ('claude', 'sonnet', 'existing_login', None), None),
                (codex, {'background': on('pi', 'qwen'), 'understand': sonnet}, True, ('codex', 'gpt', 'existing_login', None), ('pi', 'qwen')),
                (codex, {'background': on('pi', 'big'), 'understand': sonnet}, False, ('codex', 'gpt', 'existing_login', None), ('claude', 'sonnet')),
                (keyless, {'understand': sonnet}, False, ('pi', 'qwen', 'local_no_auth', None), None),
                (codex, {'background': sonnet, 'computer': sonnet}, False, ('codex', 'gpt', 'existing_login', None), None),
                (codex, dict.fromkeys(work, on('gone')), False, ('codex', 'gpt', 'existing_login', None), None),
                (codex, 'bad', False, ('codex', 'gpt', 'existing_login', None), None)):
            with self.subTest(main=main['backend'], routes=routes, here=here):
                atomic_write_text(self.settings.path, json.dumps({**main, 'routes': routes, 'unpriced_usd_per_mtok': {'input': 1, 'output': 2}}))
                loaded = RuntimeSettings(self.root, on_this_computer=lambda provider: here)
                now = loaded.snapshot()
                self.assertEqual((loaded.error, *(now[key] for key in ('backend', 'model', 'auth_source', 'effort'))), (None, *chat))
                self.assertEqual(now['background'], background and {'backend': background[0], 'acp_agent': None, 'model': background[1]})
                self.assertEqual(loaded.save(now), RuntimeSettings(self.root).snapshot())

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
