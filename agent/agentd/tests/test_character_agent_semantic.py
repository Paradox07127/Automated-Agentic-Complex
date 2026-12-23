"""Domain integration: selected harness, full receipts, rich memories and revocation."""
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from support import enable_plugins, dev_character, model_services
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from personal.episodes import Episodes
from personal.history import PAGE_MAX, History
from personal.memory import Memory
from daemon.agentd_server import AgentdServer
from daemon.start_observation import startup_privacy
from infra.store import open_store
from sessions.tasks import TaskLedger
from test_character_agent_runtime import FakeSession


class SemanticTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.db = open_store(self.root / 'domain.sqlite'); lock = threading.RLock()
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), patch.object(AgentdServer,'_tick_loop'):
            s = self.server = AgentdServer(('127.0.0.1',48810),'hook','ui')
        s.character = 'aster'  # these fixtures start as aster and switch to birch
        s.memory, s.history, s.tasks, s.episodes = Memory(self.db,lock=lock), History(self.db,lock=lock,character_id=s.character), TaskLedger(self.db,lock=lock), Episodes(self.db,lock=lock)
        s.egress = EgressPolicy(); s.mouth = Mouth(**dev_character()); model_services(s,self.root,self.db,lock)
        self.sessions=[]; self.definitions=[]; self.reply={'no_new_knowledge':True,'projects':[]}
        self.during = lambda:None
        self.c = s.character_agent = CharacterAgentController(s,self.root,session_factory=self.factory)
        self.c.settings.save({'backend':'codex','runtime_source':'local'})
        self.pipeline = self.c.memory_pipeline

    def factory(self, definitions):
        self.definitions.append(definitions)
        def script(session, prompt, options):
            self.during()
            yield {'type':'result','success':True,'final_text':json.dumps(self.reply,ensure_ascii=False),'model':'fixture-model'}
        session=FakeSession(script); self.sessions.append(session); return session

    def tearDown(self):
        # server_close cancels the closing turns, which still write to the run store and the workspace.
        self.server.server_close(); self.c.close(); self.c.store.close(); self.c.workspace.close(); self.db.close(); self.tmp.cleanup()

    def source(self, text='报告偏好：先给证据，再给结论。', reply='建议改用更短的报告。', ident='turn-one', ago=660):
        """A conversation line said ago seconds back; by default the conversation has gone quiet and the next extraction reads it."""
        return self.server.history.record(turn_id=ident,source='text',character_id='aster',persona_revision='v1',
            user_text=text,reply=reply,state='completed',started_at=time.time()-ago)

    def findings(self, summary='先核验实际证据再交付，安装验收尚未完成。'):
        source=self.pipeline.sources()[0]['source_id']
        return {'title':'报告验收流程','summary':summary,
            'projects':[{'subject':'报告交付','goal':'建立证据先行的验收流程','constraints':['保留其他会话改动'],
              'decisions':[{'decision':'先核验再交付','reason':'保证可追溯'}],'outcome':'尚未完成安装验收',
              'unresolved':['安装验收待做'],'next_steps':['核对产物'],'evidence':[source]}],
            'no_new_knowledge':False}

    def daily(self, *memories):
        """What the daily pass over the day of the lines source() writes keeps of memories, each (source_id, quote, fields)."""
        self.db.execute("DELETE FROM agent_memory_processed WHERE source_id LIKE 'day:%'");self.db.commit()
        self.server.memory.set_setting('agent_memory_day_cursor',None)
        self.reply={'no_new_knowledge':not memories,'memories':[{'scope':'shared','kind':'preference','text':quote,
            'evidence':[{'source_id':source,'quote':quote}],**fields} for source,quote,fields in memories]}
        with patch.object(self.pipeline,'clock',lambda:time.time()-660+28*3600):
            return self.pipeline.run_day()

    def test_k03_semantic_records_turn_cost_for_both_harnesses(self):
        def factory(definitions):
            def script(session, prompt, options):
                yield {'type': 'result', 'success': True, 'final_text': '{}', 'model': 'sdk-model',
                       'usage': {'input_tokens': 100, 'output_tokens': 10, 'cache_creation_input_tokens': 0,
                                 'cache_read_input_tokens': 20}, 'cost_usd': .15}
            return FakeSession(script)
        self.c.engine.session_factory_override = factory
        meter = self.c.semantic.usage
        for backend, provider in (('pi', 'deepseek'), ('codex', '')):
            self.c.settings.save({'backend': backend, 'runtime_source': 'local', 'provider': provider})
            self.c.semantic.run('worklog_deep', '返回JSON', {})
        self.assertEqual(meter.today()['usage_missing'], 0)
        self.assertAlmostEqual(meter.today()['cost_usd'], .30)
        self.assertEqual(self.db.execute('SELECT outcome,counted FROM semantic_attempts').fetchall(), [('succeeded', 1)] * 2)

    def test_a_batch_gives_an_episode_and_no_memory_and_the_daily_pass_keeps_what_was_said_once(self):
        self.source('早上总是要喝咖啡。我叫小明'); self.reply=self.findings()
        batch=self.pipeline.run_once()
        self.assertIsNotNone(self.server.episodes.get(batch['episode_id']));self.assertFalse(self.server.memory.active())
        line='history:turn-one'
        result=self.daily((line,'早上总是要喝咖啡',{'text':'用户每天早上喝咖啡'}),(line,'建议改用更短的报告。',{}),
                          (line,'我喜欢每天被打扰。',{}),(line,'我叫小明',{'kind':'name','text':'小明'}))
        self.assertEqual([(f['text'],f['source']) for f in self.server.memory.active()],
            [('用户每天早上喝咖啡','inferred_hypothesis'),('建议改用更短的报告。','inferred_hypothesis'),('小明','confirmed_by_user')])
        self.assertFalse(self.server.memory.candidates())
        self.assertEqual([r['reason'] for r in result['rejected']],['unsupported_memory_quote'])

    def test_permission_change_during_model_run_cannot_commit_or_restore_logs(self):
        self.source();self.reply=self.findings();self.during=lambda:self.server.memory.set_paused(True)
        with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_once()
        self.assertFalse(self.server.memory.active());self.assertIsNone(self.c.memory_journal.get(self.c.memory_journal.list()[0]['run_id'])['detail'])

    def test_only_a_setting_the_run_was_built_from_ends_background_work(self):
        self.source(); self.reply = self.findings()
        self.during = lambda: self.c.configure({'history_retention': '7d', 'daily_budget_usd': 5})
        self.pipeline.run_once()
        self.source('周末不安排会议', ident='separate-turn'); self.reply = self.findings('周末不安排会议')
        self.during = lambda: self.c.configure({'model': 'another-model'})
        with self.assertRaisesRegex(ValueError, 'semantic_cancelled'): self.pipeline.run_once()

    def test_deleted_memory_is_not_recreated_by_automatic_extraction(self):
        text='报告偏好：先给证据，再给结论。';ident=self.server.memory.add(text,'asserted_by_user',kind='preference')
        self.server.memory.delete(ident);self.source();self.pipeline.run_once()
        result=self.daily(('history:turn-one',text,{}));self.assertFalse(result['memories']);self.assertEqual(result['rejected'][0]['reason'],'previously_forgotten')

    def shared_memory_batch(self):
        self.source('记住：报告先给证据，会议使用中文。')
        self.reply = self.findings('报告先给证据，会议使用中文')
        batch = self.pipeline.run_once()
        episode = f"episode:{batch['episode_id']}"
        result = {**self.daily((episode, '报告先给证据', {}), (episode, '会议使用中文', {})), 'episode_id': batch['episode_id']}
        sibling = result['memories'][1]['fact_id']
        self.server.memory.correct(sibling, None)  # Every old version must be erased as well.
        independent = self.server.memory.add('独立确认的格式约定', 'confirmed_by_user')
        self.source('周末不安排会议', ident='separate-turn')
        self.reply = self.findings('周末不安排会议')
        batch = self.pipeline.run_once()
        separate = {**self.daily((f"episode:{batch['episode_id']}", '周末不安排会议', {})), 'episode_id': batch['episode_id']}
        return result, sibling, independent, separate

    def test_forgetting_shared_episode_retracts_dependent_facts_but_preserves_independent_sources(self):
        result, sibling, independent, separate = self.shared_memory_batch()
        original = result['memories'][0]['fact_id']
        self.server.memory.delete(original)
        self.assertIsNone(self.server.episodes.get(result['episode_id']))
        self.assertEqual(self.db.execute('SELECT text,state FROM facts WHERE fact_id=?', (sibling,)).fetchall(),
                         [(None, 'deleted'), (None, 'deleted')])
        self.assertEqual({f['fact_id'] for f in self.server.memory.active()},
                         {independent, separate['memories'][0]['fact_id']})
        self.assertIsNotNone(self.server.episodes.get(separate['episode_id']))
        self.assertEqual(self.server.memory.revoked_with({original}), {original, sibling})
        self.assertIsNone(self.c.memory_journal.get(result['run_id'])['detail'])
        self.assertFalse(self.pipeline.sources())

    def test_correcting_shared_episode_keeps_new_user_claim_and_preserves_sibling_versions(self):
        result, sibling, independent, separate = self.shared_memory_batch()
        original = result['memories'][0]['fact_id']
        self.assertEqual(self.server.memory.tombstoned(original), [sibling])
        self.assertIsNotNone(self.server.episodes.get(result['episode_id']))
        self.server.memory.correct(original, '报告改为先给结论')
        self.assertEqual(self.server.memory.text(original), '报告改为先给结论')
        self.assertEqual(self.server.memory.text(sibling), '会议使用中文')
        self.assertIsNotNone(self.server.episodes.get(result['episode_id']))
        self.assertEqual(self.server.memory.revoked_with({original}), set())
        current = next(f for f in self.server.memory.active() if f['fact_id'] == original)
        self.assertNotIn('episode:' + str(result['episode_id']) + '@', '\n'.join(current['evidence']))
        self.assertEqual({f['fact_id'] for f in self.server.memory.active()},
                         {original, sibling, independent, separate['memories'][0]['fact_id']})

    def test_server_delete_shared_memory_interrupts_sibling_reader_and_erases_delivered_text(self):
        from traces.trace_store import TraceStore
        result, sibling, _, _ = self.shared_memory_batch()
        original = result['memories'][0]['fact_id']
        line_id, run_id = 'sibling-delivery', 'sibling-reader'
        private = self.server.memory.text(sibling)
        self.server.history.record(turn_id=line_id, source='text', character_id='aster', persona_revision='v1',
            user_text='复述约定', reply=private, raw_reply=private, state='completed', started_at=time.time())
        self.server.memory.record_uses([(sibling, 2)], line_id, 'mentioned')
        self.server.trace = TraceStore(self.db, producer_epoch=self.server.registry.epoch, lock=self.server.memory.lock)
        self.server._open_trace(line_id, self.server.turn_generation, 'text', private)
        self.server.trace.flush()
        before = self.db.execute('SELECT event,text FROM trace_events WHERE turn_id=?', (line_id,)).fetchall()
        self.assertTrue(before)
        self.assertTrue(any(private in row[0] for row in before))
        read, release, replies = threading.Event(), threading.Event(), []
        def factory(definitions):
            def work(session, prompt, options):
                value = yield from session.use(options, 'knowledge_read', {'source': 'memory', 'id': sibling})
                self.assertEqual(value['text'], private)
                yield {'type': 'item', 'item_id': 'partial', 'kind': 'assistant_text', 'status': 'started'}
                yield {'type': 'text_delta', 'item_id': 'partial', 'kind': 'assistant_text', 'status': 'delta', 'text': private}
                read.set(); release.wait(3)
                yield {'type': 'result', 'success': True, 'final_text': private}
            return FakeSession(work)
        self.c.engine.session_factory_override = factory
        runtime = self.c._ensure_runtime()
        worker = threading.Thread(target=lambda: replies.append(runtime.run(run_id=run_id, text='核对已存约定',
            system_prompt='只使用已授权事实', history=[], character_id='aster', generation=self.server.turn_generation,
            knowledge=self.c.knowledge())), daemon=True)
        worker.start()
        try:
            self.assertTrue(read.wait(2))
            self.assertEqual(self.c.store.get(run_id)['state'], 'running')
            self.server.memory.delete(original)
            self.server._memories_changed([original])
        finally:
            release.set(); worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(replies[0].error, 'memory_changed')
        self.assertEqual(self.c.store.get(run_id)['state'], 'interrupted')
        self.assertEqual([(item['text'], item['summary']) for item in self.c.store.items(run_id)], [('', None)])
        row = next(row for row in self.server.history.page(limit=PAGE_MAX, model=True)[0] if row['turn_id'] == line_id)
        self.assertEqual((row['state'], row['user_text'], row['reply'], row['raw_reply']), ('cancelled', '', '', None))
        self.server.trace.flush()
        traced = self.db.execute('SELECT event,text FROM trace_events WHERE turn_id=?', (line_id,)).fetchall()
        self.assertEqual(len(traced), len(before))
        self.assertTrue(all(private not in event and text is None for event, text in traced))

    def test_page_text_off_at_startup_deletes_only_page_text_summaries_and_their_facts(self):
        self.server.share_page_text=self.server.share_typed_text=True
        self.source();self.reply=self.findings();chat=self.pipeline.run_once()
        self.source('看下这个网页',ident='turn-page');self.reply=self.findings('网页上写着先给证据。')
        page=self.pipeline.run_once()
        threads=self.server.episodes.get(page['episode_id'])['threads']
        for thread in threads: thread['requires']=['page_text']
        self.db.execute('UPDATE episodes SET threads=? WHERE id=?',(json.dumps(threads),page['episode_id']));self.db.commit()
        kept=self.daily(('history:turn-one','建议改用更短的报告。',{}),(f"episode:{page['episode_id']}",'网页上写着先给证据。',{}))['memories']
        self.assertEqual(len(kept),2)
        # The fixture has no attention, so typed_text stays on.
        self.server.share_page_text=False
        for _ in range(2):
            startup_privacy(self.server)
            self.assertIsNotNone(self.server.episodes.get(chat['episode_id']))
            self.assertIsNone(self.server.episodes.get(page['episode_id']))
            self.assertEqual([f['fact_id'] for f in self.server.memory.active()],[kept[0]['fact_id']])

    def test_pause_resume_does_not_backfill_paused_history(self):
        def tick():  # a user's turn and resume are ticks apart; Windows' 15.6 ms clock gives back-to-back calls one time
            start=time.time()
            while time.time()==start: pass
        self.server.memory.set_paused(True);self.source(ago=0);tick()
        self.server.memory.set_paused(False);tick()
        self.assertFalse(self.pipeline.sources())
        self.source(ident='after-resume',ago=0)
        self.assertEqual(len(self.pipeline.sources()),1)

    def test_image_evidence_records_hash_but_never_pixel_payload(self):
        def factory(definitions):
            def script(session,prompt,options):
                result=yield from session.use(options,'observation_image',{})
                self.assertEqual(result['content'][0]['type'],'image')
                yield {'type':'result','success':True,'final_text':'{}'}
            return FakeSession(script)
        self.c.engine.session_factory_override=factory
        run=self.c.semantic.run('observation_vision','读取图片',{},image=b'synthetic-pixel-private')
        detail=self.c.memory_journal.get(run['run_id'])['detail']
        self.assertIn('image_read',str(detail['trace']))
        self.assertNotIn('c3ludGhldGljLXBpeGVsLXByaXZhdGU=',str(detail))

    def test_a_look_at_a_picture_has_no_limit_on_its_answer_or_its_tool_calls(self):
        for purpose in ('user_vision','observation_vision'):
            for calls, answer in ((1,'长'*20_000),(12,'短')):
                with self.subTest(purpose=purpose,calls=calls):
                    def factory(definitions):
                        def script(session,prompt,options):
                            for _ in range(calls): yield from session.use(options,'observation_image',{})
                            yield {'type':'result','success':True,'final_text':json.dumps({'text':answer},ensure_ascii=False)}
                        return FakeSession(script)
                    self.c.engine.session_factory_override=factory
                    self.assertEqual(self.c.semantic.run(purpose,'读取图片',{},image=b'synthetic-pixel-private')['value'],{'text':answer})
