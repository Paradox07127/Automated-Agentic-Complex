"""Offline admission, replay, scheduling and private generation regressions."""
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as fixtures
from character_agent.services.memory_service import MemoryJournal, DETAIL_KEEP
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

    def counts(self):
        return (self.db.execute('SELECT COUNT(*) FROM memory_agent_runs').fetchone()[0],
                self.db.execute('SELECT COUNT(*) FROM memory_agent_events').fetchone()[0],
                self.c.store.db.execute('SELECT COUNT(*) FROM character_runs').fetchone()[0],
                self.db.execute('SELECT COALESCE(SUM(calls),0) FROM model_usage').fetchone()[0])

    def test_cancel_before_first_token_refunds_every_quota(self):
        meter = self.meter()
        def factory(definitions):
            def script(session,prompt,options):
                self.c.semantic.cancel()
                yield {'type':'error','code':'semantic_cancelled'}
            session = fixtures.FakeSession(script); self.sessions.append(session); return session
        self.c.session_factory_override = factory
        usage = []
        self.c.semantic.on_usage = lambda kind, attrs, key: usage.append((kind, attrs))
        before = self.counts()[-1]
        with self.assertRaisesRegex(ValueError,'semantic_cancelled'):
            self.c.semantic.run('memory_extract','private',{'sources':[{'kind':'conversation'}]})
        # The CLI may have read the whole prompt: the call is recorded with no tokens, its quota refunded.
        self.assertEqual(self.counts()[-1],before+1)
        day = meter.today()['by_call']['memory_extract']
        self.assertEqual((day['cancelled'],day['usage_missing'],day['input_tokens']),(1,1,0))
        self.assertEqual([(kind,attrs['purpose'],attrs['status'],attrs['usage_missing'],attrs['input_tokens'])
                          for kind,attrs in usage],[('model.usage','memory_extract','cancelled',True,0)])
        self.assertTrue(meter.admit('memory_extract'))
        self.assertEqual(self.db.execute('SELECT outcome,counted FROM semantic_attempts').fetchall(),[('cancelled',0)])
        self.assertIsNone(self.c.memory_journal.get(self.c.memory_journal.list()[0]['run_id'])['detail'])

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

    def test_startup_scrubs_existing_failed_generation_text(self):
        turn = self.c.memory_journal.turn('failed-old','','codex','fixture','aster',{'prompt':'private-old','evidence':{'source':'private-evidence'}},purpose='review')
        turn.open(lambda:True)
        detail = {'request':json.dumps(turn.request),'output':'private-output','trace':['private-tool']}
        self.db.execute("UPDATE memory_agent_runs SET state='failed',detail=? WHERE run_id='failed-old'",(json.dumps(detail),))
        self.db.commit()
        journal = MemoryJournal(self.server.memory, interactions=None)
        rows = self.db.execute("SELECT detail FROM memory_agent_runs WHERE run_id='failed-old'").fetchall()
        self.assertFalse('private-' in str(rows),'startup retains old failure text')
        self.assertEqual(json.loads(rows[0][0])['prompt']['length'],len('private-old'))
        self.assertIsNotNone(journal)

    def test_retention_timer_purges_details_without_reads(self):
        turn = self.c.memory_journal.turn('old','','codex','fixture','aster',{'prompt':'private-old'})
        turn.open(lambda:True); turn.finish('completed')
        now = [time.time()]
        with patch('threading.Timer') as timer:
            journal = MemoryJournal(self.server.memory,clock=lambda:now[0], interactions=None)
            now[0] += DETAIL_KEEP+1
            timer.call_args.args[1]()
            self.assertIsNone(self.db.execute("SELECT detail FROM memory_agent_runs WHERE run_id='old'").fetchone()[0])
            self.assertIsNotNone(journal)

    @unittest.skipIf(sys.platform == "win32", "the test keeps an SQLite file open while deleting or replacing it, which Windows refuses (WinError 32)")
    def test_saturated_hour_survives_restart_and_resets_at_boundary(self):
        meter = self.meter()
        for _ in range(HOUR_CAP): meter.record('fixture','review',None)
        self.assertFalse(meter.admit('review'))
        db = open_store(self.root/'domain.sqlite'); self.addCleanup(db.close)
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
