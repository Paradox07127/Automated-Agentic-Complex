"""Offline admission, replay, scheduling and private generation regressions."""
import time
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

    def test_failed_request_never_reaches_journal_as_plaintext(self):
        self.meter()
        stored = []
        def fail():
            stored.extend(self.db.execute('SELECT detail FROM memory_agent_runs').fetchall())
            raise ValueError('fixture_failed')
        self.during = fail
        with self.assertRaisesRegex(ValueError,'fixture_failed'):
            self.c.semantic.run('worklog_deep','private-instructions',{'source':'private-evidence'})
        self.assertFalse('private-' in str(stored),'pending request is persisted as plaintext')

    def test_only_a_users_look_passes_the_spent_background_caps(self):
        from character_agent.services.semantic import SemanticVision
        meter = self.meter()
        for _ in range(PURPOSES['observation_vision'].day): meter.attempt('observation_vision','admitted')
        self.reply = {'description':'一个终端窗口'}
        with self.assertRaisesRegex(ValueError,'day_cap'):
            SemanticVision(self.c.semantic).describe(b'png')
        self.assertFalse(self.sessions)
        self.assertEqual(SemanticVision(self.c.semantic).describe(b'png',user=True),'一个终端窗口')
        self.assertEqual(self.db.execute("SELECT purpose,outcome,counted FROM semantic_attempts"
                                         " WHERE outcome='day_cap' OR purpose='user_vision'").fetchall(),
                         [('observation_vision','day_cap',0),('user_vision','succeeded',0)])
