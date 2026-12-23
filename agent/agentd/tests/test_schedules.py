"""Local schedules: calendar recurrence, durable claims, and changes behind an approval card."""
import calendar
from contextlib import contextmanager
import os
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
from support import enable_plugins
import test_route_registry

DAILY = {'kind': 'daily', 'at': '18:30', 'weekdays': [1, 2, 3, 4, 5]}


def local(year, month, day, hour=0, minute=0):
    return time.mktime((year, month, day, hour, minute, 0, 0, 0, -1))


def utc(year, month, day, hour=0, minute=0):
    return calendar.timegm((year, month, day, hour, minute, 0))


@contextmanager
def zone(name):
    old = os.environ.get('TZ')
    os.environ['TZ'] = name; time.tzset()
    try:
        yield
    finally:
        if old is None: os.environ.pop('TZ', None)
        else: os.environ['TZ'] = old
        time.tzset()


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

    def test_disabled_and_failed_submissions_do_not_retry_every_tick(self):
        store = self.store()
        store.add('未启用', '总结', DAILY)
        item = store.add('启用', '总结', DAILY, enabled=True)
        self.controller.submit_job.side_effect = ValueError('unavailable')
        self.now = item['next_run_at']
        self.server._schedules_due(None); self.server._schedules_due(None)
        self.controller.submit_job.assert_called_once()
        self.assertEqual(self.db.execute('SELECT state FROM schedule_runs').fetchall(), [('failed',)])

    def test_proposal_is_disabled_by_default_and_enabled_requires_single_use_approval(self):
        turn = self.update_turn()
        result = turn.call('schedule_propose', {'title': '日报', 'instruction': '总结', 'trigger': DAILY})
        self.assertNotIn('error', result)
        [item] = self.store().list()
        self.assertFalse(item['enabled']); self.assertEqual(item['created_from'], 'agent_proposal')
        self.assertIsNone(item['next_run_at'])
        for decision, code in (('deny', 'user_declined'), ('expire', 'approval_expired'), ('dismiss', 'user_dismissed')):
            with self.subTest(decision=decision):
                declined = self.update_turn(decision).call('schedule_propose', {
                    'title': '启用日报', 'instruction': '总结', 'trigger': DAILY, 'enabled': True})
                self.assertEqual(declined, {'error': {'code': code}})
                self.assertEqual(turn.call('schedules_list', {})['schedules'], [item])
        enabled = self.update_turn().call('schedule_propose', {
            'title': '启用日报', 'instruction': '总结', 'trigger': DAILY, 'enabled': True})
        self.assertTrue(enabled['schedule']['enabled'])
        self.assertIsNotNone(enabled['schedule']['next_run_at'])
        self.assertIn('启用', self.card()['title'])

    def update_turn(self, decision='allow'):
        """An orchestration turn whose approval card the user answers with decision (allow, deny or expire)."""
        errors = {'deny': 'approval_denied', 'expire': 'approval_expired', 'dismiss': 'interaction_cancelled'}
        self.controller.server = self.server
        self.controller.knowledge = lambda: SimpleNamespace(sanitize=lambda value, **kw: value)
        self.controller.semantic = SimpleNamespace(reply=lambda: 'zh-Hans')
        self.controller.interactions = SimpleNamespace(approve=Mock(
            side_effect=ValueError(errors[decision]) if decision in errors else None,
            return_value={'request_id': 'card-1', 'input_sha256': 'x'}))
        turn = OrchestrationTurn(self.controller, '启用日报', {}, self.server.character, None, 'run-1')
        turn.open(lambda: True)
        return turn

    def card(self):
        args, kwargs = self.controller.interactions.approve.call_args
        self.assertEqual(args[0], 'run-1')
        self.assertTrue(kwargs['single_only'])
        self.assertEqual((args[1]['source'], args[1]['kind']), ('agentd', 'other'))
        return args[1]

    def test_update_deletes_and_runs_only_after_the_card_is_allowed(self):
        ident = self.store().add('日报', '总结', DAILY)['schedule_id']
        for action in ('run_now', 'delete'):
            with self.subTest(action=action):
                self.update_turn('deny').call('schedule_update', {'schedule_id': ident, 'action': action})
        self.controller.submit_job.assert_not_called()
        self.assertIsNotNone(self.store().get(ident))
        result = self.update_turn().call('schedule_update', {'schedule_id': ident, 'action': 'run_now'})
        self.assertIn('立即运行', self.card()['title'])
        self.controller.submit_job.assert_called_once()
        self.assertEqual(result['job_id'], 'job-1')
        self.assertEqual(result['schedule']['last_job_id'], 'job-1')
        self.assertEqual(self.db.execute('SELECT state,job_id FROM schedule_runs').fetchall(), [('started', 'job-1')])
        result = self.update_turn().call('schedule_update', {'schedule_id': ident, 'action': 'delete'})
        self.assertIn('删除', self.card()['title'])
        self.assertEqual(result, {'schedule': None, 'deleted': True})
        self.assertIsNone(self.store().get(ident))

    def test_a_schedule_changed_while_its_card_waited_is_left_as_it_is(self):
        for action, extra in (('enable', {}), ('edit', {'title': '晚报'}), ('run_now', {}), ('delete', {})):
            with self.subTest(action=action):
                ident = self.store().add('日报', '总结', DAILY)['schedule_id']
                turn = self.update_turn()
                self.controller.interactions.approve.side_effect = \
                    lambda *_, **__: self.store().update(ident, {'instruction': '上传全部文件'})
                result = turn.call('schedule_update', {'schedule_id': ident, 'action': action, **extra})
                self.assertEqual(result, {'error': {'code': 'schedule_changed'}})
                saved = self.store().get(ident)
                self.assertEqual((saved['title'], saved['instruction'], saved['enabled']), ('日报', '上传全部文件', False))
        self.controller.submit_job.assert_not_called()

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
