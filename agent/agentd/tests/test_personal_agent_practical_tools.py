"""Practical task receipts, authority boundaries and embodied-response isolation."""
from datetime import datetime, timezone
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.reminders import ReminderTurn
from infra import plugins
from personal.commitments import Commitments, occurrence
from infra.store import open_store


class ReminderToolsTests(unittest.TestCase):
    def setUp(self):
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

    def test_a_relative_reminder_lands_that_many_seconds_after_the_call_across_minute_hour_and_midnight(self):
        # The prompt's local time has no seconds; the program's own clock at the call counts, to the second.
        for label, start, local in (('minute', (10, 15, 50), (0, 10, 17, 20)), ('hour', (10, 59, 30), (0, 11, 1, 0)),
                                    ('midnight', (23, 59, 45), (1, 0, 1, 15))):
            with self.subTest(label):
                today = time.localtime(self.now)
                self.now = time.mktime((today.tm_year, today.tm_mon, today.tm_mday, *start, 0, 0, -1))
                result = self.turn(f'run-{label}').call('reminder_create', {'text': '喝水', 'due_in_seconds': 90})
                due = result['reminder']['due_at']
                self.assertEqual(due, self.now + 90)
                at = datetime.fromtimestamp(due)
                days = (at.date() - datetime.fromtimestamp(self.now).date()).days
                self.assertEqual((days, at.hour, at.minute, at.second), local)

    def test_a_relative_reminder_retried_later_in_its_run_is_the_same_reminder(self):
        args = {'text': '喝水', 'due_in_seconds': 90}
        first = self.turn().call('reminder_create', args, 'call-one')
        self.now += 5
        retry = self.turn().call('reminder_create', args, 'call-two')
        self.assertEqual(retry['reminder'], first['reminder'])
        self.assertEqual([i['due_at'] for i in self.store.list()], [self.now - 5 + 90])

    def test_a_reminder_takes_exactly_one_of_a_clock_time_a_relative_time_or_a_trigger(self):
        both = {'text': '喝水', 'due_at': self.iso(), 'due_in_seconds': 90}
        self.assertEqual(self.turn().call('reminder_create', both)['error']['code'], 'reminder_time_or_trigger_required')
        absolute = self.turn().call('reminder_create', {'text': '喝水', 'due_at': self.iso(600)})
        self.assertEqual(absolute['reminder']['due_at'], self.now + 600)
        [create] = [d for d in ReminderTurn.tool_definitions() if d['name'] == 'reminder_create']
        self.assertIn('due_in_seconds when the user says how long from now', create['description'])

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

    def test_snoozing_a_repeating_reminder_moves_only_this_occurrence(self):
        item = self.store.add('喝水', self.now + 600, repeat='daily')
        with patch.dict(plugins.resolved, personal_agent=False):  # snooze and complete need no plug-in
            [update] = [d for d in ReminderTurn.tool_definitions() if d['name'] == 'reminder_update']
            self.assertEqual(update['input_schema']['properties']['action']['enum'], ['cancel', 'reschedule', 'complete', 'snooze'])
            result = self.update(item, 'snooze', due_at=self.iso(1800))
        self.assertEqual(result.get('reminder', {}).get('due_at'), self.now + 1800, result)
        self.now += 1800
        self.store.due()
        self.assertEqual(self.store.fulfill(item['id'], None)['due_at'], occurrence(item['due_at'], 'daily', self.now))

    def test_snooze_and_reschedule_take_a_time_from_now_as_create_does(self):
        for action in ('snooze', 'reschedule'):
            for repeat in (None, 'daily'):
                with self.subTest(action, repeat=repeat):
                    item = self.store.add('喝水', self.now + 600, repeat=repeat)
                    self.now += 7
                    result = self.update(item, action, due_in_seconds=900)
                    if repeat is None:
                        self.assertEqual(result.get('reminder', {}).get('due_at'), self.now + 900, result)
                    self.now += 1  # a retry of the same call later in its run replays the first answer
                    self.assertEqual(self.update(item, action, due_in_seconds=900), result)
                    self.assertEqual(self.store._get(item['id'])['due_at'], result['reminder']['due_at'])
        item = self.store.add('喝水', self.now + 600)
        created = self.turn().call('reminder_create', {'text': '喝水', 'due_in_seconds': 0})['error']['code']
        for action, args, code in (('snooze', {'due_in_seconds': 0}, created),
                                   ('reschedule', {'due_in_seconds': 366 * 86400 + 1}, created),
                                   ('snooze', {'due_in_seconds': 900, 'due_at': self.iso()}, 'invalid_reminder_time'),
                                   ('cancel', {'due_in_seconds': 900}, 'unexpected_reminder_time')):
            with self.subTest(args=args):
                self.assertEqual(self.update(item, action, **args)['error']['code'], code)
        self.assertEqual(self.store._get(item['id'])['due_at'], self.now + 600)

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
