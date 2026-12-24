"""Offline admission, replay, scheduling and private generation regressions."""
import threading
import time
from types import SimpleNamespace
import unittest

import test_character_agent_semantic as fixtures
from character_agent.services.semantic import SemanticScheduler
from models.usage import UsageMeter
from support import wait_for


class SemanticAdmissionTests(unittest.TestCase):
    setUp = fixtures.SemanticTests.setUp
    tearDown = fixtures.SemanticTests.tearDown
    factory = fixtures.SemanticTests.factory
    source = fixtures.SemanticTests.source

    def meter(self):
        self.now = time.mktime((2026, 10, 28, 9, 0, 0, 0, 0, -1))
        self.server.usage = self.c.semantic.usage = UsageMeter(self.db, lock=self.server.memory.lock, clock=lambda:self.now)
        return self.server.usage

    def test_a_failed_run_keeps_no_word_of_its_request(self):
        self.meter()
        def fail(): raise ValueError('fixture_failed')
        self.during = fail
        with self.assertRaisesRegex(ValueError,'fixture_failed'):
            self.c.semantic.run('worklog_deep','private-instructions',{'source':'private-evidence'})
        [run] = self.c.store.list()
        self.assertEqual((run['purpose'],run['state']),('worklog_deep','failed'))
        self.assertNotIn('private-',str(self.c.store.detail(run['run_id'])))


class SchedulerTests(unittest.TestCase):
    def test_what_the_user_waits_for_runs_at_once_and_the_rest_in_order_the_urgent_purpose_first(self):
        scheduler, ran = SemanticScheduler(), []

        def run(purpose, name):
            scheduler.acquire(purpose, lambda: True)
            ran.append(name)
            scheduler.release(purpose)
        scheduler.acquire('repeat', lambda: True)
        threads = []
        for count, (purpose, name) in enumerate((('repeat', 1), ('repeat', 2), ('thought', 3)), 1):
            threads.append(threading.Thread(target=run, args=(purpose, name), daemon=True))
            threads[-1].start()
            self.assertTrue(wait_for(lambda: len(scheduler.waiting) == count))
        run('approval_check', 0)
        self.assertEqual(ran, [0])
        scheduler.release('repeat')
        for thread in threads:
            thread.join(5)
        self.assertEqual(ran, [0, 3, 1, 2])
