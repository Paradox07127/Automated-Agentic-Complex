"""Offline admission, replay, scheduling and private generation regressions."""
import itertools
import json
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import test_character_agent_semantic as fixtures
from character_agent.services.semantic import SemanticScheduler
from models.usage import PURPOSES, UsageMeter
from observation import summary
from observation.blacklist import Blacklist
from observation.timeline import SEGMENT_S
from support import open_timeline, wait_for
from test_character_agent_runtime import FakeSession


class SemanticAdmissionTests(unittest.TestCase):
    setUp = fixtures.SemanticTests.setUp
    tearDown = fixtures.SemanticTests.tearDown
    factory = fixtures.SemanticTests.factory
    source = fixtures.SemanticTests.source

    def meter(self):
        self.now = time.mktime((2026, 10, 28, 9, 0, 0, 0, 0, -1))
        self.server.usage = self.c.semantic.usage = UsageMeter(self.db, clock=lambda:self.now)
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

    def engine(self, code=None, **ready):
        """Every run from now on fails with this code, or answers."""
        def script(session, prompt, options):
            self.asked += 1
            yield {'type':'ready',**ready}
            yield {'type':'result','success':False,'error':'error','failure':{'code':code}} if code else \
                {'type':'result','success':True,'text':json.dumps(self.reply,ensure_ascii=False)}
        self.asked = 0
        self.c.engine.session_factory_override = lambda definitions: FakeSession(script)

    def code(self, purpose='memory_extract', **options):
        try: self.c.semantic.run(purpose,'',{},**options)
        except ValueError as error: return str(error)

    def test_an_engine_that_is_away_is_asked_after_one_minute_then_at_most_every_thirty(self):
        self.engine('quota_exhausted')
        at, asked = 0, []
        self.c.semantic.monotonic = lambda: at
        for at in range(0, 3*3600, 30):
            before = self.asked
            self.assertEqual(self.code(('memory_extract','observation_summary')[at//30 % 2]),'quota_exhausted')
            if self.asked > before: asked.append(at//60)
        self.assertEqual(asked,[0,1,3,7,15,31,61,91,121,151])

    def test_a_call_holds_the_others_the_first_time_it_fails_and_after_that_only_itself(self):
        self.c.semantic.usage = None  # no day's share
        at, asked, failing = 0, [], {'day'}
        self.c.semantic.monotonic = lambda: at
        def script(session, prompt, options):
            item = json.loads(prompt)['evidence']['item']
            asked.append(item)
            yield {'type':'result','success':False,'error':'error','failure':{'code':'timeout'}} if item in failing else \
                {'type':'result','success':True,'text':'{}'}
        self.c.engine.session_factory_override = lambda definitions: FakeSession(script)
        def code(item, purpose='memory_extract'):
            try: self.c.semantic.run(purpose,'',{'item':item},item=item)
            except ValueError as error: return str(error)
        def all_three(): return code('day'), code('batch'), code('segment','observation_summary')
        self.assertEqual((all_three(),asked),(('timeout','timeout','timeout'),['day']))
        for at in range(60, 3*3600, 30):
            self.assertEqual(all_three(),('timeout',None,None))
        self.assertEqual(asked.count('day'),10)
        at, failing = 86400, {'batch','day','segment'}
        asked.clear()
        self.assertEqual((all_three(),asked),(('timeout','timeout','timeout'),['day','batch']))

    def test_segments_that_always_fail_hold_no_other_and_an_outage_costs_few_calls_and_no_segment(self):
        self.enterContext(patch.object(summary,'CHECK_EVERY',0))
        self.server.share_screen_text = True
        self.meter()
        begin = self.now
        self.server.clock = lambda: self.now
        self.c.semantic.monotonic = lambda: at
        timeline = open_timeline(self,self.root/'timeline.sqlite',Blacklist(self.root/'blacklist.json'),self.server,clock=lambda: self.now)
        record = dict.fromkeys(('bundle_id','pid','window_id','window_title','url_host','target','keys','text'))
        def script(session, prompt, options):
            read = json.loads(prompt)['evidence']['record']
            fails = at < outage or any(f'part {i}.' in read for i in failing)
            asked.append(at)
            yield {'type':'result','success':False,'error':'error','failure':{'code':'timeout'}} if fails else \
                {'type':'result','success':True,'text':json.dumps({'title':'t','summary':'s','threads':[],'tasks':[]})}
        self.c.engine.session_factory_override = lambda definitions: FakeSession(script)
        for case, (failing, outage) in enumerate((({5,6,7},0),({5,6,7,8},0),(set(),6*3600))):
            with self.subTest(failing=failing,outage=outage):
                start, asked = begin+case*2*86400, []
                self.now = start+101*SEGMENT_S
                self.c.engine.mended()
                timeline.ingest([{**record,'app':'Code','kind':'click','ts':start+i*SEGMENT_S+n,'tree':{'mode':'full','text':f'0 part {i}.'}}
                                 for i in range(100) for n in range(summary.MIN_RECORDS)])
                summarizer = summary.Summarizer(self.server)
                for at in range(0, outage+2*3600, 30):
                    summarizer.tick()
                    if summarizer.thread is not None: summarizer.thread.join()
                written = {(segment-start)//SEGMENT_S for segment in timeline.summaries.summarized()}
                self.assertEqual({i for i in range(100) if i not in written},failing)
                self.assertLess(sum(at < outage for at in asked),20)

    def test_the_wait_ends_with_an_answer_a_mended_engine_or_another_one_and_never_holds_what_the_user_asks_for(self):
        at = 0
        self.c.semantic.monotonic = lambda: at
        def away():
            self.engine('network')
            self.code(); self.code()
            self.assertEqual(self.asked,1)
            self.engine()
        away(); self.assertIsNone(self.code('user_vision'))
        self.assertIsNone(self.code())
        away(); self.c.engine.mended(); self.assertIsNone(self.code())
        away(); self.c.configure({'model':'another-model'}); self.assertIsNone(self.code())
        away(); self.assertIsNone(self.code('worklog_deep',asked=True))
        self.assertIsNone(self.code())
        away(); self.assertEqual(self.code(),'network')

    def test_a_call_an_engine_that_is_away_failed_leaves_the_days_share_as_it_was(self):
        meter = self.meter()
        self.c.semantic.monotonic = itertools.count(0,3600).__next__  # no call waits for the one before
        for code, held in (('rate_limited',None),('context_too_long','day_cap')):
            self.engine(code)
            for _ in range(PURPOSES['worklog_deep'].day):
                self.code('worklog_deep')
            self.assertEqual((self.asked,meter.refusal('worklog_deep')),(PURPOSES['worklog_deep'].day,held),code)
        self.assertEqual(meter.today()['by_call']['worklog_deep']['calls'],2*PURPOSES['worklog_deep'].day)

    def test_a_prompt_takes_half_the_window_the_background_model_was_seen_to_have(self):
        chars = self.c.semantic.chars
        self.assertEqual(chars(60000),60000)
        self.engine(context_window=8192); self.code()
        self.assertEqual((chars(60000),chars(3000)),(4096,3000))
        self.c.configure({'model':'another-model'})
        self.assertEqual(chars(60000),60000)

    def test_all_of_a_long_list_reaches_the_model(self):
        sessions = []
        def script(session, prompt, options):
            sessions.append(json.loads(prompt)['evidence']['rows'])
            yield {'type':'result','success':True,'text':'{}'}
        self.c.engine.session_factory_override = lambda definitions: FakeSession(script)
        self.c.semantic.run('worklog_deep','',{'rows':list(range(144))})
        self.assertEqual(sessions,[list(range(144))])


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
