"""Persistent memory ingestion cursors and reset-aware admission backoff."""
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import json

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from character_agent.services.memory_pipeline import MemoryPipeline
import test_character_agent_semantic as semantic_fixture
from test_character_agent_runtime import FakeSession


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

    def test_cancelled_turn_keeps_user_words_but_never_cancelled_answer(self):
        self.server.history.record(turn_id='cancelled',source='text',character_id='aster',persona_revision='v1',
            user_text='请记住周五需要交付报告',reply='已经替你发送了',state='cancelled',started_at=time.time()-8*3600)
        [row]=self.pipeline.sources();self.assertEqual(row['user'],'请记住周五需要交付报告');self.assertEqual(row['assistant'],'')

    def test_a_turn_still_running_holds_the_cursor_until_it_ends(self):
        at=time.time()-8*3600
        event_id=self.server.history.record(turn_id='live',source='text',character_id='aster',persona_revision='v1',
            user_text='请记住周五需要交付报告',reply='',state='failed',started_at=at,unfinished=True)
        self.assertFalse(self.pipeline.sources())
        self.server.history.finish(event_id,persona_revision='v1',reply='好的',state='completed')
        self.assertEqual([row['source_id'] for row in self.pipeline.sources()],['history:live'])

    def test_a_turn_that_says_not_to_remember_or_to_forget_is_no_source(self):
        now=time.time()
        for i,text in enumerate(('不要记住我对花粉过敏','别记录这件事','忘记我住在哪','请删除关于咖啡的记忆',
                                 "Don't remember my address",'forget my birthday','周五要交报告')):
            self.server.history.record(turn_id='t'+str(i),source='text',character_id='aster',persona_revision='v1',
                user_text=text,reply='好',state='completed',started_at=now-8*3600+i)
        self.assertEqual([row['user'] for row in self.pipeline.sources()],['周五要交报告'])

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

    def test_rejected_batch_is_quarantined_without_creating_a_fact(self):
        self.source();self.reply={'no_new_knowledge':False,'projects':[],'memories':[]}
        for _ in range(3):self.assertEqual(self.pipeline.run_once()['state'],'rejected')
        self.assertFalse(self.pipeline.sources())
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts').fetchone()[0],0)
        self.assertTrue(self.db.execute('SELECT version FROM agent_memory_processed').fetchone()[0].startswith('quarantined:'))

    def test_a_batch_whose_reply_cannot_be_read_is_quarantined_after_three_tries(self):
        self.source();self.reply=['not an object']
        for attempt in range(3):
            self.assertEqual(self.pipeline.run_once()['reason'],'semantic_object_required')
            self.assertEqual(bool(self.pipeline.sources()),attempt<2)
        calls=len(self.sessions)
        self.assertIsNone(self.pipeline.run_once());self.assertEqual(len(self.sessions),calls)
        self.assertTrue(self.db.execute('SELECT version FROM agent_memory_processed').fetchone()[0].startswith('quarantined:'))

    def test_a_source_forgotten_during_the_last_unreadable_reply_stays_forgotten(self):
        self.source(text='我住在杭州',ident='forgotten');self.source(text='周五要交报告',ident='kept');self.reply=['not an object']
        for _ in range(2):self.pipeline.run_once()
        def forget():
            with self.server.memory.lock:
                self.db.execute("INSERT OR REPLACE INTO agent_memory_processed VALUES('history:forgotten','forgotten')");self.db.commit()
        self.during=forget
        self.assertEqual(self.pipeline.run_once()['reason'],'semantic_object_required')
        marks=dict(self.db.execute('SELECT source_id,version FROM agent_memory_processed'))
        self.assertEqual(marks['history:forgotten'],'forgotten')
        self.assertTrue(marks['history:kept'].startswith('quarantined:'))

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

    def test_a_held_owners_line_before_a_running_turn_is_read_once_she_is_repaired(self):
        at=time.time()-8*3600
        self.server.history.record(turn_id='held',source='text',character_id='birch',persona_revision='v1',
            user_text='请记住周五需要交付报告',reply='好的',state='completed',started_at=at)
        event_id=self.server.history.record(turn_id='live',source='text',character_id='aster',persona_revision='v1',
            user_text='我住在杭州',reply='',state='failed',started_at=at+1,unfinished=True)
        with patch.object(self.server.characters,'available',lambda cid:cid!='birch'):
            self.assertFalse(self.pipeline.sources())
        self.server.history.finish(event_id,persona_revision='v1',reply='好的',state='completed')
        self.assertEqual([row['source_id'] for row in self.pipeline.candidates()[0]],['history:held','history:live'])

    def test_hypotheses_are_not_memory_sources_or_readable_extraction_tools(self):
        self.server.share_page_text=True
        self.c.observations=SimpleNamespace(task_understanding_context=lambda *_:{'available':True,'segments':[],
            'hypotheses':[{'id':'hyp-test','task':'EPHEMERAL_HYPOTHESIS_SECRET','created_at':time.time(),
                           'source_refs':['attention:1']}]},events=lambda *a,**k:[],close=lambda:None,allowed=lambda:False)
        self.assertFalse(self.pipeline.sources());self.assertIsNone(self.pipeline.run_once())
        self.source();responses=[]
        def factory(definitions):
            self.assertNotIn('task_context',{d['name'] for d in definitions})
            def script(session,prompt,options):
                self.assertNotIn('EPHEMERAL_HYPOTHESIS_SECRET',prompt)
                for name,args in [('knowledge_search',{'sources':['task_context']}),
                                  ('knowledge_read',{'source':'task_context','id':'current'})]:
                    yield from session.use(options,name,args)
                    responses.append(session.responses[-1][2])
                yield {'type':'result','success':True,'final_text':json.dumps({'no_new_knowledge':True,'projects':[],'memories':[]})}
            return FakeSession(script)
        self.c.session_factory_override=factory
        self.pipeline.run_once()
        self.assertNotIn('EPHEMERAL_HYPOTHESIS_SECRET',json.dumps(responses))
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts').fetchone()[0],0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM episodes').fetchone()[0],0)

    def test_a_wall_clock_set_back_does_not_hold_the_next_extraction(self):
        pipeline=MemoryPipeline(self.c);runs=[];step=[0]
        walls,paces=(time.time(),time.time()-3*3600+200),(1000.0,1200.0)
        pipeline.clock=lambda:walls[step[0]];pipeline.pace=lambda:paces[step[0]]
        pipeline.run_once=lambda:runs.append(1)
        class Turns:
            def __init__(self):self.count=2
            def is_set(self):return self.count<=0
            def set(self):pass
            def wait(self,timeout):
                deadline=time.monotonic()+5
                while pipeline.running and time.monotonic()<deadline:time.sleep(.01)
                self.count-=1;step[0]=min(step[0]+1,1)
        self.server.avatar_reported.set();pipeline.stopped=Turns();pipeline.start();pipeline.worker.join(5)
        self.assertEqual(len(runs),2)

    def work_events(self, count, ago):
        """count observed work events from ago seconds back, as the interpreter leaves them."""
        events=[{'id':'work-'+str(i),'at':time.time()-ago+i,'character_id':'aster','title':'修改导出接口','summary':'分页导出',
                 'dependencies':[]} for i in range(count)]
        self.c.observations=SimpleNamespace(task_understanding_context=lambda *_:{'available':False,'segments':[],'hypotheses':[]},
            events=lambda *a,**k:events,close=lambda:None,allowed=lambda:False)

    def test_a_few_fresh_work_events_wait_for_a_fuller_batch(self):
        self.work_events(2,300)
        self.assertIsNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),0);self.assertEqual(len(self.pipeline.sources()),2)

    def test_six_pending_sources_make_one_call_with_all_of_them(self):
        self.work_events(6,300)
        run=self.pipeline.run_once()
        self.assertEqual(len(self.sessions),1);self.assertFalse(self.pipeline.sources())
        request=self.c.memory_run_details(run['run_id'])['detail']['request']
        for i in range(6):self.assertIn('observation:work-'+str(i),request)

    def test_an_hour_old_work_event_is_extracted_alone(self):
        self.work_events(1,3660)
        self.assertIsNotNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),1);self.assertFalse(self.pipeline.sources())

    def test_a_conversation_line_is_extracted_once_the_conversation_goes_quiet(self):
        self.source(ago=180)
        self.assertIsNone(self.pipeline.run_once());self.assertEqual(len(self.sessions),0)
        with patch.object(self.pipeline,'clock',lambda:time.time()+480):  # eleven minutes after that line
            self.assertIsNotNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),1);self.assertFalse(self.pipeline.sources())


if __name__=='__main__':unittest.main()
