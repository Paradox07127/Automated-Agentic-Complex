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

    def test_paused_goal_does_not_launch_queued_work(self):
        goal = self.store.create_goal('项目', '资料核查')
        self.job(goal=goal['goal_id'])
        self.store.update_goal(goal['goal_id'], 1, 'paused')
        self.assertIsNone(self.store.claim())
        with self.assertRaisesRegex(ValueError, 'goal_not_active'): self.job(goal=goal['goal_id'])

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
