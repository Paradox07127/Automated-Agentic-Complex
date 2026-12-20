"""Practical task receipts, authority boundaries and embodied-response isolation."""
from datetime import datetime, timezone
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.reminders import ReminderTurn
from personal.commitments import Commitments, occurrence
from infra.store import open_store
from support import enable_plugins


class ReminderToolsTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'personal_agent')
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'domain.sqlite'
        self.db = open_store(self.path)
        self.addCleanup(self.db.close)
        self.now = 1793448000.0
        self.store = Commitments(self.db, clock=lambda: self.now)
        self.approve = Mock(return_value={'request_id': 'card', 'input_sha256': 'x'})
        self.controller = SimpleNamespace(server=SimpleNamespace(commitments=self.store, feed=Mock()),
            interactions=SimpleNamespace(approve=self.approve), semantic=SimpleNamespace(reply=lambda: 'zh-Hans'))

    def iso(self, delta=600):
        return datetime.fromtimestamp(self.now + delta, timezone.utc).isoformat()

    def turn(self, run='run-1'):
        turn = ReminderTurn(self.controller, run)
        turn.open(lambda: True)
        return turn

    def create_args(self):
        return {'text': '喝水', 'due_at': self.iso()}

    def test_saved_receipt_survives_restart_and_semantic_retry(self):
        args = self.create_args()
        first = self.turn().call('reminder_create', args, 'call-one')
        self.assertTrue(first['saved'])
        self.assertEqual(first['reminder']['state'], 'armed')
        other = open_store(self.path)
        try:
            self.controller.server.commitments = Commitments(other, clock=lambda: self.now)
            retry = self.turn().call('reminder_create', args, 'new-call-id')
            self.assertEqual(first, retry)
            self.assertEqual(len(self.controller.server.commitments.list()), 1)
        finally:
            other.close()

    def test_delete_removes_receipt_text_and_prevents_late_retry_resurrection(self):
        args = self.create_args()
        turn = self.turn()
        first = turn.call('reminder_create', args)
        self.store.delete(first['reminder']['id'])
        raw = str(self.db.execute("SELECT request,answer FROM idempotency_receipts WHERE key LIKE 'character-reminder:%'").fetchall())
        self.assertNotIn('喝水', raw)
        result = turn.call('reminder_create', args)
        self.assertEqual(result['error']['code'], 'reminder_deleted')
        self.assertEqual(self.store.list(), [])

    def test_concurrent_duplicate_create_is_atomic_across_connections(self):
        barrier = threading.Barrier(2)
        results = []
        def create():
            db = open_store(self.path)
            try:
                store = Commitments(db, clock=lambda: self.now)
                barrier.wait(5)
                results.append(store.add('喝水', self.now + 600, 'run', request_key='same-request'))
            finally:
                db.close()
        threads = [threading.Thread(target=create) for _ in range(2)]
        for thread in threads: thread.start()
        for thread in threads: thread.join(10)
        self.assertEqual(len(results), 2)
        self.assertEqual(results[0]['id'], results[1]['id'])
        self.assertEqual(len(self.store.list()), 1)

    def test_reschedule_and_cancel_check_revision_and_receipt(self):
        item = self.store.add('喝水', self.now + 600)
        args = {'reminder_id': item['id'], 'expected_revision': 1, 'action': 'reschedule',
                'due_at': self.iso(1200)}
        first = self.turn().call('reminder_update', args)
        self.assertEqual(first['reminder']['revision'], 2)
        self.assertEqual(first['reminder']['due_at'], self.now + 1200)
        self.assertEqual(self.turn().call('reminder_update', args), first)
        cancelled = {'reminder_id': item['id'], 'expected_revision': 1, 'action': 'cancel'}
        result = self.turn('next-run').call('reminder_update', cancelled)
        self.assertEqual(result['error']['code'], 'commitment_changed')
        cancelled['expected_revision'] = 2
        result = self.turn('next-run').call('reminder_update', cancelled)
        self.assertEqual(result['reminder']['state'], 'cancelled')

    def added(self, *texts):
        items = []
        for text in texts:
            items.append(self.store.add(text, self.now + 3600))
            self.now += 60
        return items

    def update(self, item, action='cancel', **args):
        return self.turn().call('reminder_update', {'reminder_id': item['id'], 'expected_revision': 1,
                                                    'action': action, **args})

    def test_without_personal_agent_a_reminder_can_only_be_cancelled_or_rescheduled(self):
        from unittest.mock import patch
        from infra import plugins
        item, = self.added('喝水')
        with patch.dict(plugins.resolved, personal_agent=False):
            update, = [d for d in ReminderTurn.tool_definitions() if d['name'] == 'reminder_update']
            self.assertEqual(update['input_schema']['properties']['action']['enum'], ['cancel', 'reschedule'])
            for action, extra in (('complete', {}), ('snooze', {'due_at': self.iso(600)})):
                result = self.update(item, action, **extra)
                self.assertEqual(result.get('error', {}).get('code'), 'invalid_arguments', result)
        self.assertEqual((self.store._get(item['id'])['state'], self.store._get(item['id'])['revision']), ('armed', 1))

    def test_snoozing_a_repeating_reminder_moves_only_this_occurrence(self):
        item = self.store.add('喝水', self.now + 600, repeat='daily')
        result = self.update(item, 'snooze', due_at=self.iso(1800))
        self.assertEqual(result.get('reminder', {}).get('due_at'), self.now + 1800, result)
        self.now += 1800
        self.store.due()
        self.assertEqual(self.store.fulfill(item['id'], None)['due_at'], occurrence(item['due_at'], 'daily', self.now))

    def test_rescheduling_a_repeating_reminder_moves_the_series(self):
        item = self.store.add('喝水', self.now + 600, repeat='daily')
        result = self.update(item, 'reschedule', due_at=self.iso(1800))
        self.assertEqual(result.get('reminder', {}).get('due_at'), self.now + 1800, result)
        self.now += 1800
        self.store.due()
        self.assertEqual(self.store.fulfill(item['id'], None)['due_at'], occurrence(self.now, 'daily', self.now))


class EmbodiedResponseTests(unittest.TestCase):
    def test_read_only_role_can_turn_without_file_memory_or_desktop_authority(self):
        from test_character_agent_runtime import RuntimeTests, chat
        case = RuntimeTests()
        case.setUp()
        try:
            calls = []
            case.runtime.native_tools = [{'name': n, 'input_schema': {'type': 'object'}}
                                        for n in ('avatar_face', 'avatar_facing_status', 'desktop_act')]
            case.runtime.native_handler = lambda name, args, **kw: calls.append(name) or {'accepted': True, 'completed': False}
            # Offered to every mode but refused here, or never offered to this turn.
            refused = {'desktop_act': 'tool_not_allowed_in_mode', 'artifact_write': 'tool_not_allowed_in_mode',
                       'memory_propose': 'tool_not_available', 'background_start': 'tool_not_available'}
            def respond(session, prompt, options):
                for name in ('avatar_face', *refused):
                    value = options['tool_handler'](name, {})
                    if name == 'avatar_face':
                        self.assertFalse(value['completed'])
                    else:
                        self.assertEqual(value['error']['code'], refused[name])
                yield from chat(session, prompt, options)
            case.script = respond
            reply = case.run_agent(allow_actions=False, mode='embodied_only')
            self.assertIsNone(reply.error)
            self.assertIsNone(reply.task_id)
            self.assertEqual(calls, ['avatar_face'])
            self.assertFalse(case.runtime.store.get('run-1')['delivery_eligible'])
        finally:
            case.tearDown()
            case.doCleanups()


if __name__ == '__main__':
    unittest.main()
