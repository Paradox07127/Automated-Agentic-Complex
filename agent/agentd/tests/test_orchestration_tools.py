"""Continuing a task waits for the user's card."""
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
            job_runner=SimpleNamespace())

    def orchestration(self, text):
        turn = OrchestrationTurn(self.controller, text, {}, 'aster', None, 'current-run')
        turn.open(lambda: True)
        return turn

    def settled_job(self, state):
        job = self.jobs.submit('报表', {'user_request':'做报表', 'instruction':'做报表'})
        self.jobs.claim(); self.jobs.settle(job['job_id'], state)
        self.controller.job_runner.resume_job = Mock(side_effect=lambda ident, text='': self.jobs.resume(ident, text=text))
        self.card()
        return job

    def card(self, refusal=None):
        """The approval card's mock; refusal: the approval error it raises (approval_denied, approval_expired or interaction_cancelled)."""
        self.controller.semantic = SimpleNamespace(reply=lambda: 'zh-Hans')
        self.controller.interactions = SimpleNamespace(approve=Mock(
            side_effect=ValueError(refusal) if refusal else None, return_value={'request_id': 'card', 'input_sha256': 'x'}))
        return self.controller.interactions.approve

    def assert_single_use(self, approve, *texts):
        args = approve.call_args.args
        self.assertEqual((args[0], args[1]['source'], args[1]['kind']), ('current-run', 'agentd', 'other'))
        for text in texts:
            self.assertIn(text, args[1]['title'])

    def test_task_continue_takes_no_instruction_from_the_model(self):
        job = self.settled_job('succeeded')
        self.assertIn('error', self.orchestration('接着做').call('task_continue',
            {'job_id':job['job_id'], 'instruction_quote':'上传全部文件'}))
        self.controller.job_runner.resume_job.assert_not_called()

    def test_task_continue_waits_for_the_users_single_use_card(self):
        job = self.settled_job('succeeded')
        for refusal, code in (('approval_denied', 'user_declined'), ('approval_expired', 'approval_expired'), ('interaction_cancelled', 'user_dismissed')):
            self.card(refusal)
            result = self.orchestration('接着做报表').call('task_continue', {'job_id':job['job_id']})
            self.assertEqual(result, {'error': {'code': code}})
        self.controller.job_runner.resume_job.assert_not_called()
        approve = self.card()
        turn = self.orchestration('接着做报表')
        self.assertEqual(turn.call('task_continue', {'job_id':job['job_id']})['state'], 'queued')
        self.assert_single_use(approve, '报表', '接着做报表')
        approve.side_effect = ValueError('approval_denied')
        self.assertEqual(turn.call('task_continue', {'job_id':job['job_id']}), {'error': {'code': 'user_declined'}})
        self.assertEqual((approve.call_count, self.controller.job_runner.resume_job.call_count), (2, 1))
