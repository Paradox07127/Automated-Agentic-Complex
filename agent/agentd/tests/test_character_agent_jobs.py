import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.jobs import JobStore, JobCoordinator
from personal.memory import Memory
from infra.store import open_store
import support


class JobTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.memory = Memory(self.db)
        self.now = 1800000000.
        self.store = JobStore(self.memory, clock=lambda: self.now)
        self.coordinator = None

    def tearDown(self):
        if self.coordinator: self.coordinator.close()
        self.db.close(); self.tmp.cleanup()

    def job(self, title='整理资料', goal=None):
        return self.store.submit(title, {'user_request': 'synthetic-private-request'}, goal)

    def wait(self, predicate):
        support.until(self, predicate, timeout=support.HANG)

    def test_goal_revision_and_completion_require_verified_jobs(self):
        goal = self.store.create_goal('目标', '持续整理项目证据')
        with self.assertRaisesRegex(ValueError, 'goal_version_changed'):
            self.store.update_goal(goal['goal_id'], 2, 'paused')
        with self.assertRaisesRegex(ValueError, 'goal_results_not_verified'):
            self.store.update_goal(goal['goal_id'], 1, 'completed')
        job = self.job(goal=goal['goal_id']); self.store.claim()
        self.store.settle(job['job_id'], 'needs_review')
        with self.assertRaisesRegex(ValueError, 'goal_results_not_verified'):
            self.store.update_goal(goal['goal_id'], 1, 'completed')
        self.store.resume(job['job_id']); self.store.claim(); self.store.settle(job['job_id'], 'succeeded')
        self.assertEqual(self.store.update_goal(goal['goal_id'], 1, 'completed')['state'], 'completed')

    def test_an_idle_look_writes_nothing_and_a_queued_job_is_still_claimed(self):
        writes = []
        self.db.set_trace_callback(lambda sql: writes.append(sql) if sql.split()[0] in ('BEGIN', 'UPDATE', 'INSERT') else None)
        for _ in range(10):
            self.assertIsNone(self.store.claim('worker'))
            self.store.heartbeat('worker', [])
        self.db.set_trace_callback(None)
        self.assertEqual(writes, [])
        job = self.job()
        self.assertEqual(self.store.claim('worker')['job_id'], job['job_id'])
        self.assertTrue(self.store.leased(job['job_id']))
        self.now += 25
        self.store.heartbeat('worker', [job['run_id']])
        self.now += 25
        self.assertTrue(self.store.leased(job['job_id']))

    def test_paused_goal_does_not_launch_queued_work(self):
        goal = self.store.create_goal('项目', '资料核查')
        self.job(goal=goal['goal_id'])
        self.store.update_goal(goal['goal_id'], 1, 'paused')
        self.assertIsNone(self.store.claim())
        with self.assertRaisesRegex(ValueError, 'goal_not_active'): self.job(goal=goal['goal_id'])

    def test_job_notice_retries_with_one_identity_and_keeps_the_request_private(self):
        job = self.job()
        self.assertNotIn('payload', self.store.get(job['job_id']))
        self.assertIn('synthetic-private', json.dumps(self.store.get(job['job_id'], private=True)))
        attempts = []

        def emit(event):
            attempts.append(event)
            if len(attempts) == 1:
                raise OSError('lost acknowledgement')

        coordinator = JobCoordinator(self.store, lambda *_: {}, lambda _: None, emit)
        coordinator.publish()
        coordinator.publish()
        coordinator.publish()  # Acknowledged notices must not be delivered again.
        self.assertEqual(len(attempts), 2)
        first, retry = attempts
        self.assertEqual((retry['job_id'], retry['event_id']), (job['job_id'], first['event_id']))
        self.assertEqual(self.store.pending_events(), [])
        self.assertNotIn('synthetic-private', json.dumps(attempts))

    def test_worker_rolls_back_sqlite_error_and_runs_next_job(self):
        job = self.job(); failed = threading.Event(); ran = threading.Event()
        claim = self.store.claim
        def flaky_claim(owner):
            if not failed.is_set():
                with self.store.lock:
                    self.db.execute('BEGIN IMMEDIATE')
                    self.db.execute("UPDATE personal_jobs SET state='running' WHERE job_id=?", (job['job_id'],))
                failed.set()
                raise sqlite3.OperationalError('injected claim failure')
            return claim(owner)
        self.store.claim = flaky_claim
        c = self.coordinator = JobCoordinator(self.store, lambda *_: ran.set() or {'job_state': 'succeeded'}, lambda _: None, concurrency=1)
        with mock.patch('threading.excepthook'):
            c.start()
            self.assertTrue(failed.wait(support.HANG))
            self.assertTrue(ran.wait(support.HANG), 'worker did not recover after sqlite error')
        self.assertTrue(c.workers[0].is_alive())
        self.wait(lambda: self.store.get(job['job_id'])['state'] == 'succeeded')
        next_job = self.job('下一项')
        self.wait(lambda: self.store.get(next_job['job_id'])['state'] == 'succeeded')
        self.assertFalse(self.db.in_transaction)

    def test_failed_job_logs_where_it_failed_without_the_exception_message(self):
        job = self.job()
        def execute(*_):
            raise KeyError('synthetic-private-request')
        c = self.coordinator = JobCoordinator(self.store, execute, lambda _: None, concurrency=1)
        with self.assertLogs('character_agent.services.jobs', 'ERROR') as logs:
            c.start()
            self.wait(lambda: self.store.get(job['job_id'])['state'] == 'failed')
        text = '\n'.join(logs.output)
        self.assertIn(job['job_id'], text)
        self.assertIn('KeyError', text)
        self.assertIn('test_character_agent_jobs.py', text)
        self.assertNotIn('synthetic-private', text)

    def test_worker_survives_publish_error_after_execution(self):
        ran = threading.Event(); injected = threading.Event()
        job = self.job(); pending_events = self.store.pending_events
        def flaky_events():
            if ran.is_set() and not injected.is_set():
                injected.set()
                with self.store.lock:
                    self.db.execute('BEGIN IMMEDIATE')
                raise sqlite3.OperationalError('injected publish failure')
            return pending_events()
        self.store.pending_events = flaky_events
        c = self.coordinator = JobCoordinator(self.store, lambda *_: ran.set() or {'job_state': 'succeeded'}, lambda _: None, concurrency=1)
        with mock.patch('threading.excepthook'):
            c.start()
            self.assertTrue(injected.wait(support.HANG))
            next_job = self.job('下一项')
            self.wait(lambda: self.store.get(next_job['job_id'])['state'] == 'succeeded')
        self.assertEqual(self.store.get(job['job_id'])['state'], 'succeeded')
        self.assertFalse(self.db.in_transaction)

    def test_two_background_jobs_run_independently_and_cancel_is_targeted(self):
        started, release = {}, threading.Event()
        def execute(job, cancel):
            started[job['job_id']] = True
            while not release.wait(.01) and not cancel.is_set(): pass
            return {'job_state': 'cancelled' if cancel.is_set() else 'needs_review', 'reply': 'synthetic result'}
        c = self.coordinator = JobCoordinator(self.store, execute, lambda _: None)
        one, two = self.job('一'), self.job('二'); c.start()
        self.wait(lambda: len(started) == 2)
        self.assertTrue(c.cancel(one['job_id']))
        self.assertEqual(self.store.get(one['job_id'])['state'], 'cancelled')
        self.assertEqual(self.store.get(two['job_id'])['state'], 'running')
        release.set()
        self.wait(lambda: self.store.get(two['job_id'])['state'] == 'needs_review')
        self.assertEqual(self.store.get(one['job_id'])['state'], 'cancelled')

    def test_cancelled_job_cannot_be_overwritten_by_late_success(self):
        job = self.job(); self.store.claim()
        self.store.settle(job['job_id'], 'cancelled')
        self.assertFalse(self.store.settle(job['job_id'], 'succeeded'))
        self.assertEqual(self.store.get(job['job_id'])['state'], 'cancelled')

    def test_late_attempt_cannot_settle_a_resumed_running_job(self):
        first=self.job();self.store.claim()
        self.store.settle(first['job_id'],'interrupted')
        second=self.store.resume(first['job_id']);self.store.claim()
        changed=self.store.settle(first['job_id'],'succeeded',{'reply':'obsolete'},expected_run_id=first['run_id'])
        self.assertFalse(changed)
        current=self.store.get(first['job_id'])
        self.assertEqual(current['run_id'],second['run_id']);self.assertEqual(current['state'],'running')
        self.assertTrue(self.store.leased(first['job_id']))

    def test_a_job_whose_request_was_taken_back_continues_only_with_new_words(self):
        job = self.job(); self.store.claim()
        self.store.settle(job['job_id'], 'interrupted', {'reason': 'memory_changed'})
        # As a correction blanks the instructions of a job its taken-back turn dispatched.
        self.db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.instruction','','$.user_request','') WHERE job_id=?",
                        (job['job_id'],)); self.db.commit()
        for text in ('', '  '):
            with self.assertRaisesRegex(ValueError, 'job_not_resumable'):
                self.store.resume(job['job_id'], text=text)
        self.assertEqual(self.store.get(job['job_id'])['state'], 'interrupted')
        self.assertEqual(self.store.resume(job['job_id'], text='按新的要求整理')['state'], 'queued')
        self.assertIn('按新的要求整理', self.store.get(job['job_id'], private=True)['payload']['user_request'])

    def test_old_worker_completion_does_not_drop_new_attempt_cancel_handle(self):
        first_started,second_started=threading.Event(),threading.Event()
        first_release,second_release=threading.Event(),threading.Event()
        attempts=[]
        def execute(job,cancel):
            attempts.append((job['run_id'],cancel))
            if len(attempts)==1:
                first_started.set();first_release.wait(3)
                return {'job_state':'succeeded','reply':'obsolete'}
            second_started.set();second_release.wait(3)
            return {'job_state':'needs_review','reply':'current'}
        c=self.coordinator=JobCoordinator(self.store,execute,lambda _:None)
        first=self.job();c.start();self.assertTrue(first_started.wait(2))
        c.cancel(first['job_id'],interrupted=True)
        current=self.store.resume(first['job_id']);c.start();self.assertTrue(second_started.wait(2))
        try:
            first_release.set()
            self.wait(lambda:not c.is_active(first['job_id'],first['run_id']))
            self.assertEqual(self.store.get(first['job_id'])['state'],'running')
            self.assertTrue(c.is_active(first['job_id'],current['run_id']))
            c.cancel(first['job_id'])
            self.assertTrue(attempts[1][1].is_set())
        finally:first_release.set();second_release.set()

    def test_parallel_claims_never_claim_same_job(self):
        self.job('一'); self.job('二'); claimed = []
        workers = [threading.Thread(target=lambda: claimed.append(self.store.claim('worker')['job_id'])) for _ in range(2)]
        for worker in workers: worker.start()
        for worker in workers: worker.join()
        self.assertEqual(len(set(claimed)), 2)

    def test_queue_is_bounded_and_clear_removes_all_private_records(self):
        for n in range(20): self.job(str(n))
        with self.assertRaisesRegex(ValueError, 'background_queue_full'): self.job('overflow')
        self.store.clear()
        self.assertEqual(self.store.list(), [])
        self.assertEqual(self.store.pending_events(), [])


class WaitingJobTests(unittest.TestCase):
    """Question waits release workers without consuming the next execution window."""

    def test_waiting_job_releases_slot_and_resumes_after_two_hour_wait(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        db = open_store(Path(directory.name) / 'domain.sqlite')
        self.addCleanup(db.close)
        now = [100.]
        store = JobStore(Memory(db), clock=lambda: now[0])
        first = store.submit('question', {'user_request': 'original', 'config': {'timeout_seconds': 30}})
        second = store.submit('other', {'user_request': 'second'})
        ran = threading.Event()
        def execute(job, cancel):
            if job['job_id'] == first['job_id']: return {'job_state': 'waiting_user'}
            return {'job_state': 'succeeded'}
        coordinator = JobCoordinator(store, execute, lambda ident: None,
            emit=lambda event: ran.set() if event['job_id'] == second['job_id'] and event['state'] == 'succeeded' else None, concurrency=1)
        self.addCleanup(coordinator.close)
        coordinator.start()
        self.assertTrue(ran.wait(support.HANG))
        self.assertEqual(store.get(first['job_id'])['state'], 'waiting_user')
        self.assertFalse(store.leased(first['job_id']))
        now[0] += 2 * 3600
        coordinator.close()
        resumed = store.resume(first['job_id'])
        self.assertEqual(resumed['job_id'], first['job_id'])
        self.assertEqual(resumed['previous_run_id'], first['run_id'])
        self.assertEqual(resumed['state'], 'queued')
        self.assertEqual(store.claim()['job_id'], first['job_id'])
        self.assertEqual(store.get(first['job_id'], private=True)['payload']['config']['timeout_seconds'], 30)
        self.assertEqual(store.get(second['job_id'])['state'], 'succeeded')


if __name__ == '__main__': unittest.main()
