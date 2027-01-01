from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

import support
from character_agent.services.jobs import JobStore, JobCoordinator
from character_agent.services.store import RunStore
from personal.history import History
from personal.memory import Memory
from infra.store import open_store


class JobTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite'); self.addCleanup(self.db.close)
        self.memory = Memory(self.db)
        self.now = 1800000000.
        self.store = JobStore(self.memory, clock=lambda: self.now)
        self.coordinator = None

    def tearDown(self):
        if self.coordinator: self.coordinator.close()

    def job(self, title='整理资料', **options):
        return self.store.submit(title, {'user_request': 'synthetic-private-request', 'instruction': 'x'}, **options)

    def wait(self, predicate):
        support.until(self, predicate, timeout=support.HANG)

    def test_a_job_queued_under_a_goal_an_earlier_version_paused_runs(self):
        job = self.job()
        self.db.execute("INSERT INTO personal_goals VALUES('g','项目','资料核查','paused',1,1,1)")
        self.db.execute("UPDATE personal_jobs SET goal_id='g'"); self.db.commit()
        self.assertEqual(self.store.claim()['job_id'], job['job_id'])

    def test_finished_work_of_any_version_reads_as_done_and_can_go_on(self):
        for stored in ('succeeded', 'needs_review', 'accepted', 'rejected'):
            with self.subTest(stored):
                job = self.job(); self.store.claim(); self.store.settle(job['job_id'], stored)
                self.assertEqual(self.store.get(job['job_id'])['state'], 'succeeded')
                self.assertEqual([row['job_id'] for row in self.store.list(states=['succeeded'])], [job['job_id']])
                self.assertEqual([row['job_id'] for row in self.store.results_since(0)], [job['job_id']])
                resumed = self.store.resume(job['job_id'], text='再加一页')
                self.assertEqual((resumed['state'], resumed['previous_run_id']), ('queued', job['run_id']))
                self.store.claim(); self.store.settle(job['job_id'], 'cancelled')

    def test_a_run_finds_its_job_by_key_and_only_while_it_is_the_jobs_current_run(self):
        jobs = [self.job(str(n), conversation_id='c') for n in range(20)]
        for job in jobs: self.store.claim(); self.store.settle(job['job_id'], 'succeeded')
        resumed = self.store.resume(jobs[3]['job_id'])
        self.assertIsNone(self.store.by_run(jobs[3]['run_id']))
        self.assertEqual(self.store.by_run(resumed['run_id'])['job_id'], jobs[3]['job_id'])
        self.assertIsNone(self.store.by_run('unknown'))
        self.assertEqual([job['job_id'] for job in self.store.list(conversation_id='c', limit=1)], [jobs[-1]['job_id']])

    def test_a_failed_job_change_cannot_take_effect_with_the_next_save(self):
        job = self.job()
        ident = job['job_id']
        for change in (self.store.claim, lambda: self.store.settle(ident, 'succeeded'),
                       lambda: self.store.resume(ident, text='再加一页')):
            before = self.store.get(ident, private=True)
            self.db.execute("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON personal_job_events "
                            "BEGIN SELECT RAISE(ABORT, 'event write failed'); END")
            with self.assertRaisesRegex(sqlite3.IntegrityError, 'event write failed'):
                change()
            self.db.execute('DROP TRIGGER fail_event')
            self.memory.set_setting('unrelated', 'saved')
            self.assertEqual(self.store.get(ident, private=True), before)
            change()

    def topic_with_a_turn(self, runs):
        """The delete() of a topic that holds the turn 'said'."""
        history = History(self.db, character_id='aster')
        topic = history.conversations.create('话题')
        history.record(turn_id='said', source='text', character_id='aster', persona_revision=None, user_text='再加上张三的工资',
                       reply='好', state='completed', started_at=1)
        return lambda: history.conversations.delete(topic['id'], {'expected_version': topic['revision']}, runs=runs)

    def test_a_delete_that_failed_finds_the_job_that_read_the_words_again(self):
        fail = mock.Mock()
        runs = RunStore(Path(self.tmp.name) / 'runs.sqlite', forget_files=fail); self.addCleanup(runs.close)
        forget = self.topic_with_a_turn(runs)
        job = self.job(); self.store.claim()
        _, word = self.store.add(job['job_id'], job['run_id'], '再加上张三的工资', '', 'said')
        self.store.mark_read(job['run_id'], word, True)
        fail.side_effect = [sqlite3.OperationalError('database or disk is full'), None]
        with self.assertRaises(sqlite3.OperationalError): forget()
        self.assertIn('张三', self.store.get(job['job_id'], private=True)['payload']['user_request'])
        self.assertEqual([(found['job_id'], read) for found, _, read in forget()[1]], [(job['job_id'], True)])
        self.assertNotIn('张三', self.store.get(job['job_id'], private=True)['payload']['user_request'])

    def test_a_job_whose_payload_cannot_be_read_stops_no_deletion(self):
        runs = RunStore(Path(self.tmp.name) / 'runs.sqlite'); self.addCleanup(runs.close)
        job = self.job()
        self.db.execute("UPDATE personal_jobs SET state='succeeded',payload='{bad'"); self.db.commit()
        self.topic_with_a_turn(runs)()
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM history_turns').fetchone()[0], 0)
        self.assertEqual(self.store.forget_facts({'f'}, {job['run_id']}, runs), [])

    def test_worker_rolls_back_sqlite_error_and_runs_next_job(self):
        job, failed = self.job(), threading.Event()
        self.db.create_function('refuse', 0, failed.set)
        self.db.execute("CREATE TEMP TRIGGER fail_claim BEFORE INSERT ON personal_job_events "
                        "WHEN NEW.state='running' BEGIN SELECT refuse(); SELECT RAISE(ABORT, 'claim failed'); END")
        self.coordinator = JobCoordinator(self.store, lambda *_: {'job_state': 'succeeded'}, lambda _: None, concurrency=1)
        self.coordinator.start()
        self.assertTrue(failed.wait(support.HANG))
        self.db.execute('DROP TRIGGER fail_claim')
        self.wait(lambda: self.store.get(job['job_id'])['state'] == 'succeeded')
        next_job = self.job('下一项')
        self.wait(lambda: self.store.get(next_job['job_id'])['state'] == 'succeeded')

    def test_a_job_whose_end_could_not_be_written_is_interrupted_and_can_go_on(self):
        job, settle, failures = self.job(), self.store.settle, iter(range(2))
        def flaky_settle(*args, **options):
            if next(failures, None) is not None: raise sqlite3.OperationalError('disk I/O error')
            return settle(*args, **options)
        self.store.settle = flaky_settle
        c = self.coordinator = JobCoordinator(self.store, lambda *_: {'job_state': 'succeeded'}, lambda _: None, concurrency=1)
        c.start()
        self.wait(lambda: self.store.get(job['job_id'])['state'] == 'interrupted')
        self.store.resume(job['job_id'])
        self.wait(lambda: self.store.get(job['job_id'])['state'] == 'succeeded')

    def test_a_job_event_the_page_could_not_take_is_sent_again(self):
        sent, refused = [], []
        def emit(event):
            if event['state'] == 'succeeded' and len(refused) < 4:
                refused.append(event)
                raise sqlite3.OperationalError('injected emit failure')
            sent.append(event['state'])
        with mock.patch('character_agent.services.jobs.PUBLISH_RETRY', .01):
            c = self.coordinator = JobCoordinator(self.store, lambda *_: {'job_state': 'succeeded'}, lambda _: None, emit=emit, concurrency=1)
            c.start(); self.job()
            self.wait(lambda: 'succeeded' in sent)

    def test_a_job_event_that_cannot_be_told_holds_up_only_its_own_job(self):
        told, held = [], self.job('整理资料')
        other = self.job('下一项')
        for job in (held, other): self.store.claim(); self.store.settle(job['job_id'], 'succeeded')
        def emit(event):
            told.append((event['job_id'], event['state']))
            if event['job_id'] == held['job_id']: raise ValueError('deletion_pending')
        self.assertFalse(JobCoordinator(self.store, None, None, emit=emit).publish())
        states = [state for job_id, state in told if job_id == other['job_id']]
        self.assertEqual((len(told) - len(states), states[-1:]), (1, ['succeeded']))  # one that waits comes before what its job did next
        self.assertEqual({event['job_id'] for event in self.store.pending_events()}, {held['job_id']})

    def test_a_failed_job_logs_none_of_the_users_words(self):
        job = self.job()
        def execute(*_):
            raise KeyError('synthetic-private-request')
        c = self.coordinator = JobCoordinator(self.store, execute, lambda _: None, concurrency=1)
        with self.assertLogs('character_agent.services.jobs', 'ERROR') as logs:
            c.start()
            self.wait(lambda: self.store.get(job['job_id'])['state'] == 'failed')
        self.assertNotIn('synthetic-private', '\n'.join(logs.output))

    def test_two_background_jobs_run_independently_and_cancel_is_targeted(self):
        started, release = {}, threading.Event()
        def execute(job, cancel):
            started[job['job_id']] = True
            while not release.wait(.01) and not cancel.is_set(): pass
            return {'job_state': 'cancelled' if cancel.is_set() else 'succeeded', 'reply': 'synthetic result'}
        c = self.coordinator = JobCoordinator(self.store, execute, lambda _: None)
        one, two = self.job('一'), self.job('二'); c.start()
        self.wait(lambda: len(started) == 2)
        self.assertTrue(c.cancel(one['job_id']))
        self.assertEqual(self.store.get(one['job_id'])['state'], 'cancelled')
        self.assertEqual(self.store.get(two['job_id'])['state'], 'running')
        release.set()
        self.wait(lambda: self.store.get(two['job_id'])['state'] == 'succeeded')

    def test_cancelled_job_cannot_be_overwritten_by_late_success(self):
        job = self.job(); self.store.claim()
        self.store.settle(job['job_id'], 'cancelled')
        self.assertFalse(self.store.settle(job['job_id'], 'succeeded'))
        self.assertEqual(self.store.get(job['job_id'])['state'], 'cancelled')


    def test_a_job_waiting_for_an_answer_frees_its_worker_and_resumes_after_two_hours(self):
        first, second = self.job('question'), self.job('other')
        c = self.coordinator = JobCoordinator(self.store, lambda job, cancel: {
            'job_state': 'waiting_user' if job['job_id'] == first['job_id'] else 'succeeded'}, lambda _: None, concurrency=1)
        c.start()
        self.wait(lambda: self.store.get(second['job_id'])['state'] == 'succeeded')
        self.assertEqual(self.store.get(first['job_id'])['state'], 'waiting_user')
        self.now += 2 * 3600
        c.close()
        resumed = self.store.resume(first['job_id'])
        self.assertEqual((resumed['state'], resumed['previous_run_id']), ('queued', first['run_id']))
        self.assertEqual(self.store.claim()['job_id'], first['job_id'])
