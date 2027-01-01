"""Private normalized run items across both kernels and their data lifecycle."""
from pathlib import Path
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.store import RunStore


def item(ident='text', seq=1, **fields):
    return {'run_id': 'run', 'item_id': ident, 'seq': seq, 'kind': 'assistant_text',
            'phase': None, 'status': 'delta', 'text': 'Hello', 'name': None,
            'summary': None, 'parent_item_id': None, **fields}


class RunItemTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.store = RunStore(self.root / 'runs.sqlite')
        self.addCleanup(self.store.close)
        self.store.begin('run', 'conversation', 'character', 1)

    def test_redaction_removes_question_checkpoints_and_web_addresses_and_fences_late_saves(self):
        data = {'task_id': None, 'goal': 'work', 'pending_tool': {'args': {'question': 'forgotten-material'}}}
        self.store.checkpoint('run', None, data)
        self.store.begin('other', 'conversation', 'character', 1)
        self.store.checkpoint('other', None, data)
        self.store.keep_web_address('run', 'masked', 'https://lake.example/13812345678')
        self.assertEqual(self.store.web_address('other', 'masked'), 'https://lake.example/13812345678')
        self.store.redact_items(['run'])
        self.assertIsNone(self.store.web_address('other', 'masked'))
        self.assertIsNone(self.store.load_checkpoint(run_id='run'))
        self.assertIsNotNone(self.store.load_checkpoint(run_id='other'))
        self.assertFalse(self.store.checkpoint('run', None, data))
        self.store.keep_web_address('run', 'masked', 'https://lake.example/13812345678')
        self.assertIsNone(self.store.web_address('other', 'masked'))

    def test_store_forget_by_run_conversation_and_all(self):
        self.store.begin('other', 'other-conversation', 'character', 1)
        for ident in ('run', 'other'): self.store.item(item(run_id=ident))
        self.store.forget_runs((), conversation_id='conversation')
        self.assertEqual(self.store.items('run'), [])
        self.assertEqual(len(self.store.items('other')), 1)
        self.store.forget_runs(['other'], conversation_id='conversation')
        self.assertEqual(self.store.items('other'), [])
        self.store.begin('last', 'conversation', 'character', 1)
        self.store.item(item(run_id='last'))
        self.store.forget()
        self.store.item(item(run_id='last'))  # a late write does not bring a forgotten run back
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM character_run_items').fetchone()[0], 0)

    def test_forgotten_words_leave_the_file_and_its_log(self):
        said, store = 'FORGOTTEN-' + '4c9e1a' * 6, self.store

        def two_days_later():
            with patch('character_agent.services.store.time.time', return_value=time.time() + 49 * 3600):
                store.expire()
        remember, answer = lambda: store.keep_detail('run', {'user_input': said}, lambda: True), lambda: store.item(item(text=said))
        for case, write, forget in (('a memory deleted', remember, lambda: store.redact_details('memory_changed')),
                                    ('two days later', remember, two_days_later),
                                    ('a turn taken back', answer, lambda: store.redact_items(['run'])),
                                    ('a conversation deleted', remember, lambda: store.forget_runs((), conversation_id='conversation'))):
            with self.subTest(case):
                write()
                forget()
                self.assertEqual([path.name for path in self.root.glob('runs.sqlite*') if said.encode() in path.read_bytes()], [])

    def test_a_write_that_fails_half_way_leaves_nothing_for_the_next_write_to_keep(self):
        store, data = self.store, {'goal': 'work', 'dependencies': []}
        store.item(item(text='kept'))
        store.checkpoint('run', 'task', data)
        store.finish('run', 'completed', task_id='task')
        store.begin('other', 'conversation', 'character', 1)

        def locked(*_, **__):
            raise OSError('a file of the run is in use')

        def expire():
            with patch.object(store, 'retention', lambda: 0), patch.object(store, 'forget_files', locked), \
                    patch.object(store, '_scopes_of_no_other', lambda _: ['scope']), \
                    patch('character_agent.services.store.time.time', return_value=time.time() + 60):
                store.expire()
        kept = lambda: [[tuple(row) for row in store.db.execute(f'SELECT * FROM {table} ORDER BY 1')]
                        for table in ('character_run_items', 'character_checkpoints', 'character_runs')]
        before = kept()
        for event in ('DELETE', 'INSERT'):
            store.db.execute(f"CREATE TEMP TRIGGER no_{event} BEFORE {event} ON character_checkpoints BEGIN SELECT RAISE(ABORT,'disk'); END")
        for case, write, error in (('expired', expire, OSError),
                                   ('taken back', lambda: store.redact_items(['run']), sqlite3.Error),
                                   ('checkpoint', lambda: store.checkpoint('other', 'task', data), sqlite3.Error)):
            with self.subTest(case):
                with self.assertRaises(error):
                    write()
                store.keep_guide_actions('nothing', [])  # an unrelated write, which commits
                self.assertEqual(kept(), before)

    def test_what_a_run_read_goes_after_48_hours_while_the_rest_of_the_cleanup_fails(self):
        self.store.finish('run', 'completed')
        self.store.keep_detail('run', {'prompt': 'what she read', 'sources': []}, lambda: True)
        with patch.object(self.store, 'retention', lambda: 0), patch.object(self.store, '_scopes_of_no_other', lambda _: ['scope']), \
                patch.object(self.store, 'forget_files', side_effect=OSError), \
                patch('character_agent.services.store.time.time', return_value=time.time() + 49 * 3600), self.assertRaises(OSError):
            self.store.expire()
        self.store.keep_guide_actions('nothing', [])  # an unrelated write, which commits
        self.assertEqual(tuple(self.store.db.execute('SELECT detail,redacted_reason FROM character_runs').fetchone()), (None, 'expired'))

    def test_items_follow_history_retention_keep_by_default_or_7d(self):
        with patch('character_agent.services.store.time.time', return_value=time.time() - 400 * 86400):
            self.store.item(item('oldest', 0))
        with patch('character_agent.services.store.time.time', return_value=time.time() - 8 * 86400):
            self.store.item(item('older'))
        with patch('character_agent.services.store.time.time', return_value=time.time() - 6 * 86400):
            self.store.item(item('recent', 2))
        self.store.expire()
        self.assertEqual([r['item_id'] for r in self.store.items('run')], ['oldest', 'older', 'recent'])
        self.store.close()
        self.store = RunStore(self.root / 'runs.sqlite', retention=lambda: 7 * 86400)
        self.addCleanup(self.store.close)
        self.assertEqual([r['item_id'] for r in self.store.items('run')], ['recent'])
