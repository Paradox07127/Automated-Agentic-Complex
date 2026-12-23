"""Offline admission, replay, scheduling and private generation regressions."""
import contextlib
from pathlib import Path
import sys
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as fixtures
from infra.store import open_store
from models.usage import UsageMeter, HOUR_CAP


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
            self.c.semantic.run('review','private-instructions',{'source':'private-evidence'})
        self.assertFalse('private-' in str(stored),'pending request is persisted as plaintext')

    def test_saturated_hour_survives_restart_and_resets_at_boundary(self):
        meter = self.meter()
        for _ in range(HOUR_CAP): meter.record('fixture','review',None)
        self.assertFalse(meter.admit('review'))
        with contextlib.closing(open_store(self.root/'domain.sqlite')) as db:
            restarted = UsageMeter(db,clock=lambda:self.now)
            self.assertFalse(restarted.admit('review'))
            self.now += 3600
            self.assertTrue(restarted.admit('review'))

    def test_only_a_users_look_passes_the_spent_background_caps(self):
        from character_agent.services.semantic import SemanticVision
        meter = self.meter()
        for _ in range(HOUR_CAP): meter.record('fixture','observation_vision',None)
        self.reply = {'description':'一个终端窗口'}
        with self.assertRaisesRegex(ValueError,'usage_cap'):
            SemanticVision(self.c.semantic).describe(b'png')
        self.assertEqual(SemanticVision(self.c.semantic).describe(b'png',user=True),'一个终端窗口')
        self.assertEqual(self.db.execute("SELECT purpose,outcome,counted FROM semantic_attempts"
                                         " WHERE outcome='usage_cap' OR purpose='user_vision'").fetchall(),
                         [('observation_vision','usage_cap',0),('user_vision','succeeded',0)])


if __name__=='__main__': unittest.main()
