"""Work set for later: that each time starts it once, what stops it, and the chat tool that keeps the list."""
from datetime import datetime
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.egress import EgressPolicy
from brain.language import ReplyLanguage
from character_agent.services.orchestration import OrchestrationTurn
from daemon.agentd_server import AgentdServer
from infra import plugins
from infra.store import open_store
from personal.memory import Memory
from personal.timed import Timed
import support
from support import enable_plugins
import test_route_registry

DAILY = {'clock': '18:30', 'days': [1, 2, 3, 4, 5]}
WORK = {'does': 'work', 'text': '日报', 'instruction': '总结今天的工作', **DAILY}


class TimedWorkTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'personal_agent')
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        self.now = time.mktime((2026, 11, 4, 12, 0, 0, 0, 0, -1))
        self.memory = Memory(self.db)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook', support.UI, events_token='events')
            support.give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server._stopped.set()
        self.server._ticker.join(2)
        self.server.server_port = 48810
        self.server.clock = lambda: self.now
        self.server.memory, self.server.egress = self.memory, EgressPolicy()
        self.memory.set_setting('results_told_from', '0')
        self.server.claim_line = Mock(return_value=True)
        self.timed = self.server.timed = Timed(self.db, clock=lambda: self.now)
        self.server.gate.enabled = True
        self.controller =self.server.character_agent = SimpleNamespace(
            jobs=SimpleNamespace(store=SimpleNamespace(get=Mock(return_value=None), results_since=Mock(return_value=[])), pause=Mock()),
            submit_job=Mock(side_effect=self.submit), close=lambda: None,
            settings=SimpleNamespace(snapshot=lambda: {'reply_language': 'zh-Hans', 'scope_id': None}), reply_language=ReplyLanguage())

    def submit(self, *args, stored, **kwargs):
        stored('job-1')
        return {'job_id': 'job-1'}

    request = test_route_registry.ProactiveRoutesTest.request

    def test_each_time_starts_its_work_once_and_a_failed_start_waits_for_the_next_time(self):
        item = self.timed.add(**WORK)
        self.timed.add(**{**WORK, 'state': 'off'})
        for failure in (None, ValueError('unavailable')):
            self.now = self.timed.get(item['id'])['at']
            self.controller.submit_job.reset_mock()
            self.controller.submit_job.side_effect = failure or self.submit
            self.server._timed_due(); self.server._timed_due()
            self.controller.submit_job.assert_called_once()
            kept = self.timed.get(item['id'])
            self.assertEqual((kept['at'], kept['last_job_id'], kept['last_error']),
                             (self.now + 86400, 'job-1', failure and 'unavailable'))
        [told] = [i['data'] for i in self.server.feed.since(0) if i['event'] == 'announce']
        self.assertEqual((told['kind'], told['headline']), ('timed_failed', '「日报」没有做成，原因在任务页'))

    def test_a_time_that_comes_while_tasks_are_off_is_not_caught_up_when_they_are_on_again(self):
        item = self.timed.add(**WORK)
        self.now = item['at']
        with patch.dict(plugins.resolved, {'personal_agent': False}), self.assertNoLogs(level='WARNING'):
            self.server._timed_due()
        self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        kept = self.timed.get(item['id'])
        self.assertEqual((kept['state'], kept['at'], kept['last_error']), ('on', item['at'] + 86400, 'plugin_off'))

    def test_work_waits_for_the_program_that_does_it_and_reminders_do_not(self):
        self.timed.add(**{**WORK, 'clock': '12:01'})
        self.timed.add('喝水', at=self.now + 60)
        self.now += 60
        jobs, self.controller.jobs = self.controller.jobs, None
        self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        self.assertEqual([i['data']['kind'] for i in self.server.feed.since(0) if i['event'] == 'announce'], ['reminder_due'])
        self.controller.jobs = jobs
        self.server._timed_due()
        self.controller.submit_job.assert_called_once()

    def test_work_the_user_changes_while_it_starts_is_not_done_the_old_way(self):
        item = self.timed.add(**WORK)
        self.now = item['at']

        def changed(*args, **kwargs):
            self.timed.update(item['id'], {'instruction': '只看测试'})
            return self.submit(*args, **kwargs)
        self.controller.submit_job.side_effect = changed
        self.server._timed_due()
        kept = self.timed.get(item['id'])
        self.assertEqual((kept['last_job_id'], kept['last_error'], kept['at']), (None, None, item['at']))

    def test_the_chat_tool_adds_changes_starts_and_deletes_at_once(self):
        turn = self.turn()
        saved = turn.call('timed', {'action': 'add', **WORK})['saved']
        self.assertEqual(turn.call('timed', {'action': 'add', **WORK})['saved']['id'], saved['id'])  # the harness sent it again
        self.assertEqual([item['id'] for item in turn.call('timed', {'action': 'list'})['items']], [saved['id']])
        act = lambda action, **args: turn.call('timed', {'action': action, 'id': saved['id'], **args})  # noqa: E731
        self.assertEqual(act('pause')['saved']['state'], 'off')
        self.assertEqual(act('resume')['saved']['state'], 'on')
        self.assertEqual(act('change', text='晚报', clock='21:00', days=[7])['saved']['days'], [7])
        started = act('run_now')
        self.assertEqual((started['work_id'], started['saved']['last_job_id'], started['saved']['at']),
                         ('job-1', 'job-1', act('snooze', at='2026-11-08T21:00')['saved']['at']))
        self.assertEqual(act('delete')['deleted']['instruction'], WORK['instruction'])
        self.assertEqual((self.timed.list(), act('done')['error']['code']), ([], 'unknown_timed'))

    def test_a_reminder_turned_into_work_in_chat_reports_there_and_reads_the_folder_chosen_there(self):
        self.controller.workspace = SimpleNamespace(validate_scope=Mock())
        turn, here = self.turn('scope-1'), self.server.history.conversations.active
        ident = turn.call('timed', {'action': 'add', 'text': '日报', **DAILY})['saved']['id']
        turn.call('timed', {'action': 'change', 'id': ident, 'does': 'work', 'instruction': '总结今天的工作'})
        kept = self.timed.get(ident)
        self.assertEqual((kept['conversation_id'], kept['scope_id'], kept['days']), (here, 'scope-1', DAILY['days']))
        self.request('PUT', f'/timed/{ident}', {'scope_id': None})
        turn.call('timed', {'action': 'change', 'id': ident, 'does': 'work', 'text': '晚报'})
        self.assertIsNone(self.timed.get(ident)['scope_id'])

    def test_the_chat_tool_takes_one_time_and_counts_seconds_from_the_call(self):
        turn = self.turn()
        add = lambda **args: turn.call('timed', {'action': 'add', 'text': '喝水', **args})  # noqa: E731
        saved = add(in_seconds=90)['saved']
        self.assertEqual(self.timed.get(saved['id'])['at'], self.now + 90)
        self.assertEqual(add(at='2026-11-04T13:00')['saved']['at'], datetime.fromtimestamp(self.now + 3600).astimezone().isoformat())
        for args, code in (({}, 'invalid_time'), ({'in_seconds': 60, 'clock': '09:00'}, 'invalid_time'), ({'at': 'soon'}, 'invalid_time'),
                           ({'in_seconds': 60, 'at': '2026-11-04T13:00'}, 'invalid_time'), ({'at': '2026-11-04T11:00'}, 'time_passed')):
            self.assertEqual(add(**args)['error']['code'], code, args)
        self.assertEqual(len(self.timed.list()), 2)

    def turn(self, scope_id=None):
        self.controller.server = self.server
        self.controller.knowledge = lambda: SimpleNamespace(sanitize=lambda value, **kw: value)
        turn = OrchestrationTurn(self.controller, '每天写日报', {}, self.server.character, scope_id, 'run-1')
        turn.open(lambda: True)
        return turn

    def test_a_revoked_folder_pauses_the_work_and_says_why(self):
        self.controller.workspace = SimpleNamespace(validate_scope=Mock())
        item = self.server.add_timed(scope_id='old', **WORK)
        self.controller.workspace.validate_scope.side_effect = ValueError('scope_revoked')
        self.now = item['at']
        self.server._timed_due()
        self.controller.submit_job.assert_not_called()
        [kept] = self.request('GET', '/timed')[1]['timed']
        self.assertEqual((kept['last_error'], kept['state']), ('scope_revoked', 'off'))
        self.assertEqual(self.request('POST', f"/timed/{item['id']}/run"), (409, {'error': 'scope_revoked'}))
        self.assertEqual(self.request('PUT', f"/timed/{item['id']}", {'scope_id': None})[0], 200)
        self.assertEqual(self.request('POST', f"/timed/{item['id']}/run")[0], 202)
        self.assertIsNone(self.timed.get(item['id'])['last_error'])

    def test_deleting_an_entry_deletes_the_receipt_that_holds_its_text(self):
        self.server.load_receipts(self.db, self.server._receipts_lock)
        kept = self.request('POST', '/timed', WORK, headers={'Idempotency-Key': 'save-2'})[1]['entry']
        created = self.request('POST', '/timed', WORK, headers={'Idempotency-Key': 'save-1'})[1]['entry']
        self.assertEqual(self.request('DELETE', '/timed/' + created['id']), (200, {'deleted': True}))
        self.assertEqual(self.db.execute('SELECT key FROM idempotency_receipts').fetchall(), [('save-2',)])
        self.assertEqual(self.request('POST', '/timed', WORK, headers={'Idempotency-Key': 'save-1'})[0], 201)
        self.assertEqual(len(self.timed.list()), 2)
        self.assertNotEqual(kept['id'], created['id'])


if __name__ == '__main__':
    unittest.main()
