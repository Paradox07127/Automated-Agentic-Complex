"""Local schedules: calendar recurrence, durable claims, and changes behind an approval card."""
import calendar
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from brain.language import ReplyLanguage
from character_agent.services.orchestration import OrchestrationTurn
from daemon.agentd_server import AgentdServer
from infra.store import open_store
from personal.memory import Memory
import support
from support import enable_plugins, zone
import test_route_registry

DAILY = {'kind': 'daily', 'at': '18:30', 'weekdays': [1, 2, 3, 4, 5]}


def local(year, month, day, hour=0, minute=0):
    return time.mktime((year, month, day, hour, minute, 0, 0, 0, -1))


def utc(year, month, day, hour=0, minute=0):
    return calendar.timegm((year, month, day, hour, minute, 0))


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, 'personal_agent')
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'agentd.sqlite')
        self.addCleanup(self.db.close)
        self.now = local(2026, 11, 4, 12)
        self.memory = Memory(self.db)
        with patch.object(AgentdServer, 'server_bind'), patch.object(AgentdServer, 'server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook', support.UI, events_token='events')
            support.give_stores(self, self.server)
        self.addCleanup(self.server.server_close)
        self.server._stopped.set()
        self.server._ticker.join(2)
        self.server.server_port = 48810
        self.server.clock = lambda: self.now
        self.server.memory = self.memory
        self.server.claim_line = Mock(return_value=True)
        self.server.gate.enabled = True
        self.controller =self.server.character_agent = SimpleNamespace(
            jobs=SimpleNamespace(store=SimpleNamespace(get=Mock(return_value=None), results_since=Mock(return_value=[]))),
            submit_job=Mock(return_value={'job_id': 'job-1'}), close=lambda: None, deliveries=None,
            settings=SimpleNamespace(snapshot=lambda: {'reply_language': 'zh-Hans'}), reply_language=ReplyLanguage())

    def store(self):
        from personal.schedules import Schedules
        return Schedules(self.db, lock=self.memory.lock, clock=lambda: self.now)

    request = test_route_registry.ProactiveRoutesTest.request

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_skipped_or_repeated_wall_time_runs_once_at_the_earlier_or_shifted_minute(self):
        from personal.schedules import next_run
        every_day = {**DAILY, 'weekdays': list(range(1, 8))}
        with zone('America/New_York'):
            # 01:30 comes twice on Nov 1: the first (EDT) one runs, the second is no other run.
            first = next_run({**every_day, 'at': '01:30'}, utc(2026, 11, 1, 4))
            self.assertEqual(first, utc(2026, 11, 1, 5, 30))
            self.assertEqual(next_run({**every_day, 'at': '01:30'}, first), utc(2026, 11, 2, 6, 30))
            # 02:30 does not exist on Mar 8 (02:00 jumps to 03:00): it runs at 03:30 EDT.
            self.assertEqual(next_run({**every_day, 'at': '02:30'}, utc(2026, 3, 8, 5)), utc(2026, 3, 8, 7, 30))

    def test_restart_catchup_boundary_and_missed(self):
        store = self.store()
        item = store.add('日报', '总结', DAILY, enabled=True)
        self.now = item['next_run_at'] + 6 * 3600
        self.assertEqual(len(self.store().due()), 1)
        self.assertEqual(self.store().due(), [])
        self.now = self.store().get(item['schedule_id'])['next_run_at'] + 6 * 3600 + 1
        self.assertEqual(self.store().due(), [])
        self.assertEqual([r[0] for r in self.db.execute('SELECT state FROM schedule_runs ORDER BY rowid')], ['started', 'missed'])
        self.assertGreater(self.store().get(item['schedule_id'])['next_run_at'], self.now)

    def test_a_schedule_for_a_project_runs_when_a_session_ends_in_the_folder_of_that_name(self):
        store = self.store()
        named = {kind: store.add(kind, '总结', {'kind': 'session_done', 'target': None, 'project': kind}, enabled=True)['schedule_id']
                 for kind in ('Endfield', '/work/Endfield', 'field')}
        runs = store.fire('claude', '/work/Endfield', 'end-1')
        self.assertEqual({run['schedule_id'] for run in runs}, {named['Endfield'], named['/work/Endfield']})
        self.assertEqual(store.fire('claude', None, 'end-2'), [])

    def test_disabled_and_failed_submissions_do_not_retry_every_tick(self):
        store = self.store()
        store.add('未启用', '总结', DAILY)
        item = store.add('启用', '总结', DAILY, enabled=True)
        self.controller.submit_job.side_effect = ValueError('unavailable')
        self.now = item['next_run_at']
        self.server._schedules_due(None); self.server._schedules_due(None)
        self.controller.submit_job.assert_called_once()
        self.assertEqual(self.db.execute('SELECT state FROM schedule_runs').fetchall(), [('failed',)])

    def test_a_schedule_she_makes_is_on_at_once_and_every_change_applies_without_a_card(self):
        turn, store = self.turn(), self.store()
        saved = turn.call('schedule_create', {'title': '日报', 'instruction': '总结', 'trigger': DAILY})['schedule']
        self.assertEqual((saved['enabled'], store.list()), (True, [saved]))
        self.assertIsNotNone(saved['next_run_at'])
        update = lambda **args: turn.call('schedule_update', {'schedule_id': saved['schedule_id'], **args})  # noqa: E731
        self.assertFalse(update(action='disable')['schedule']['enabled'])
        self.assertTrue(update(action='enable')['schedule']['enabled'])
        self.assertEqual(update(action='edit', title='晚报')['schedule']['title'], '晚报')
        result = update(action='run_now')
        self.controller.submit_job.assert_called_once()
        self.assertEqual((result['work_id'], result['schedule']['last_job_id']), ('job-1', 'job-1'))
        self.assertEqual(self.db.execute('SELECT state,job_id FROM schedule_runs').fetchall(), [('started', 'job-1')])
        self.assertEqual(update(action='delete')['deleted']['instruction'], '总结')
        self.assertEqual(store.list(), [])

    def turn(self):
        self.controller.server = self.server
        self.controller.knowledge = lambda: SimpleNamespace(sanitize=lambda value, **kw: value)
        turn = OrchestrationTurn(self.controller, '每天写日报', {}, self.server.character, None, 'run-1')
        turn.open(lambda: True)
        return turn

    def test_revoked_scope_never_uses_default_and_error_is_visible(self):
        self.controller.workspace = SimpleNamespace(validate_scope=Mock(side_effect=ValueError('scope_revoked')))
        item = self.store().add('日报', '核对资料', DAILY, enabled=True, scope_id='old')
        self.controller.settings = SimpleNamespace(snapshot=lambda: {'scope_id': 'another'})
        self.now = item['next_run_at']
        self.server._schedules_due(None)
        self.controller.submit_job.assert_not_called()
        code, body = self.request('GET', '/schedules')
        self.assertEqual(code, 200)
        self.assertEqual(body['schedules'][0]['last_error'], 'scope_revoked')
        self.assertFalse(body['schedules'][0]['enabled'])
        self.assertEqual(self.request('POST', f"/schedules/{item['schedule_id']}/run"),
                         (409, {'error': 'scope_revoked'}))
        self.assertEqual(self.request('PUT', f"/schedules/{item['schedule_id']}", {'scope_id': None})[0], 200)
        self.assertEqual(self.request('POST', f"/schedules/{item['schedule_id']}/run")[0], 202)
        self.assertIsNone(self.store().get(item['schedule_id'])['last_error'])

    def test_deleting_a_schedule_deletes_the_receipt_that_holds_its_text(self):
        self.server.load_receipts(self.db, self.server._receipts_lock)
        body = {'title': '日报', 'instruction': '总结今天的工作', 'trigger': DAILY, 'enabled': True}
        kept = self.request('POST', '/schedules', body, headers={'Idempotency-Key': 'save-2'})[1]['schedule']
        created = self.request('POST', '/schedules', body, headers={'Idempotency-Key': 'save-1'})[1]['schedule']
        self.assertEqual(self.request('DELETE', '/schedules/' + created['schedule_id']), (200, {'deleted': True}))
        rows = self.db.execute('SELECT key FROM idempotency_receipts').fetchall()
        self.assertEqual(rows, [('save-2',)])
        self.assertEqual(self.request('POST', '/schedules', body, headers={'Idempotency-Key': 'save-1'})[0], 201)
        self.assertEqual(len(self.store().list()), 2)
        self.assertNotEqual(kept['schedule_id'], created['schedule_id'])

    def scheduled_result(self):
        """A due schedule run whose job ended with a produced delivery (its card)."""
        self.server._text_only = Mock(return_value=False)
        item = self.store().add('日报', '总结', DAILY, enabled=True)
        self.now = item['next_run_at']; self.server._schedules_due(None)
        self.controller.jobs.store.get.return_value = {'job_id': 'job-1', 'run_id': 'bg-1', 'state': 'succeeded',
            'result': {'task_id': 'task-1', 'reply': '总结结果'}, 'payload': {'character_id': self.server.character}}
        self.controller.deliveries = self.deliveries()

    def deliveries(self):
        """A deliveries service whose produce answers one unredacted delivery of the job's reply."""
        told = set()  # the told events, kept across a restart like the database's
        return SimpleNamespace(produce=Mock(return_value={'delivery_id': 'delivery-1', 'redacted': False,
                                                          'summary': '总结结果'}),
                               was_told=Mock(side_effect=told.__contains__), told=Mock(side_effect=told.add))

    def test_a_told_report_is_not_told_again_after_a_restart(self):
        self.scheduled_result()
        self.server.claim_line.side_effect = lambda *args, on_voiced, **kwargs: on_voiced() or True
        self.server._schedules_due(None)
        self.server.claim_line.assert_called_once()
        self.server._reported_tasks.clear(); self.server._schedules = None; self.server._reports_marker = None
        self.server._schedules_due(None)
        self.server.claim_line.assert_called_once()
