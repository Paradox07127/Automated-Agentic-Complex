"""Task delivery over real shared/run databases."""
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.deliveries import DeliveryError, DeliveryService, forget_index
from character_agent.services.jobs import JobStore
from character_agent.services.store import RunStore
from personal.memory import Memory
from infra.store import open_store
from sessions.tasks import TaskLedger


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.db = open_store(self.root / 'domain.sqlite')
        self.task_db = open_store(self.root / 'domain.sqlite')  # Production uses separate connections.
        self.memory = Memory(self.db)  # A non-reentrant lock must also work.
        self.tasks = TaskLedger(self.task_db)
        self.jobs = JobStore(self.memory)
        self.runs = RunStore(self.root / 'runs.sqlite')
        self.now = 100.; self.events = []
        self.service = DeliveryService(self.memory, self.runs, self.tasks, self.jobs,
            validate_scope=lambda scope_id: None, clock=lambda: self.now, emit=self.events.append)

    def tearDown(self):
        self.runs.close(); self.task_db.close(); self.db.close(); self.tmp.cleanup()

    def produce_job(self, *, goal=None, state='needs_review', conversation='conversation', existing=None):
        self.now += 1
        job = self.jobs.submit('Report', {'character_id': 'aster', 'source_run_id': 'parent-run',
            'user_request': 'PRIVATE USER INPUT', 'scope_id': 'scope'}, goal,
            conversation_id=conversation, source_turn_id='parent-run') if existing is None else self.jobs.resume(existing['job_id'])
        self.jobs.claim()
        task_id = 'character-' + (existing['run_id'] if existing else job['run_id'])
        if existing:
            task_id = existing['task_id']
            self.tasks.resume_character(task_id)
        else:
            self.tasks.create(task_id, 'character', str(self.root), 'Report', 'workspace_write')
            self.tasks.transition(task_id, 'approved'); self.tasks.transition(task_id, 'running')
        self.runs.begin(job['run_id'], conversation, 'aster', job['generation'], 'scope', delivery_eligible=True)
        self.runs.event(job['run_id'], 'running', {'backend': 'codex'})
        self.runs.event(job['run_id'], 'tool_started', {'tool': 'artifact_write', 'tool_call_id': 'private-opaque-id'})
        self.runs.item({'run_id': job['run_id'], 'item_id': 'tool-item', 'seq': 1, 'kind': 'tool_result',
            'status': 'completed', 'summary': 'PRIVATE TOOL OUTPUT', 'text': 'PRIVATE TOOL BODY'})
        self.runs.event(job['run_id'], 'tool_finished', {'tool': 'artifact_write', 'tool_call_id': 'private-opaque-id'})
        checks = {'ok': state != 'failed', 'self_checked': state == 'succeeded', 'checks': [{'name': 'structure', 'ok': True}],
                  'artifacts': [{'artifact_id': 'artifact', 'path': 'report.md', 'absolute_path': str(self.root / 'report.md'),
                                 'version': 1, 'sha256': 'digest', 'self_checked': state == 'succeeded'}]}
        self.tasks.transition(task_id, 'returned'); self.tasks.transition(task_id, 'verifying')
        self.tasks.transition(task_id, state, result=checks)
        self.runs.finish(job['run_id'], 'completed', task_id=task_id, result=checks)
        self.jobs.settle(job['job_id'], state, {'task_id': task_id, 'reply': 'The report is ready.', 'validation': checks},
                         expected_run_id=job['run_id'])
        result = self.service.produce(job['run_id'])
        return {**job, 'task_id': task_id}, result

    @staticmethod
    def version(delivery):
        return {'expected_revision': delivery['revision'], 'generation': delivery['generation']}

    def test_presented_and_viewed_are_distinct_idempotent_and_never_accept(self):
        job, delivery = self.produce_job()
        self.assertEqual(delivery['state'], 'produced')
        presented = self.service.receipt(delivery['delivery_id'], 'presented', **self.version(delivery))
        self.assertIsNotNone(presented['presented_at']); self.assertIsNone(presented['viewed_at'])
        again = self.service.receipt(delivery['delivery_id'], 'presented', **self.version(presented))
        self.assertEqual(again['revision'], presented['revision'])
        viewed = self.service.receipt(delivery['delivery_id'], 'viewed', **self.version(presented))
        self.assertEqual(viewed['state'], 'viewed'); self.assertIsNotNone(viewed['viewed_at'])
        self.assertIsNone(viewed['decision_source'])
        self.assertEqual(self.jobs.get(job['job_id'])['state'], 'needs_review')
        self.assertEqual(self.tasks.get(job['task_id'])['state'], 'needs_review')

    def test_accept_is_one_transaction_and_preserves_verification_evidence(self):
        goal = self.jobs.create_goal('Goal', 'Finish the report')
        job, delivery = self.produce_job(goal=goal['goal_id'])
        result = self.service.decide(delivery['canonical_task_id'], delivery['delivery_id'], 'accept', **self.version(delivery))
        self.assertEqual(result['delivery']['state'], 'accepted')
        self.assertEqual(result['delivery']['decision_source'], 'user')
        self.assertEqual(result['delivery']['verification_source'], 'unverified')
        task = self.tasks.get(job['task_id']); stored_job = self.jobs.get(job['job_id'])
        self.assertEqual((task['state'], stored_job['state']), ('accepted', 'accepted'))
        self.assertEqual(task['result']['checks'], [{'name': 'structure', 'ok': True}])
        self.assertFalse(task['result']['self_checked'])
        self.assertEqual(stored_job['result']['validation']['checks'], task['result']['checks'])
        current_goal = self.jobs.goal(goal['goal_id'])
        self.assertEqual(current_goal['state'], 'active')
        self.assertEqual(self.jobs.update_goal(goal['goal_id'], current_goal['revision'], 'completed')['state'], 'completed')

    def test_temporary_turn_or_revoked_scope_prevents_late_delivery(self):
        job, _ = self.produce_job()
        with self.db: forget_index(self.db, [job['run_id']])
        self.assertIsNone(self.service.produce(job['run_id'], remember=False, summary='TEMP PRIVATE'))
        with patch.object(self.service, 'validate_scope', side_effect=ValueError('scope_revoked')):
            self.assertIsNone(self.service.produce(job['run_id'], summary='PRIVATE LATE RESULT'))
        self.assertEqual(self.service.list()['deliveries'], [])

    def test_revoke_erases_payload_and_blocks_late_receipts_or_reproduction(self):
        job, delivery = self.produce_job()
        self.service.revoke([job['run_id']])
        revoked = self.service.get(delivery['delivery_id'])
        self.assertTrue(revoked['redacted'])
        self.assertEqual((revoked['summary'], revoked['title'], revoked['artifacts']), ('', '', []))
        self.assertEqual(self.service.produce(job['run_id'], summary='LEAK'), revoked)
        with self.assertRaisesRegex(DeliveryError, 'delivery_revoked'):
            self.service.decide(delivery['canonical_task_id'], delivery['delivery_id'], 'accept', **self.version(revoked))

    def test_conversation_forget_preserves_other_delivery_and_removes_owned_steps_mapping(self):
        one, first = self.produce_job(conversation='one')
        _, second = self.produce_job(conversation='two')
        with self.db: forget_index(self.db, conversation_id='one')
        self.assertIsNone(self.service.get(first['delivery_id']))
        self.assertIsNotNone(self.service.get(second['delivery_id']))
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM personal_job_runs WHERE conversation_id=?', ('one',)).fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM personal_delivery_events WHERE delivery_id=?', (first['delivery_id'],)).fetchone()[0], 0)

    def test_competing_accept_reject_has_one_winner(self):
        _, delivery = self.produce_job()
        results = []
        def decide(action):
            try:
                result = self.service.decide(delivery['canonical_task_id'], delivery['delivery_id'], action, **self.version(delivery))
                results.append(result['delivery']['state'])
            except DeliveryError as error: results.append(error.code)
        workers = [threading.Thread(target=decide, args=(action,)) for action in ('accept', 'reject')]
        for worker in workers: worker.start()
        for worker in workers: worker.join(2)
        self.assertTrue(all(not worker.is_alive() for worker in workers))
        self.assertIn('delivery_version_changed', results)
        self.assertEqual(len(set(results) & {'accepted', 'rejected'}), 1)
