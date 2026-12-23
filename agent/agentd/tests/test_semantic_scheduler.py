"""Offline admission, replay, scheduling and private generation regressions."""
import time
from types import SimpleNamespace
import unittest

import test_character_agent_semantic as fixtures
from models.usage import PURPOSES, UsageMeter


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

    def test_only_a_users_look_passes_the_spent_background_caps(self):
        from character_agent.services.semantic import SemanticVision
        meter = self.meter()
        for _ in range(PURPOSES['observation_vision'].day): meter.record('m','observation_vision',SimpleNamespace())
        self.reply = {'description':'一个终端窗口'}
        with self.assertRaisesRegex(ValueError,'usage_cap'):
            SemanticVision(self.c.semantic).describe(b'png')
        self.assertFalse(self.sessions)
        self.assertEqual(SemanticVision(self.c.semantic).describe(b'png',user=True),'一个终端窗口')
        self.assertEqual([run['purpose'] for run in self.c.store.list()],['user_vision'])
