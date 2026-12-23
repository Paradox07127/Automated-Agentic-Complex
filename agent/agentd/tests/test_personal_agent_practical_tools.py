"""Practical task receipts, authority boundaries and embodied-response isolation."""
from datetime import datetime, timezone
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.reminders import ReminderTurn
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
        first = self.turn().call('reminder_create', args)
        self.assertTrue(first['saved'])
        self.assertEqual(first['reminder']['state'], 'armed')
        other = open_store(self.path)
        try:
            self.controller.server.commitments = Commitments(other, clock=lambda: self.now)
            retry = self.turn().call('reminder_create', args)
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
                at = datetime.fromisoformat(result['reminder']['due_at'])
                self.assertEqual(at.timestamp(), self.now + 90)
                days = (at.date() - datetime.fromtimestamp(self.now).date()).days
                self.assertEqual((days, at.hour, at.minute, at.second), local)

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

    def test_snoozing_a_repeating_reminder_moves_only_this_occurrence(self):
        item = self.store.add('喝水', self.now + 600, repeat='daily')
        [listed] = self.turn().call('reminders_list', {})['items']
        result = self.turn().call('reminder_update', {'reminder_id': listed['id'], 'expected_revision': listed['revision'],
                                                      'action': 'snooze', 'due_at': self.iso(1800)})
        self.assertEqual(datetime.fromisoformat(result['reminder']['due_at']).timestamp(), self.now + 1800)
        self.now += 1800
        self.store.due()
        self.assertEqual(self.store.fulfill(item['id'], None)['due_at'], occurrence(item['due_at'], 'daily', self.now))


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
