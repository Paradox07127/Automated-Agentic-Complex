"""Domain integration: selected harness, full receipts, rich memories and revocation."""
from contextlib import suppress
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from support import HANG, clock_tick, open_timeline, give_stores, enable_plugins, dev_character, model_services, wait_for
from api.play import _hold
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.harness.codex_prefix import SHORTEST
from character_agent.integration import CharacterAgentController
from character_agent.services import worklog
from character_agent.services.memory_service import MemoryTurn
from character_agent.services.semantic import SemanticVision
from observation import summary
from observation.blacklist import Blacklist
from personal.history import PAGE_MAX
from daemon.agentd_server import AgentdServer
from daemon.start_observation import startup_privacy
from test_character_agent_runtime import FakeSession


def quiet():
    """Seconds back to a conversation gone quiet whose ten-minute segment and the one before are on one day."""
    now = time.localtime()
    return 3600 if now.tm_hour == 0 and now.tm_min < 35 else 660


class SemanticTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'agentd'; self.root.mkdir()
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), patch.object(AgentdServer,'_tick_loop'):
            s = self.server = AgentdServer(('127.0.0.1',48810),'hook','ui')
        s.character = 'aster'  # these fixtures start as aster and switch to birch
        self.db = give_stores(self,s,self.root)
        s.egress = EgressPolicy(); s.mouth = Mouth(**dev_character()); model_services(s,self.root,self.db)
        self.sessions=[]; self.definitions=[]; self.reply={'no_new_knowledge':True,'projects':[]}
        self.during = lambda:None
        self.c = s.character_agent = CharacterAgentController(s,self.root,session_factory=self.factory)
        self.c.settings.save({'backend':'codex','runtime_source':'local'})
        self.pipeline = self.c.memory_pipeline

    def factory(self, definitions):
        self.definitions.append(definitions)
        def script(session, prompt, options):
            self.during()
            yield {'type':'result','success':True,'text':json.dumps(self.reply,ensure_ascii=False),'model':'fixture-model'}
        session=FakeSession(script); self.sessions.append(session); return session

    def tearDown(self):
        # server_close cancels the closing turns, which still write to the run store and the workspace.
        self.server.server_close(); self.c.close(); self.c.store.close(); self.c.workspace.close(); self.db.close()

    def source(self, text='报告偏好：先给证据，再给结论。', reply='建议改用更短的报告。', ident='turn-one', ago=None):
        """A conversation line said ago seconds back; by default the conversation has gone quiet and the next extraction reads it."""
        return self.server.history.record(turn_id=ident,source='text',character_id='aster',persona_revision='v1',
            user_text=text,reply=reply,state='completed',started_at=time.time()-(quiet() if ago is None else ago))

    def findings(self, summary='先核验实际证据再交付，安装验收尚未完成。'):
        source=self.pipeline.sources()[0]['source_id']
        return {'title':'报告验收流程','summary':summary,
            'projects':[{'subject':'报告交付','goal':'建立证据先行的验收流程','constraints':['保留其他会话改动'],
              'decisions':[{'decision':'先核验再交付','reason':'保证可追溯'}],'outcome':'尚未完成安装验收',
              'unresolved':['安装验收待做'],'next_steps':['核对产物'],'evidence':[source]}],
            'no_new_knowledge':False}

    def seen(self, text, back=0):
        """The id of a ten-minute summary of the day of the lines source() writes, back segments before them."""
        s=self.server
        if s.timeline is None:
            open_timeline(self,self.root/'timeline.sqlite',Blacklist(self.root/'blacklist.json'),s)
        segment=int((time.time()-quiet())//600-back)*600
        s.timeline.ingest([{**dict.fromkeys(('app','bundle_id','pid','window_id','url_host','target','keys','text')),
            'ts':segment+1,'kind':'screen_text','window_title':'窗口','tree':{'mode':'screen_text','text':text}}])
        self.assertTrue(s.timeline.add_summary(segment,text,s.timeline.revision))
        return f'tl-{segment}'

    def daily(self, *memories, episodes=()):
        """What the daily pass over the day of the lines source() writes keeps of memories, each (source_id, quote, fields)."""
        self.db.execute("DELETE FROM agent_memory_processed WHERE source_id LIKE 'day:%'");self.db.commit()
        self.server.memory.set_setting('agent_memory_day_cursor',None)
        self.reply={'no_new_knowledge':not memories,'episodes':list(episodes),'memories':[{'scope':'shared','kind':'preference','text':quote,
            'evidence':[{'source_id':source,'quote':quote}],**fields} for source,quote,fields in memories]}
        with patch.object(self.pipeline,'clock',lambda:time.time()-quiet()+28*3600):
            return self.pipeline.run_day()

    def test_semantic_records_turn_cost_for_both_harnesses(self):
        def factory(definitions):
            def script(session, prompt, options):
                yield {'type': 'result', 'success': True, 'text': '{}', 'model': 'sdk-model',
                       'usage': {'input_tokens': 100, 'output_tokens': 10, 'cache_creation_input_tokens': 0,
                                 'cache_read_input_tokens': 20}, 'cost_usd': .15}
            return FakeSession(script)
        self.c.engine.session_factory_override = factory
        meter = self.c.semantic.usage
        for backend, provider in (('pi', 'deepseek'), ('codex', '')):
            self.c.settings.save({'backend': backend, 'runtime_source': 'local', 'provider': provider})
            self.c.semantic.run('worklog_deep', '返回JSON', {})
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM model_usage WHERE COALESCE(input_tokens, 0) = 0').fetchone()[0], 0)
        self.assertAlmostEqual(meter.today()['cost_usd'], .30)
        self.assertEqual([run['state'] for run in self.c.store.list()], ['completed'] * 2)

    def test_what_a_request_used_is_counted_when_it_was_stopped_and_a_failed_count_is_named(self):
        wanted = []

        def factory(definitions):
            def script(session, prompt, options):
                wanted.clear()
                yield {'type': 'result', 'success': False, 'subtype': 'cancelled', 'model': 'sdk-model',
                       'usage': {'input_tokens': 100, 'output_tokens': 10}, 'cost_usd': .15}
            return FakeSession(script)
        self.c.engine.session_factory_override = factory
        self.enterContext(patch('character_agent.services.store.time')).time.return_value = time.time()
        for broken, state, error in ((False, 'cancelled', 'semantic_cancelled'), (True, 'failed', 'usage_meter_failed')):
            wanted.append(True)
            with self.subTest(error), self.assertRaisesRegex(ValueError, error), \
                    patch.object(self.c.semantic.usage, 'record', side_effect=OSError) if broken else suppress():
                self.c.semantic.run('worklog_deep', '返回JSON', {}, valid=lambda: bool(wanted))
            run = self.c.store.list()[0]
            self.assertEqual((run['state'], run['result']['error'], run['usage']), (state, error, {'input_tokens': 100, 'output_tokens': 10}))
        self.assertAlmostEqual(self.c.semantic.usage.today()['cost_usd'], .15)

    def test_a_second_try_stopped_before_it_used_anything_keeps_the_price_of_the_first(self):
        tries = []

        def factory(definitions):
            def script(session, prompt, options):
                tries.append(prompt)
                if len(tries) == 1:
                    yield {'type': 'result', 'success': True, 'text': 'not json', 'model': 'sdk-model',
                           'usage': {'input_tokens': 100, 'output_tokens': 10}, 'cost_usd': .15}
                else:
                    yield {'type': 'result', 'success': False, 'subtype': 'cancelled'}
            return FakeSession(script)
        self.c.engine.session_factory_override = factory
        with self.assertRaisesRegex(ValueError, 'semantic_cancelled'):
            self.c.semantic.run('worklog_deep', '返回JSON', {}, valid=lambda: len(tries) < 2)
        today = self.c.semantic.usage.today()
        self.assertEqual((len(tries), round(today['cost_usd'], 6)), (2, .15))

    def test_the_screen_summaries_are_long_enough_to_have_their_instructions_kept(self):
        self.c.semantic.run('observation_summary', summary.INSTRUCTIONS, {}, schema=summary.SCHEMA)
        self.assertGreaterEqual(len(self.sessions[-1].calls[-1]['system_prompt']), SHORTEST)

    def test_the_call_that_keeps_the_instructions_is_counted_and_takes_none_of_the_days_runs(self):
        self.c.semantic.run('thought', '返回JSON', {})
        day = lambda: self.db.execute('SELECT SUM(input_tokens), SUM(output_tokens), SUM(calls) FROM model_usage').fetchone()
        before = day()
        self.sessions[-1].on_own_turn({'run_id': None, 'text': '', 'model': 'sdk-model', 'cost_usd': None,
                                       'usage': {'input_tokens': 9000, 'output_tokens': 20}})
        self.assertEqual([after - was for after, was in zip(day(), before)], [9000, 20, 0])
        self.assertTrue(self.sessions[-1].may_ask())
        with patch.object(self.c.semantic.usage, 'limits', lambda: {'daily_budget_usd': None, 'daily_token_cap': 9000}):
            self.assertFalse(self.sessions[-1].may_ask())

    def test_a_batch_gives_an_episode_and_no_memory_and_the_daily_pass_keeps_what_was_said_once(self):
        self.source('早上总是要喝咖啡。我叫小明'); self.reply=self.findings()
        batch=self.pipeline.run_once()
        self.assertIsNotNone(self.server.episodes.get(batch['episode_id']));self.assertFalse(self.server.memory.active())
        line='history:turn-one'
        result=self.daily((line,'早上总是要喝咖啡',{'text':'用户每天早上喝咖啡'}),(line,'建议改用更短的报告。',{}),
                          (line,'我喜欢每天被打扰。',{}),(line,'我叫小明',{'kind':'name','text':'小明'}))
        self.assertEqual([(f['text'],f['source']) for f in self.server.memory.active()],
            [('用户每天早上喝咖啡','inferred_hypothesis'),('建议改用更短的报告。','inferred_hypothesis'),('小明','confirmed_by_user')])
        self.assertEqual([r['reason'] for r in result['rejected']],['unsupported_memory_quote'])

    def test_permission_change_during_model_run_cannot_commit_or_restore_logs(self):
        self.source();self.reply=self.findings();self.during=lambda:self.server.memory.set_paused(True)
        with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_once()
        self.assertFalse(self.server.memory.active());self.assertIsNone(self.c.store.detail(self.c.store.list()[0]['run_id'])['detail'])

    def test_another_model_picked_meanwhile_leaves_background_work_to_finish(self):
        self.source(); self.reply = self.findings()
        self.during = lambda: self.c.configure({'model': 'another-model'})
        self.assertIsNotNone(self.pipeline.run_once()['episode_id'])

    def test_background_work_waits_for_the_end_of_her_card_game_also_when_it_had_begun(self):
        self.source(); self.reply=self.findings()
        table=self.server.spatial.table
        for sat_down_during in (False,True):
            with self.subTest(sat_down_during):
                if sat_down_during: self.during=lambda:table(())
                else: table(())
                with self.assertRaisesRegex(ValueError,'semantic_cancelled'): self.pipeline.run_once()
                self.assertEqual(len(self.sessions),int(sat_down_during))
                self.during=lambda:None; table(None)
        self.assertEqual(self.pipeline.run_once()['state'],'committed')

    def shared_memory_batch(self):
        self.server.share_screen_text = True
        first, second = self.seen('报告先给证据，会议使用中文'), self.seen('周末不安排会议', back=1)
        episode = lambda source, title: {'title': title, 'summary': title, 'sources': [source]}  # noqa: E731
        result = self.daily((first, '报告先给证据', {}), (first, '会议使用中文', {}), episodes=[episode(first, '定了约定')])
        sibling = result['memories'][1]['fact_id']
        self.server.memory.correct(sibling, '会议都用中文')
        independent = self.server.memory.add('独立确认的格式约定', 'confirmed_by_user')
        separate = self.daily((second, '周末不安排会议', {}), episodes=[episode(second, '定了周末')])
        return result, sibling, independent, separate

    def test_deleting_or_correcting_a_memory_of_an_episode_leaves_its_neighbours_and_the_episode(self):
        result, sibling, independent, separate = self.shared_memory_batch()
        original, apart = result['memories'][0]['fact_id'], separate['memories'][0]['fact_id']
        texts = lambda: {f['fact_id']: f['text'] for f in self.server.memory.active()}  # noqa: E731
        kept = {sibling: '会议都用中文', independent: '独立确认的格式约定', apart: '周末不安排会议'}
        self.server.memory.correct(original, '报告改为先给结论')
        self.assertEqual(texts(), {original: '报告改为先给结论', **kept})
        current = next(f for f in self.server.memory.active() if f['fact_id'] == original)
        self.assertNotIn('episode:', '\n'.join(current['evidence']))
        self.server.memory.delete(original)
        self.assertEqual(texts(), kept)
        self.assertEqual(self.db.execute('SELECT DISTINCT text,evidence FROM facts WHERE fact_id=?', (original,)).fetchall(), [(None, '[]')])
        for batch in (result, separate):
            self.assertIsNotNone(self.server.episodes.get(batch['episode_id']))
        self.assertIsNone(self.c.store.detail(result['run_id'])['detail'])  # what the model read to find it
        self.assertIsNotNone(self.c.store.detail(separate['run_id'])['detail'])

    def test_a_memory_deleted_while_the_day_is_read_does_not_come_back_in_other_words(self):
        memory = self.server.memory
        def by_her(ident):
            turn = MemoryTurn(memory, 'forgets', '忘掉我住哪', 'aster')
            turn.open(lambda: True)
            self.assertEqual(turn.call('memory_propose', {'operation': 'forget', 'fact_id': ident, 'expected_version': 1})['outcome'], 'forgotten')
            self.assertIn('fact_id', turn.call('memory_propose', {'operation': 'add', 'text': '喜欢下雨'}))
        for way, (take, left) in {'the user': (memory.delete, []), 'her, asked in a chat': (by_her, ['喜欢下雨']),
                                  'a correction': (lambda ident: memory.correct(ident, '我住慕尼黑'), ['我住慕尼黑'])}.items():
            with self.subTest(way):
                ident = memory.add('我住柏林', 'asserted_by_user')
                turn = f'turn-{len(way)}'
                self.source('柏林今天下雨了，我得带伞出门', ident=turn)
                self.during = lambda: take(ident)
                with suppress(ValueError):
                    self.daily(('history:' + turn, '柏林今天下雨了，我得带伞出门', {'kind': 'fact', 'text': '用户住在柏林', 'same_as': ident}))
                self.assertEqual([f['text'] for f in memory.active()], left)
                memory.clear('all')

    def test_deleting_an_episode_takes_the_memories_made_from_it(self):
        result, _, independent, separate = self.shared_memory_batch()
        [apart] = separate['memories']
        self.server.memory.delete_derived([result['episode_id']])
        self.assertEqual({f['fact_id'] for f in self.server.memory.active()} - {independent, apart['fact_id']},
                         {result['memories'][1]['fact_id']})  # the user had put that one in their own words

    def test_deleting_a_memory_lets_the_reply_that_reads_it_finish_and_leaves_the_conversation(self):
        ident = self.server.memory.add('会议使用中文', 'asserted_by_user')
        line_id, run_id, private = 'delivered', 'reader', '会议使用中文'
        self.server.history.record(turn_id=line_id, source='text', character_id='aster', persona_revision='v1',
            user_text='复述约定', reply=private, raw_reply=private, state='completed', started_at=time.time())
        self.server.memory.record_uses([(ident, 1)], line_id, 'mentioned')
        read, release, replies = threading.Event(), threading.Event(), []
        def factory(definitions):
            def work(session, prompt, options):
                value = yield from session.use(options, 'knowledge_read', {'source': 'memory', 'id': ident})
                self.assertEqual(value['text'], private)
                read.set(); release.wait(3)
                yield {'type': 'result', 'success': True, 'text': private}
            return FakeSession(work)
        self.c.engine.session_factory_override = factory
        runtime, knowledge = self.c._ensure_runtime(), self.c.knowledge()
        worker = threading.Thread(target=lambda: replies.append(runtime.run(run_id=run_id, text='核对已存约定',
            system_prompt='只使用已授权事实', history=[], character_id='aster', generation=self.server.turn_generation,
            knowledge=knowledge, offer=runtime.offer('actions', knowledge))), daemon=True)
        worker.start()
        try:
            self.assertTrue(read.wait(2))
            self.server.memory.delete(ident)
            self.server._facts_deleted([ident])
        finally:
            release.set(); worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual((replies[0].error, replies[0].text, replies[0].facts), (None, private, []))
        self.assertEqual(self.c.store.get(run_id)['state'], 'completed')
        row = next(row for row in self.server.history.page(limit=PAGE_MAX)[0] if row['turn_id'] == line_id)
        self.assertEqual((row['state'], row['user_text'], row['reply']), ('completed', '复述约定', private))

    def test_what_was_said_in_chat_is_read_with_the_screen_permissions_off_and_what_was_seen_is_not(self):
        self.server.share_screen_text = True
        self.source('我平时用 Blender')
        said, seen = self.daily(('history:turn-one', '我平时用 Blender', {}), (self.seen('页面里说周五交稿'), '周五交稿', {}))['memories']
        self.server.memory.add('早先看到用户在画原画', 'observed_context', evidence=['episode:gone'])
        texts = lambda: {row['text'] for row in self.c.knowledge().call('knowledge_search', {'sources': ['memory']})['items']}  # noqa: E731
        self.assertEqual(texts(), {said['text'], seen['text'], '早先看到用户在画原画'})
        self.server.share_screen_text = False
        self.assertEqual(texts(), {said['text']})
        self.assertNotIn(seen['text'], self.c.knowledge().known())

    def test_screen_text_off_at_startup_deletes_only_window_text_summaries_and_their_facts(self):
        self.server.share_screen_text=self.server.share_typed_text=True
        self.source();self.reply=self.findings();chat=self.pipeline.run_once()
        source=self.seen('网页上写着先给证据。')
        page=self.daily(('history:turn-one','建议改用更短的报告。',{}),(source,'网页上写着先给证据。',{}),
                        episodes=[{'title':'读了网页','summary':'先给证据。','sources':[source]}])
        kept=page['memories']
        self.assertEqual(len(kept),2)
        # A memory of a summary no episode was drawn from goes by the permission it was read under.
        other=self.daily((self.seen('页面里说周五交稿。',back=1),'周五交稿',{}))['memories'];self.assertEqual(len(other),1)
        # The fixture has no attention, so typed_text stays on.
        self.server.share_screen_text=False
        for _ in range(2):
            startup_privacy(self.server)
            self.assertIsNotNone(self.server.episodes.get(chat['episode_id']))
            self.assertIsNone(self.server.episodes.get(page['episode_id']))
            self.assertEqual([f['fact_id'] for f in self.server.memory.active()],[kept[0]['fact_id']])

    def test_pause_resume_does_not_backfill_paused_history(self):
        self.server.memory.set_paused(True);self.source(ago=0);clock_tick()
        self.server.memory.set_paused(False);clock_tick()
        self.assertFalse(self.pipeline.sources())
        self.source(ident='after-resume',ago=0)
        self.assertEqual(len(self.pipeline.sources()),1)

    def test_a_picture_goes_with_each_prompt_or_by_the_tool_to_an_engine_that_takes_none(self):
        picture={'mimeType':'image/png','data':'c3ludGhldGljLXBpeGVsLXByaXZhdGU='}
        for takes in (True,False):
            with self.subTest(takes=takes):
                seen=[];made=[]
                def factory(definitions):
                    def script(session,prompt,options):
                        if definitions:
                            self.assertEqual([d['name'] for d in definitions],['observation_image'])
                            result=yield from session.use(options,'observation_image',{})
                            image={key:result['content'][0][key] for key in ('mimeType','data')}
                        else: [image]=options['images']
                        seen.append((image,bool(definitions),'observation_image' in prompt))
                        # The first answer is no JSON, so the run asks once more.
                        yield {'type':'result','success':True,'text':'{}' if len(seen)>1 else 'no object'}
                    session=FakeSession(script);session.pictures=takes;made.append(session);return session
                self.c.engine.session_factory_override=factory
                run=self.c.semantic.run('user_vision','读取图片',{},image=b'synthetic-pixel-private')
                self.assertEqual(seen,[(picture,not takes,not takes)]*2)
                self.assertTrue(all(session.closed for session in made))
                kept=str([self.c.store.detail(run['run_id']),self.c.store.items(run['run_id'])])
                self.assertNotIn(picture['data'],kept)
        with self.assertRaisesRegex(ValueError,'semantic_cancelled'):
            SemanticVision(self.c.semantic).describe(b'synthetic-pixel-private',lambda:False)

    def test_stopping_a_look_before_the_model_asks_for_the_picture_withholds_its_pixels(self):
        capture, answers = self.server.capture, []
        capture.focus = lambda: {'window_id': 2, 'app': 'Code'}
        capture.vision = SemanticVision(self.c.semantic)
        ident = self.server.look()[1]['request_id']
        going = [True]

        def script(session, prompt, options):
            going.clear()
            answers.append(options['tool_handler']('observation_image', {}))
            yield {'type': 'result', 'success': True, 'text': '{"description":"code"}'}

        def factory(definitions):
            session = FakeSession(script)
            session.pictures = False
            return session

        self.c.engine.session_factory_override = factory
        capture.image(ident, 2, b'synthetic-pixel-private')
        self.assertIsNone(capture.describe(ident, lambda: bool(going)))
        self.assertNotIn('content', answers[0])
        self.assertEqual(capture.budget.today()['used'], 1)

    def test_what_voids_a_request_whose_engine_is_silent_wakes_it(self):
        def silent(session, prompt, options):
            session.interrupt_hook = session.rechecked.set
            asked.set()
            while not options['cancelled']() and session.rechecked.wait(HANG):
                session.rechecked.clear()
            yield {'type':'result','success':False,'subtype':'cancelled'}
        self.c.engine.session_factory_override = lambda definitions: FakeSession(silent)
        s, asked, kept = self.server, threading.Event(), [True]
        def look():
            with patch('character_agent.integration.LOOK_SECONDS',.2): self.c._look_at_words('',lambda:True,{})
        def analyse(valid=lambda:True):
            with suppress(ValueError): self.c.semantic.run('worklog_deep','',{},valid=valid)
        cases = {'the time an approval waits for it': (look, lambda:None),
                 'the card table': (analyse, lambda:_hold(s,True)),
                 'another character': (analyse, lambda:s.set_character('birch')),
                 'words taken back': (lambda:analyse(lambda:bool(kept)), lambda:(kept.clear(),s.forget_said())),
                 'her hiding': (lambda:analyse(lambda:not s.screen_paused()), lambda:s.set_avatar(False,'user'))}
        for name, (request, void) in cases.items():
            with self.subTest(name):
                self.c.semantic.cancel(); _hold(s,False)  # what the case before left
                asked.clear()
                under_way = threading.Thread(target=request,daemon=True); under_way.start()
                self.assertTrue(asked.wait(HANG))
                void()
                under_way.join(5)
                self.assertFalse(under_way.is_alive())

    def test_the_engine_or_else_the_instructions_carry_the_answers_schema(self):
        from infra.schema import TEXT, closed
        schema = closed(title=TEXT)
        for backend, provider, told in (('codex', '', False), ('pi', 'deepseek', True)):
            with self.subTest(backend=backend):
                self.c.settings.save({'backend': backend, 'runtime_source': 'local', 'provider': provider})
                self.reply, configs = {'title': 'x'}, []
                build = self.c.engine._session_factory
                with patch.object(self.c.engine, '_session_factory',
                                  lambda tools, config, **kw: configs.append(config) or build(tools, config, **kw)):
                    self.c.semantic.run('worklog_deep', '返回标题', {}, schema=schema)
                self.assertEqual(configs[0].get('_output_schema'), None if told else schema)
                self.assertEqual('follows this JSON Schema' in str(self.sessions[-1].calls), told)

    def test_a_background_run_has_no_limit_on_its_answer_or_its_tool_calls(self):
        for calls, answer in ((1,'长'*70_000),(20,'短')):
            with self.subTest(calls=calls):
                def factory(definitions):
                    def script(session,prompt,options):
                        self.assertIsNone(options['timeout'])
                        for _ in range(calls): yield from session.use(options,'observation_image',{})
                        yield {'type':'result','success':True,'text':json.dumps({'text':answer},ensure_ascii=False)}
                    session=FakeSession(script);session.pictures=False;return session
                self.c.engine.session_factory_override=factory
                self.assertEqual(self.c.semantic.run('user_vision','读取图片',{},image=b'synthetic-pixel-private')['value'],{'text':answer})
