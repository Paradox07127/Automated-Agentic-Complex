"""Task delivery over real shared/run databases."""
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.job_runner import JobRunner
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
        self.memory = Memory(self.db)
        self.tasks = TaskLedger(self.task_db)
        self.jobs = JobStore(self.memory)
        self.runs = RunStore(self.root / 'runs.sqlite')
        self.now = 100.; self.events = []
        self.service = DeliveryService(self.memory, self.runs, self.tasks, self.jobs,
            validate_scope=lambda scope_id: None, clock=lambda: self.now, emit=self.events.append)

    def tearDown(self):
        self.runs.close(); self.task_db.close(); self.db.close(); self.tmp.cleanup()

    def produce_job(self, *, conversation='conversation', reply='The report is ready.'):
        self.now += 1
        job = self.jobs.submit('Report', {'character_id': 'aster', 'source_run_id': 'parent-run',
            'user_request': 'PRIVATE USER INPUT', 'instruction': 'x', 'scope_id': 'scope'},
            conversation_id=conversation, source_turn_id='parent-run')
        self.jobs.claim()
        task_id = 'character-' + job['run_id']
        self.tasks.create(task_id, 'character', str(self.root), 'Report', 'workspace_write')
        self.tasks.transition(task_id, 'approved'); self.tasks.transition(task_id, 'running')
        self.runs.begin(job['run_id'], conversation, 'aster', job['generation'], 'scope', delivery_eligible=True)
        result = {'ok': True, 'artifacts': [{'artifact_id': 'artifact', 'path': 'report.md',
                                             'absolute_path': str(self.root / 'report.md'), 'version': 1}]}
        self.tasks.transition(task_id, 'succeeded', result=result)
        self.runs.finish(job['run_id'], 'completed', task_id=task_id, result=result)
        self.jobs.settle(job['job_id'], 'succeeded', {'task_id': task_id, 'reply': reply},
                         expected_run_id=job['run_id'])
        result = self.service.produce(job['run_id'])
        return {**job, 'task_id': task_id}, result

    def test_a_summary_is_read_without_her_markers_and_sounds_and_keeps_other_brackets_and_links(self):
        _, delivery = self.produce_job(reply='[motion:wave the hand|2]好了(laugh)，见[报告](report.md)和[注]。[intent:gr')
        self.assertEqual(delivery['summary'], '好了，见[报告](report.md)和[注]。')

    def test_an_unclosed_marker_costs_no_other_words_and_the_stored_summary_stays_as_written(self):
        after = 'How to use it: write the marker, then the words.\n' * 2
        for reply, shown in (
                ('The syntax is [motion:\n' + after + 'Done', None),
                ('The syntax is [point: ' + after.replace('\n', ' ') + 'Done', None),
                ('[motion:' + 'w' * 700 + '|2]Done', None),
                ('Done[motion:' + 'wave ' * 100, 'Done'),
                ('好的[int', '好的'),
                ('See [the report](report.md)', None)):
            with self.subTest(reply[:30]):
                job, delivery = self.produce_job(reply=reply)
                self.assertEqual(delivery['summary'], shown or reply)
                self.service.opened(delivery['delivery_id'], 'artifact')
                self.service.artifact_rewritten(job['run_id'], {'artifact_id': 'artifact', 'version': 2})
                payload = json.loads(self.db.execute('SELECT payload FROM personal_deliveries WHERE delivery_id=?',
                                                     (delivery['delivery_id'],)).fetchone()[0])
                self.assertEqual(payload['summary'], reply)
                self.assertEqual((payload['artifacts'][0]['version'], payload['artifacts'][0]['opened_at']), (2, self.now))

    def test_finished_work_is_done_when_it_ends(self):
        job, delivery = self.produce_job()
        self.assertEqual((delivery['state'], delivery['outcome']), ('produced', 'succeeded'))
        self.assertEqual([a['path'] for a in delivery['artifacts']], ['report.md'])
        self.assertEqual(self.service.tasks_page(limit=50)['tasks'][0]['state'], 'succeeded')
        self.assertEqual(self.jobs.resume(job['job_id'], text='Add a page')['state'], 'queued')

    def test_a_page_of_named_runs_holds_only_their_tasks_and_who_works_on_them(self):
        (first, _), (_second, _) = self.produce_job(), self.produce_job()
        rows = self.service.tasks_page(run_ids=[first['run_id'], 'unknown'])['tasks']
        self.assertEqual([(row['job_id'], row['target']) for row in rows], [(first['job_id'], 'character')])

    def test_results_of_an_earlier_version_read_as_done(self):
        job, delivery = self.produce_job()
        for old in ('needs_review', 'accepted', 'rejected'):
            with self.subTest(old):
                with self.db:
                    self.db.execute('UPDATE personal_deliveries SET outcome=?,state=?',
                                    (old, 'presented' if old == 'needs_review' else old))
                    self.db.execute('UPDATE personal_jobs SET state=?', (old,))
                row = self.service.tasks_page(limit=50)['tasks'][0]
                self.assertEqual((row['state'], row['delivery']['state'], row['delivery']['outcome']),
                                 ('succeeded', 'presented', 'succeeded'))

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
            self.service.opened(delivery['delivery_id'], delivery['artifacts'][0]['artifact_id'])

    def test_conversation_forget_preserves_other_delivery_and_removes_owned_steps_mapping(self):
        one, first = self.produce_job(conversation='one')
        _, second = self.produce_job(conversation='two')
        with self.db: forget_index(self.db, conversation_id='one')
        self.assertIsNone(self.service.get(first['delivery_id']))
        self.assertIsNotNone(self.service.get(second['delivery_id']))
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM personal_job_runs WHERE conversation_id=?', ('one',)).fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM personal_delivery_events WHERE delivery_id=?', (first['delivery_id'],)).fetchone()[0], 0)

    def rerun(self, job, state, *, plan, events=60):
        """The job's current run writes `plan` after `events` other events and ends in `state`."""
        run_id, task_id = job['run_id'], 'character-' + job['job_id']
        self.runs.begin(run_id, 'conversation', 'aster', job['generation'], delivery_eligible=True)
        for _ in range(events): self.runs.event(run_id, 'tool_started', {'tool': 'read'})
        if plan:
            self.runs.item({'run_id': run_id, 'item_id': run_id + ':plan', 'seq': 1, 'kind': 'plan', 'status': 'completed',
                            'steps': [{'text': plan, 'status': 'completed'}]})
        self.runs.finish(run_id, state, task_id=task_id, result={'error': plan, 'failure': None})

    def test_a_retried_tasks_detail_shows_its_second_run_and_nothing_once_that_is_taken_back(self):
        first = self.jobs.submit('Report', {'character_id': 'aster', 'user_request': 'request', 'instruction': 'request'})
        self.jobs.claim(); self.rerun(first, 'failed', plan='first')
        self.jobs.settle(first['job_id'], 'interrupted', {'reason': 'shutdown'})
        canonical = 'job:' + first['job_id']
        self.assertEqual(self.service.detail(canonical)['interrupted_reason'], 'shutdown')
        second = self.jobs.resume(first['job_id'])
        self.jobs.claim(); self.rerun(second, 'failed', plan='second')
        self.assertEqual(self.service.detail(canonical), {'run_ids': [second['run_id'], first['run_id']],
            'steps': [{'text': 'second', 'status': 'completed'}], 'failed': {'error': 'second', 'failure': None},
            'interrupted_reason': None})
        self.runs.redact_items([second['run_id']])
        taken = self.service.detail(canonical)
        self.assertEqual((taken['steps'], taken['failed']), ([], None))

    def test_a_restart_delivers_only_what_ended_since_the_last_start(self):
        def ended(ident, state):
            self.tasks.create('character-' + ident, 'character', str(self.root), ident, 'workspace_write')
            for step in ('approved', 'running', state): self.tasks.transition('character-' + ident, step)
            self.runs.begin(ident, 'conversation', 'aster', 0, delivery_eligible=True)
            self.runs.finish(ident, 'completed', task_id='character-' + ident, result={})
        for number in range(3): ended(f'old-{number}', 'interrupted')
        self.runs.db.execute('UPDATE character_runs SET ended_at=50'); self.runs.db.commit()
        self.memory.set_setting('personal_agent_started_at', '60.0')
        ended('last', 'succeeded')
        runner = JobRunner.__new__(JobRunner)
        runner.store = self.runs
        runner.server = SimpleNamespace(memory=self.memory)
        runner.controller = SimpleNamespace(jobs=SimpleNamespace(store=self.jobs), deliveries=self.service)
        runner._recover_jobs = lambda: None
        with patch.object(self.service, 'produce', wraps=self.service.produce) as produce:
            runner.recover()
        self.assertEqual([call.args for call in produce.call_args_list], [('last',)])
        self.assertEqual([row['title'] for row in self.service.list()['deliveries']], ['last'])
