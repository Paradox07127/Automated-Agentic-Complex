"""Persistent memory ingestion cursors and reset-aware admission backoff."""
from contextlib import suppress
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import control_panel
from character_agent.services.jobs import JobStore
from character_agent.services.memory_pipeline import MemoryPipeline, source_version
from support import clock_tick
import test_character_agent_semantic as semantic_fixture


class MemoryCursorTests(unittest.TestCase):
    setUp=semantic_fixture.SemanticTests.setUp
    tearDown=semantic_fixture.SemanticTests.tearDown
    factory=semantic_fixture.SemanticTests.factory
    source=semantic_fixture.SemanticTests.source

    def test_new_turn_after_deleting_the_newest_topic(self):
        history = self.server.history
        self.source(ident='kept')
        topic = history.conversations.create(character_id='aster')['id']
        self.source(ident='last')
        self.pipeline.run_once()
        history.conversations.delete(topic, {'expected_version': history.conversations.get(topic)['revision']})
        self.source(ident='after-delete')
        self.assertEqual([s['source_id'] for s in self.pipeline.sources()], ['history:after-delete'])

    def test_deleting_the_open_conversation_erases_its_finished_and_pending_extraction_details(self):
        topics, runs = self.server.history.conversations, self.c.store
        self.source('keep this', ident='kept')
        kept = self.pipeline.run_once()['run_id']
        runs.begin('other', runs.conversation_id, 'aster', 0, purpose='memory_extract')
        current = self.pipeline._fence()
        topics.create()
        self.source('first words', ident='first')
        finished = self.pipeline.run_once()['run_id']
        self.source('last words', ident='last')
        topic = topics.get(topics.active)
        request = SimpleNamespace(server=self.server, body=lambda: {'expected_version': topic['revision']}, json=lambda *reply: reply)
        save = runs.keep_detail

        def delete_before_save(*args, **kwargs):
            self.assertEqual(control_panel.delete(request, topic['id']), (200, {'deleted': True}))
            with self.subTest('already saved'):
                self.assertIsNone(runs.detail(finished)['detail'])
            save(*args, **kwargs)

        with patch.object(runs, 'keep_detail', delete_before_save):
            pending = self.pipeline.run_once()['run_id']
        self.assertIsNone(runs.detail(pending)['detail'])
        self.assertEqual(runs.detail(kept)['detail']['sources'][0]['user'], 'keep this')
        runs.finish('other', 'completed')
        runs.keep_detail('other', runs.detail(kept)['detail'], current)
        self.assertEqual(runs.detail('other')['detail'], runs.detail(kept)['detail'])

    def test_the_words_a_deleted_conversation_added_to_another_ones_task_leave_the_extractions(self):
        topics, runs, jobs = self.server.history.conversations, self.c.store, self.c.jobs.store
        def added(turn, words):
            """A finished task of the open conversation, to which a later one, already read, added words. Deletes that one."""
            ident = jobs.submit('周报', {'character_id': 'aster', 'user_request': '写周报', 'instruction': '写周报'},
                                conversation_id=topics.active)['job_id']
            topics.create()
            self.source(ident=turn)
            self.pipeline.run_once()
            jobs.add(ident, jobs.get(ident)['run_id'], words, '', turn)
            with jobs.lock, jobs.db:
                jobs.db.execute("UPDATE personal_jobs SET state='succeeded',result='{}',updated_at=? WHERE job_id=?", (time.time()-7200, ident))
            topic = topics.get(topics.active)
            request = SimpleNamespace(server=self.server, body=lambda: {'expected_version': topic['revision']}, json=lambda *reply: reply)
            return lambda: self.assertEqual(control_panel.delete(request, topic['id']), (200, {'deleted': True}))
        delete = added('first', '再加上张三的工资')
        kept = self.pipeline.run_once()['run_id']
        self.assertIn('张三', str(runs.detail(kept)['detail']))
        delete()
        self.assertNotIn('张三', str(runs.detail(kept)['detail']))
        # The next batch waits for its turn at the model while its source goes.
        delete, acquire = added('second', '再加上李四的工资'), self.c.semantic.scheduler.acquire
        calls = len(self.sessions)
        def deleted_first(purpose, valid):
            delete()
            acquire(purpose, valid)
        with patch.object(self.c.semantic.scheduler, 'acquire', deleted_first), self.assertRaisesRegex(ValueError, 'semantic_cancelled'):
            self.pipeline.run_once()
        self.assertEqual(len(self.sessions), calls)
        # Nor does what was read keep words that go just before it is written down.
        delete, commit = added('third', '再加上王五的工资'), self.pipeline.commit
        def deleted_before(*args, **options):
            delete()
            return commit(*args, **options)
        with patch.object(self.pipeline, 'commit', deleted_before):
            self.assertEqual(self.pipeline.run_once()['reason'], 'memory_sources_changed')

    def test_every_finished_task_is_read_however_many_ended_since(self):
        jobs = self.c.jobs.store
        idents = [jobs.submit('周报', {'character_id': 'aster', 'user_request': '写周报', 'instruction': '写周报'})['job_id'] for _ in range(101)]
        with jobs.lock, jobs.db:
            jobs.db.execute("UPDATE personal_jobs SET state='succeeded',result='{}'")
        self.assertEqual(self.pipeline.sources()[0]['source_id'], 'job:' + idents[0])
        # Those read are not looked through again, and one left out for now is read once it can be.
        def read():
            with self.server.memory.lock, self.db:
                self.db.executemany('INSERT INTO agent_memory_processed VALUES(?,?)',
                                    [(item['source_id'], source_version(item)) for item in self.pipeline.candidates()])
            self.assertEqual(self.pipeline.candidates(), [])
        read()
        for character in ('birch', 'aster'):
            clock_tick()
            idents.append(jobs.submit('周报', {'character_id': character, 'user_request': '写周报', 'instruction': '写周报'})['job_id'])
            jobs.claim(); jobs.settle(idents[-1], 'succeeded', {})
        with patch.object(self.server.characters, 'entries', return_value=[({'id': 'birch'}, None, None)]):
            read()
        with patch.object(jobs, 'results_since', wraps=jobs.results_since) as asked:
            self.assertEqual([item['source_id'] for item in self.pipeline.candidates()], ['job:' + idents[-2]])
        self.assertEqual(len(jobs.results_since(*asked.call_args.args)), 2)
        # So is one that was to go on with words now taken back: it has its earlier end again.
        jobs.resume(idents[-2], text='再加一段', said_in='taken-back')
        read()
        # The conversation with them is deleted through a store of its own, before a scan and during one.
        taken_back = JobStore(self.server.history.conversations)
        with jobs.lock, jobs.db: taken_back.take_back({'taken-back'})
        self.assertEqual([item['source_id'] for item in self.pipeline.candidates()], ['job:' + idents[-2]])
        clock_tick()
        idents.append(jobs.submit('周报', {'character_id': 'aster', 'user_request': '写周报', 'instruction': '写周报'})['job_id'])
        jobs.claim(); jobs.settle(idents[-1], 'succeeded', {})
        jobs.resume(idents[-3], text='再加一段', said_in='taken-back-later')
        results = jobs.results_since

        def deleted_meanwhile(since):
            found = results(since)
            with jobs.lock, jobs.db: taken_back.take_back({'taken-back-later'})
            return found
        with patch.object(jobs, 'results_since', deleted_meanwhile):
            self.assertNotIn('job:' + idents[-3], [item['source_id'] for item in self.pipeline.candidates()])
        self.assertIn('job:' + idents[-3], [item['source_id'] for item in self.pipeline.candidates()])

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
        meter.record('custom-model','thought',SimpleNamespace(input_tokens=1000,output_tokens=0,cache_creation_input_tokens=0,cache_read_input_tokens=0))
        limits={'daily_budget_usd':None,'daily_token_cap':500}
        with patch.object(meter,'limits',lambda:limits):
            with self.assertRaisesRegex(ValueError,'usage_cap'):self.pipeline.run_once()
            self.assertIsNone(self.server.memory.setting('agent_memory_history_cursor'))
            limits={**limits,'daily_token_cap':10_000}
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

    def failing(self, code):
        def script(session, prompt, options):
            self.asked+=1
            yield {'type':'result','success':False,'error':code,'failure':{'code':code}}
        self.asked=0
        self.c.engine.session_factory_override=lambda definitions:semantic_fixture.FakeSession(script)

    def beats(self, step, count):
        for _ in range(count):
            clock_tick()
            self.c.engine.mended()  # the wait for the engine is over
            with suppress(ValueError): step()

    def test_what_the_model_cannot_take_ends_after_its_tries_and_an_engine_that_is_away_costs_no_message(self):
        self.source()
        self.pipeline.clock=lambda:time.time()-660+28*3600
        for step in (self.pipeline.run_once,self.pipeline.run_day):
            self.failing('quota_exhausted');self.beats(step,50)
            self.assertEqual((self.asked,self.db.execute('SELECT * FROM agent_memory_processed').fetchall()),(50,[]))
        for step,code,tries in ((self.pipeline.run_day,'context_too_long',1),(self.pipeline.run_once,'output_truncated',3)):
            self.failing(code);self.beats(step,6)
            self.assertEqual(self.asked,tries)

    def test_a_batch_that_always_times_out_does_not_hold_the_day_pass(self):
        self.source()
        self.pipeline.clock=lambda:time.time()-660+28*3600
        self.failing('timeout')
        now=0
        self.c.semantic.monotonic=lambda:now
        for now in (0,60):
            with self.assertRaisesRegex(ValueError,'timeout'):self.pipeline.run_once()
        self.assertEqual(self.asked,2)
        self.c.engine.session_factory_override=lambda definitions:semantic_fixture.FakeSession(lambda *_:iter([
            {'type':'result','success':True,'text':json.dumps({'memories':[],'episodes':[],'no_new_knowledge':True})}]))
        self.assertIsNotNone(self.pipeline.run_day())

    def test_a_day_too_long_for_a_window_seen_only_now_is_read_again_with_less(self):
        for n in range(8): self.source('这一天说的话'*150,ident=f'turn-{n}')
        self.pipeline.clock=lambda:time.time()-660+28*3600
        read=[]
        def script(session, prompt, options):
            read.append(len(prompt))
            yield {'type':'ready','context_window':8192}
            if len(prompt)>6000: yield {'type':'result','success':False,'error':'error','failure':{'code':'context_too_long'}}
            else: yield {'type':'result','success':True,'text':json.dumps({'memories':[],'episodes':[],'no_new_knowledge':True})}
        self.c.engine.session_factory_override=lambda definitions:semantic_fixture.FakeSession(script)
        with self.assertRaisesRegex(ValueError,'context_too_long'):self.pipeline.run_day()
        self.assertIsNotNone(self.pipeline.run_day());self.assertEqual(len(read),2)

    def test_one_bad_project_goes_alone(self):
        self.source()
        good={'subject':'报告','goal':'先给证据','evidence':['history:turn-one','history:invented']}
        self.reply={'title':'报告','summary':'先给证据','no_new_knowledge':False,'projects':[good,
            {'subject':'编的','goal':'编的','evidence':['history:invented']},{'subject':'空的','evidence':['history:turn-one']},'no project']}
        episode=self.server.episodes.get(self.pipeline.run_once()['episode_id'])
        self.assertEqual([thread['subject'] for thread in episode['threads']],['报告'])

    def test_with_no_character_the_day_pass_reads_and_writes_nothing(self):
        self.source();self.server.character=None
        self.assertIsNone(self.pipeline.run_day())
        self.assertIsNone(self.server.memory.setting('agent_memory_day_cursor'))

    def test_a_memory_deleted_while_sources_are_read_sends_nothing(self):
        self.source();memory=self.server.memory
        read=self.pipeline.sources
        def cleared():
            selected=read();memory.delete(memory.add('喜欢茶','asserted_by_user'));return selected
        with patch.object(self.pipeline,'sources',cleared):
            with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_once()
        read_day=self.pipeline.day_sources
        def cleared_day(*args):
            selected=read_day(*args);memory.delete(memory.add('喜欢茶','asserted_by_user'));return selected
        # The source is 660 s old and a day is due 4 h into the next: this clock makes the source's own day the one read.
        self.pipeline.clock=lambda:time.time()-660+28*3600
        with patch.object(self.pipeline,'sources',lambda:[]),patch.object(self.pipeline,'day_sources',cleared_day):
            with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_day()
        self.assertEqual(len(self.sessions),0)

    def test_a_conversation_line_is_extracted_once_the_conversation_goes_quiet(self):
        self.source(ago=180)
        self.assertIsNone(self.pipeline.run_once());self.assertEqual(len(self.sessions),0)
        with patch.object(self.pipeline,'clock',lambda:time.time()+480):  # eleven minutes after that line
            self.assertIsNotNone(self.pipeline.run_once())
        self.assertEqual(len(self.sessions),1);self.assertFalse(self.pipeline.sources())
