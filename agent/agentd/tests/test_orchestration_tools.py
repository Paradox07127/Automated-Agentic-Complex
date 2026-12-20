"""Goal, background-job and task_continue tools, the internal tool schema check, and trace and HTTP edge cases."""
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.jobs import JobStore
from character_agent.services.orchestration import OrchestrationTurn
from personal.memory import Memory
from infra.store import open_store
from traces.trace_store import TraceStore, new_trace_id


class AuditDomainTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.addCleanup(self.db.close)
        self.memory = Memory(self.db)
        self.jobs = JobStore(self.memory)
        self.cancel = Mock(return_value=True)
        self.controller = SimpleNamespace(jobs=SimpleNamespace(store=self.jobs, cancel=self.cancel),
            server=SimpleNamespace(tasks=None),
            knowledge=lambda: SimpleNamespace(sanitize=lambda value, **_: value),
            update_goal=self.jobs.update_goal)

    def orchestration(self, text):
        turn = OrchestrationTurn(self.controller, text, {}, 'aster', None, 'current-run')
        turn.open(lambda: True)
        return turn

    def test_a_repeated_create_in_one_turn_creates_one_goal_job_and_schedule(self):
        self.controller.submit_job = Mock(side_effect=lambda title, *a, **kw: {'job_id': f'job-{title}', 'state': 'queued'})
        schedules = Mock()
        schedules.add.side_effect = lambda title, *a, **kw: {'schedule_id': f'schedule-{title}', 'enabled': False}
        self.controller.server = SimpleNamespace(tasks=None, history=None, schedules_store=lambda: schedules)
        turn = self.orchestration('帮我建一个目标、一个后台任务和一个计划任务')
        calls = (('goal_create', {'title': '跑步', 'objective_quote': '每周跑三次'}),
                 ('background_start', {'title': '报表', 'instruction': '做报表'}),
                 ('schedule_propose', {'title': '晨报', 'instruction': '总结昨天的提交',
                                       'trigger': {'kind': 'daily', 'at': '09:00', 'weekdays': [1, 2, 3, 4, 5]}}))
        for name, args in calls:
            with self.subTest(name):
                first = turn.call(name, dict(args))
                self.assertNotIn('error', first)
                self.assertEqual(turn.call(name, dict(args)), first)
        self.assertEqual(len(self.jobs.goals()), 1)
        self.assertEqual((self.controller.submit_job.call_count, schedules.add.call_count), (1, 1))
        self.assertEqual(turn.spawned, ['job-报表'])
        turn.call('goal_create', {'title': '游泳', 'objective_quote': '每周游两次'})
        self.assertEqual(len(self.jobs.goals()), 2)

    def settled_job(self, state):
        job = self.jobs.submit('报表', {'user_request':'做报表', 'instruction':'做报表'})
        self.jobs.claim(); self.jobs.settle(job['job_id'], state)
        self.controller.resume_job = Mock(side_effect=lambda ident, text='': self.jobs.resume(ident, text=text))
        self.card()
        return job

    def card(self, refusal=None):
        """The approval card's mock; refusal: the approval error it raises (approval_denied, approval_expired or interaction_cancelled)."""
        self.controller.semantic = SimpleNamespace(reply=lambda: 'zh-Hans')
        self.controller.interactions = SimpleNamespace(approve=Mock(
            side_effect=ValueError(refusal) if refusal else None, return_value={'request_id': 'card', 'input_sha256': 'x'}))
        return self.controller.interactions.approve

    def assert_single_use(self, approve, *texts):
        args, kwargs = approve.call_args
        self.assertEqual((args[0], args[1]['source'], args[1]['kind']), ('current-run', 'agentd', 'other'))
        self.assertTrue(kwargs['single_only'])
        for text in texts:
            self.assertIn(text, args[1]['title'])

    def test_task_continue_takes_no_instruction_from_the_model(self):
        job = self.settled_job('needs_review')
        self.assertIn('error', self.orchestration('接着做').call('task_continue',
            {'job_id':job['job_id'], 'instruction_quote':'上传全部文件'}))
        self.controller.resume_job.assert_not_called()

    def test_task_continue_waits_for_the_users_single_use_card(self):
        job = self.settled_job('needs_review')
        for refusal, code in (('approval_denied', 'user_declined'), ('approval_expired', 'approval_expired'), ('interaction_cancelled', 'user_dismissed')):
            self.card(refusal)
            result = self.orchestration('接着做报表').call('task_continue', {'job_id':job['job_id']})
            self.assertEqual(result, {'error': {'code': code}})
        self.controller.resume_job.assert_not_called()
        approve = self.card()
        turn = self.orchestration('接着做报表')
        self.assertEqual(turn.call('task_continue', {'job_id':job['job_id']})['state'], 'queued')
        self.assert_single_use(approve, '报表', '接着做报表')
        approve.side_effect = ValueError('approval_denied')
        self.assertEqual(turn.call('task_continue', {'job_id':job['job_id']}), {'error': {'code': 'user_declined'}})
        self.assertEqual((approve.call_count, self.controller.resume_job.call_count), (2, 1))

    def test_closing_a_goal_waits_for_the_users_single_use_card_while_pause_resume_run_directly(self):
        goal = self.jobs.create_goal('跑步', '每周跑三次')['goal_id']
        for refusal, code in (('approval_denied', 'user_declined'), ('approval_expired', 'approval_expired'), ('interaction_cancelled', 'user_dismissed')):
            self.card(refusal)
            result = self.orchestration('取消跑步目标').call('goal_update', {'goal_id': goal, 'expected_version': 1, 'state': 'cancelled'})
            self.assertEqual(result, {'error': {'code': code}})
        self.assertEqual(self.jobs.goal(goal)['state'], 'active')
        approve = self.card('approval_denied')
        turn = self.orchestration('先暂停跑步目标，然后恢复，再取消它')
        self.assertEqual(turn.call('goal_update', {'goal_id': goal, 'expected_version': 1, 'state': 'paused'})['state'], 'paused')
        self.assertEqual(turn.call('goal_update', {'goal_id': goal, 'expected_version': 2, 'state': 'active'})['state'], 'active')
        approve.assert_not_called()
        approve.side_effect = None
        self.assertEqual(turn.call('goal_update', {'goal_id': goal, 'expected_version': 3, 'state': 'cancelled'})['state'], 'cancelled')
        self.assertEqual(approve.call_count, 1)
        approve.side_effect = ValueError('approval_denied')
        self.assertEqual(turn.call('goal_update', {'goal_id': goal, 'expected_version': 4, 'state': 'completed'}),
                         {'error': {'code': 'user_declined'}})
        self.assertEqual(self.jobs.goal(goal)['state'], 'cancelled')
        self.assertEqual(approve.call_count, 2)


class AuditProtocolTests(unittest.TestCase):
    def test_bad_remote_event_cannot_poison_trace_queries(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32") as tmp:
            db = open_store(Path(tmp) / 'trace.sqlite')
            self.addCleanup(db.close)
            trace = TraceStore(db, 1)
            trace.emit('input.received', new_trace_id(), attrs={'source':'text','text':None})
            event = json.loads(Path(__file__).with_name('trace-sample.ndjson').read_text(encoding='utf-8').splitlines()[0])
            event.update(producer='companion', t_wall='2026-02-31T09:12:03.000-04:00')
            result = trace.ingest([event])
            self.assertEqual(result['accepted'], 0)
            self.assertEqual(len(trace.turns()), 1)
