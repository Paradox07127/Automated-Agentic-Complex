"""Private normalized run items across both kernels and their data lifecycle."""
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.routes.http import route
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

    def test_redaction_removes_question_checkpoints_and_fences_late_saves(self):
        data = {'task_id': None, 'goal': 'work', 'pending_tool': {'args': {'question': 'forgotten-material'}}}
        self.store.checkpoint('run', None, data)
        self.store.begin('other', 'conversation', 'character', 1)
        self.store.checkpoint('other', None, data)
        self.store.redact_items(['run'])
        self.assertIsNone(self.store.load_checkpoint(run_id='run'))
        self.assertIsNotNone(self.store.load_checkpoint(run_id='other'))
        self.assertFalse(self.store.checkpoint('run', None, data))

    def test_redacted_runs_are_tracked_only_while_their_rows_exist(self):
        self.store.redact_items(['run'])
        self.store.item(item())
        self.assertEqual(self.store.items('run')[0]['text'], '')
        for n in range(20):
            self.store.begin(f'r{n}', 'conversation', 'character', 1)
            self.store.redact_items([f'r{n}'])
            self.store.forget_runs([f'r{n}'])
        self.store.begin('in-chat', 'chat', 'character', 1)
        self.store.redact_items(['in-chat'])
        self.store.forget_runs((), conversation_id='chat')
        self.assertEqual(self.store._redacted_runs, {'run'})
        self.store.begin('old', 'conversation', 'character', 1)
        self.store.finish('old', 'completed')
        self.store.redact_items(['old'])
        self.store.db.execute("UPDATE character_runs SET ended_at=? WHERE run_id='old'", (time.time() - 8 * 86400,))
        self.store.retention = lambda: 7 * 86400
        self.store._item_expiry.cancel()
        self.store._expire_items()
        self.assertEqual(self.store._redacted_runs, {'run'})
        self.store.forget()
        self.assertEqual(self.store._redacted_runs, set())

    def test_store_upserts_caps_utf8_and_does_not_resurrect_forgotten_runs(self):
        self.store.item(item(status='started', text='', phase='commentary'))
        self.store.item(item(seq=2, text='界' * 30000, name='lookup', summary='s' * 300))
        self.store.item(item(seq=3, status='completed', phase='final', text='界' * 30000))
        [row] = self.store.items('run')
        self.assertEqual((row['seq'], row['phase'], row['status']), (1, 'final', 'completed'))
        self.assertLessEqual(len(row['text'].encode()), 65536)
        self.assertEqual(row['text'], '界' * (65536 // 3))
        self.assertEqual(row['summary'], 's' * 200)
        self.assertLessEqual(row['created_at'], row['updated_at'])
        self.store.forget()
        self.store.item(item())
        self.assertEqual(self.store.items('run'), [])

    def test_store_forget_by_run_conversation_and_all(self):
        self.store.begin('other', 'other-conversation', 'character', 1)
        for ident in ('run', 'other'): self.store.item(item(run_id=ident))
        self.store.forget_runs((), conversation_id='conversation')
        self.assertEqual(self.store.items('run'), [])
        self.assertEqual(len(self.store.items('other')), 1)
        self.store.forget_runs(['other'])
        self.assertEqual(self.store.items('other'), [])
        self.store.begin('last', 'conversation', 'character', 1)
        self.store.item(item(run_id='last'))
        self.store.forget()
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM character_run_items').fetchone()[0], 0)

    def test_items_follow_history_retention_keep_by_default_or_7d(self):
        self.store.close()
        with patch('character_agent.services.store.threading.Timer') as timer:
            self.store = RunStore(self.root / 'runs.sqlite')
            self.store.item(item())
            self.store.db.execute('UPDATE character_run_items SET updated_at=?', (time.time() - 400 * 86400,))
            self.store.db.commit()
            timer.call_args.args[1]()
            self.assertEqual(len(self.store.items('run')), 1)
            self.store.close()
            self.store = RunStore(self.root / 'runs.sqlite', retention=lambda: 7 * 86400)
            self.addCleanup(self.store.close)
            self.store.item(item('recent', 2))
            self.store.item(item('older', 3))
            self.store.db.execute("UPDATE character_run_items SET updated_at=? WHERE item_id='older'",
                                  (time.time() - 8 * 86400,))
            self.store.db.commit()
            timer.call_args.args[1]()
            self.assertEqual([r['item_id'] for r in self.store.items('run')], ['recent'])

    def test_items_route_returns_order_or_unknown_run(self):
        self.store.item(item('second', 4))
        self.store.item(item('first', 1))
        replies = []
        handler = SimpleNamespace(server=SimpleNamespace(resetting=False, closing=False,
            character_agent=SimpleNamespace(store=self.store)),
            json=lambda status, data: replies.append((status, data)))
        self.assertTrue(route(handler, 'GET', '/agent/runs/run/items'))
        self.assertEqual(replies[-1][0], 200)
        self.assertEqual([r['item_id'] for r in replies[-1][1]['items']], ['first', 'second'])
        self.assertTrue(route(handler, 'GET', '/agent/runs/missing/items'))
        self.assertEqual(replies[-1], (404, {'error': 'unknown_run'}))


if __name__ == '__main__': unittest.main()
