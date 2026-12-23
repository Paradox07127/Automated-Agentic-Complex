"""Persistent memory ingestion cursors and reset-aware admission backoff."""
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from character_agent.services.memory_pipeline import MemoryPipeline
import test_character_agent_semantic as semantic_fixture


class MemoryCursorTests(unittest.TestCase):
    setUp=semantic_fixture.SemanticTests.setUp
    tearDown=semantic_fixture.SemanticTests.tearDown
    factory=semantic_fixture.SemanticTests.factory
    source=semantic_fixture.SemanticTests.source

    def test_old_history_is_paged_oldest_first_and_cursor_survives_restart(self):
        now=time.time()
        for i in range(230):
            self.server.history.record(turn_id='t'+str(i),source='text' if i<20 else 'proactive',
                character_id='aster',persona_revision='v1',user_text='记录具体安排'+str(i),reply='收到',
                state='completed',started_at=now-10*3600+i)
        self.assertEqual(self.pipeline.sources()[0]['source_id'],'history:t0')
        self.pipeline.run_once()
        restarted=MemoryPipeline(self.c)
        self.assertEqual(restarted.sources()[0]['source_id'],'history:t12')
        restarted.run_once();self.assertFalse(restarted.sources())
        self.assertEqual(int(self.server.memory.setting('agent_memory_history_cursor')),230)

    def test_usage_cap_holds_the_batch_until_the_current_caps_admit_it(self):
        self.source()
        meter=self.c.semantic.usage
        meter.record('custom-model','judge',SimpleNamespace(input_tokens=1000,output_tokens=0,cache_creation_input_tokens=0,cache_read_input_tokens=0))
        limits={'daily_budget_usd':None,'daily_token_cap':500,'unpriced_usd_per_mtok':{'input':3.0,'output':15.0}}
        with patch.object(meter,'limits',lambda:limits):
            with self.assertRaisesRegex(ValueError,'usage_cap'):self.pipeline.run_once()
            self.assertIsNone(self.server.memory.setting('agent_memory_history_cursor'))
            limits={**limits,'daily_token_cap':10_000,'daily_budget_usd':0.001}
            with self.assertRaisesRegex(ValueError,'usage_cap'):self.pipeline.run_once()
            limits={**limits,'daily_budget_usd':None}
            self.assertIsNotNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),1)
        self.assertFalse(self.pipeline.sources())

    def test_a_batch_whose_reply_cannot_be_read_is_quarantined_after_three_tries(self):
        self.source();self.reply=['not an object']
        for attempt in range(3):
            self.assertEqual(self.pipeline.run_once()['reason'],'semantic_object_required')
            self.assertEqual(bool(self.pipeline.sources()),attempt<2)
        calls=len(self.sessions)
        self.assertIsNone(self.pipeline.run_once());self.assertEqual(len(self.sessions),calls)
        self.assertTrue(self.db.execute('SELECT version FROM agent_memory_processed').fetchone()[0].startswith('quarantined:'))

    def test_history_cleared_while_sources_are_read_sends_nothing(self):
        self.source()
        read=self.pipeline.sources
        def cleared():
            selected=read();self.server.history_generation+=1;return selected
        with patch.object(self.pipeline,'sources',cleared):
            with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_once()
        read_day=self.pipeline.day_sources
        def cleared_day(day):
            selected=read_day(day);self.server.history_generation+=1;return selected
        # The source is 660 s old and a day is due 4 h into the next: this clock makes the source's own day the one read.
        self.pipeline.clock=lambda:time.time()-660+28*3600
        with patch.object(self.pipeline,'sources',lambda:[]),patch.object(self.pipeline,'day_sources',cleared_day):
            with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_day()
        self.assertEqual(len(self.sessions),0)

    def test_a_few_fresh_work_events_wait_for_a_fuller_batch(self):
        events=[{'id':'work-'+str(i),'at':time.time()-300+i,'character_id':'aster','title':'修改导出接口','summary':'分页导出',
                 'dependencies':[]} for i in range(2)]
        self.c.observations=SimpleNamespace(task_understanding_context=lambda *_:{'available':False,'segments':[],'hypotheses':[]},
            events=lambda *a,**k:events,close=lambda:None,allowed=lambda:False)
        self.assertIsNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),0);self.assertEqual(len(self.pipeline.sources()),2)

    def test_a_conversation_line_is_extracted_once_the_conversation_goes_quiet(self):
        self.source(ago=180)
        self.assertIsNone(self.pipeline.run_once());self.assertEqual(len(self.sessions),0)
        with patch.object(self.pipeline,'clock',lambda:time.time()+480):  # eleven minutes after that line
            self.assertIsNotNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),1);self.assertFalse(self.pipeline.sources())


if __name__=='__main__':unittest.main()
