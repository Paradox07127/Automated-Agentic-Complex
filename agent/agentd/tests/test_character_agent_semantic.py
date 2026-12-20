"""Domain integration: selected harness, full receipts, rich memories and revocation."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import enable_plugins, dev_character
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from personal.episodes import Episodes
from personal.history import PAGE_MAX, History
from personal.memory import Memory
from daemon.agentd_server import AgentdServer
from daemon.main import startup_privacy
from infra.store import open_store
from models.usage import UsageMeter
from sessions.tasks import TaskLedger
from test_character_agent_runtime import FakeSession


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


class SemanticTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self)
        self.tmp = tempfile.TemporaryDirectory(); self.root = Path(self.tmp.name)
        self.db = open_store(self.root / 'domain.sqlite'); lock = threading.RLock()
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'), patch.object(AgentdServer,'_tick_loop'):
            s = self.server = AgentdServer(('127.0.0.1',48810),'hook','ui')
        s.character = 'aster'  # these fixtures start as aster and switch to birch
        s.memory, s.history, s.tasks, s.episodes = Memory(self.db,lock=lock), History(self.db,lock=lock,character_id=s.character), TaskLedger(self.db,lock=lock), Episodes(self.db,lock=lock)
        s.egress = EgressPolicy(); s.mouth = Mouth(**dev_character()); s.usage = UsageMeter(self.db,lock=lock)
        self.sessions=[]; self.definitions=[]; self.reply={'no_new_knowledge':True,'projects':[],'memories':[]}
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

    def findings(self, quote='报告偏好：先给证据，再给结论。'):
        source=self.pipeline.sources()[0]['source_id']
        return {'title':'报告验收流程','summary':'先核验实际证据再交付，安装验收尚未完成。',
            'projects':[{'subject':'报告交付','goal':'建立证据先行的验收流程','constraints':['保留其他会话改动'],
              'decisions':[{'decision':'先核验再交付','reason':'保证可追溯'}],'outcome':'尚未完成安装验收',
              'unresolved':['安装验收待做'],'next_steps':['核对产物'],'evidence':[source]}],
            'memories':[{'scope':'shared', 'kind':'preference','text':quote,'evidence':[{'source_id':source,'quote':quote}]}],
            'no_new_knowledge':False}

    def test_k03_semantic_records_turn_cost_for_both_harnesses(self):
        def factory(definitions):
            def script(session, prompt, options):
                yield {'type': 'result', 'success': True, 'final_text': '{}', 'model': 'sdk-model',
                       'usage': {'input_tokens': 100, 'output_tokens': 10, 'cache_creation_input_tokens': 0,
                                 'cache_read_input_tokens': 20}, 'cost_usd': .15,
                       'model_usage': {'sdk-model': {'costUSD': .15}}}
            return FakeSession(script)
        self.c.session_factory_override = factory
        meter = self.c.semantic.usage
        for backend, provider, recorded in (('pi', 'deepseek', 'deepseek'), ('codex', '', 'openai')):
            self.c.settings.save({'backend': backend, 'runtime_source': 'local', 'provider': provider})
            config = self.c.settings.snapshot()
            with patch.object(meter, 'record', wraps=meter.record) as record:
                self.c.semantic.run('review', '返回JSON', {})
            self.assertEqual(record.call_args.kwargs.get('cost_usd'), .15)
            self.assertEqual(record.call_args.kwargs.get('cost_source'), 'sdk_estimate')
            self.assertEqual(record.call_args.kwargs['provider'], recorded)
            self.assertEqual(record.call_args.kwargs['channel'], backend + '_' + config['auth_source'])
        self.assertEqual(meter.today()['usage_missing'], 0)
        self.assertAlmostEqual(meter.today()['cost_usd'], .30)
        self.assertEqual(self.db.execute('SELECT outcome,counted FROM semantic_attempts').fetchall(), [('succeeded', 1)] * 2)

    def test_purposes_that_need_no_tools_get_an_empty_tool_list(self):
        for purpose in ('proactive_decide', 'thought', 'repeat', 'worklog_fast', 'worklog_deep'):
            with self.subTest(purpose=purpose):
                self.c.semantic.run(purpose, '<task>Return JSON.</task>', {})
                self.assertEqual(self.definitions[-1], [])
        self.c.semantic.run('observation_brief', '<task>Return JSON.</task>', {})
        self.assertIn('knowledge_search', [tool['name'] for tool in self.definitions[-1]])

    def test_vision_purposes_get_only_the_screenshot_tool(self):
        for purpose in ('observation_vision', 'user_vision'):
            with self.subTest(purpose=purpose):
                self.c.semantic.run(purpose, '<vision>Return JSON.</vision>', {}, image=b'\x89PNG\r\n\x1a\nsynthetic-png')
                self.assertEqual([tool['name'] for tool in self.definitions[-1]], ['observation_image'])

    def test_a_text_only_models_read_is_not_written_in_the_reply_language(self):
        self.c.settings.save({'backend':'codex','runtime_source':'local','reply_language':'zh-Hans'})
        for purpose, localized in (('observation_summary', False), ('worklog_fast', True)):
            with self.subTest(purpose=purpose):
                self.c.semantic.run(purpose, '<task>Return JSON.</task>', {})
                self.assertEqual('Write the free-text values' in self.sessions[-1].calls[0]['system_prompt'], localized)

    def test_only_memory_extract_gets_the_profile(self):
        for purpose, profile in (('memory_extract', True), ('observation_brief', False), ('thought', False)):
            with self.subTest(purpose=purpose):
                self.c.semantic.run(purpose, '<task>Return JSON.</task>', {'sources': []} if purpose == 'memory_extract' else {})
                context = json.loads(self.sessions[-1].calls[0]['prompt'])
                self.assertEqual('profile' in context, profile)

    def test_assistant_claim_remains_candidate_and_can_be_explicitly_confirmed(self):
        self.source(); self.reply=self.findings('建议改用更短的报告。')
        result=self.pipeline.run_once(); fact=result['memories'][0]
        self.assertEqual(fact['state'],'candidate');self.assertFalse(self.server.memory.active())
        self.server.memory.confirm(fact['fact_id'])
        self.assertEqual(self.server.memory.active()[0]['source'],'confirmed_by_user')
        self.assertIsNotNone(self.c.memory_journal.get(result['run_id'])['detail'])

    def test_fabricated_quote_cannot_become_memory(self):
        self.source();self.reply=self.findings('我喜欢每天被打扰。')
        result=self.pipeline.run_once();self.assertFalse(result['memories'])
        self.assertEqual(result['rejected'][0]['reason'],'unsupported_memory_quote')

    def test_permission_change_during_model_run_cannot_commit_or_restore_logs(self):
        self.source();self.reply=self.findings();self.during=lambda:self.server.memory.set_paused(True)
        with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_once()
        self.assertFalse(self.server.memory.active());self.assertIsNone(self.c.memory_journal.get(self.c.memory_journal.list()[0]['run_id'])['detail'])

    def test_mutated_source_after_request_rejects_result(self):
        self.source();self.reply=self.findings()
        def change():
            self.db.execute("UPDATE history_turns SET user_text='已修改输入'");self.db.commit()
        self.during=change;result=self.pipeline.run_once();self.assertEqual(result['reason'],'memory_sources_changed')
        self.assertFalse(self.server.memory.active())

    def test_deleted_memory_is_not_recreated_by_automatic_extraction(self):
        text='报告偏好：先给证据，再给结论。';ident=self.server.memory.add(text,'asserted_by_user',kind='preference')
        self.server.memory.delete(ident);self.source();self.reply=self.findings()
        result=self.pipeline.run_once();self.assertFalse(result['memories']);self.assertEqual(result['rejected'][0]['reason'],'previously_forgotten')

    def test_observation_brief_refuses_the_tool_call_past_its_limit(self):
        from character_agent.services.semantic import POLICIES
        limit = POLICIES['observation_brief'][1]
        def factory(definitions):
            def script(session, prompt, options):
                for _ in range(limit + 1):
                    yield from session.use(options, 'personal_profile', {'limit': 1})
                yield {'type': 'result', 'success': True, 'final_text': '{}', 'model': 'fixture-model'}
            session = FakeSession(script); self.sessions.append(session); return session
        self.c.session_factory_override = factory
        with self.assertRaisesRegex(ValueError, 'semantic_tool_limit'):
            self.c.semantic.run('observation_brief', '返回JSON', {})
        results = [result for _, _, result in self.sessions[-1].responses]
        self.assertEqual(len(results), limit + 1)
        self.assertNotIn('error', results[limit - 1])
        self.assertEqual(results[limit], {'error': {'code': 'semantic_tool_limit'}})

    def test_forgetting_a_generated_fact_suppresses_existing_source_and_summary_copies(self):
        self.source();self.reply=self.findings();result=self.pipeline.run_once()
        self.server.memory.delete(result['memories'][0]['fact_id'])
        self.assertFalse(self.pipeline.sources())
        self.assertIsNone(self.server.episodes.get(result['episode_id']))
        self.assertIsNone(self.c.memory_journal.get(result['run_id'])['detail'])

    def shared_memory_batch(self):
        self.source('记住：报告先给证据，会议使用中文。')
        self.reply = self.findings('报告先给证据')
        source = self.reply['memories'][0]['evidence'][0]['source_id']
        self.reply['memories'].append({'scope':'shared', 'kind': 'preference', 'text': '会议使用中文',
                                      'evidence': [{'source_id': source, 'quote': '会议使用中文'}]})
        result = self.pipeline.run_once()
        sibling = result['memories'][1]['fact_id']
        self.server.memory.confirm(sibling)  # Every old version must be erased as well.
        independent = self.server.memory.add('独立确认的格式约定', 'confirmed_by_user')
        self.source('周末不安排会议', ident='separate-turn')
        self.reply = self.findings('周末不安排会议')
        separate = self.pipeline.run_once()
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

    def assert_shared_memory_delivery_retracted(self, *, correct):
        from traces.trace_store import TraceStore
        result, sibling, _, _ = self.shared_memory_batch()
        original = result['memories'][0]['fact_id']
        watched = original if correct else sibling
        line_id, run_id = 'sibling-delivery', 'sibling-reader'
        private = self.server.memory.text(watched)
        self.server.history.record(turn_id=line_id, source='text', character_id='aster', persona_revision='v1',
            user_text='复述约定', reply=private, raw_reply=private, state='completed', started_at=time.time())
        self.server.memory.record_uses([(watched, 2)], line_id, 'mentioned')
        self.server.trace = TraceStore(self.db, producer_epoch=self.server.registry.epoch, lock=self.server.memory.lock)
        self.server._open_trace(line_id, self.server.turn_generation, 'text', private)
        before = self.db.execute('SELECT event,text FROM trace_events WHERE turn_id=?', (line_id,)).fetchall()
        self.assertTrue(before)
        self.assertTrue(any(private in row[0] for row in before))
        read, release, replies = threading.Event(), threading.Event(), []
        def factory(definitions):
            def work(session, prompt, options):
                value = yield from session.use(options, 'knowledge_read', {'source': 'memory', 'id': watched})
                self.assertEqual(value['items'][0]['text'], private)
                yield {'type': 'item', 'item_id': 'partial', 'kind': 'assistant_text', 'status': 'started'}
                yield {'type': 'text_delta', 'item_id': 'partial', 'kind': 'assistant_text', 'status': 'delta', 'text': private}
                read.set(); release.wait(3)
                yield {'type': 'result', 'success': True, 'final_text': private}
            return FakeSession(work)
        self.c.session_factory_override = factory
        runtime = self.c._ensure_runtime()
        worker = threading.Thread(target=lambda: replies.append(runtime.run(run_id=run_id, text='核对已存约定',
            system_prompt='只使用已授权事实', history=[], character_id='aster', generation=self.server.turn_generation)), daemon=True)
        worker.start()
        try:
            self.assertTrue(read.wait(2))
            self.assertEqual(self.c.store.get(run_id)['state'], 'running')
            if correct:
                self.server.memory.correct(original, '报告改为先给结论')
            else:
                self.server.memory.delete(original)
            self.server._memories_changed([original], deleted=not correct)
            self.assertTrue(runtime._active['cancel'].is_set())
            self.assertGreater(runtime._session.interrupted, 0)
        finally:
            release.set(); worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertEqual(replies[0].error, 'memory_changed')
        self.assertEqual(self.c.store.get(run_id)['state'], 'interrupted')
        self.assertEqual([(item['text'], item['summary']) for item in self.c.store.items(run_id)], [('', None)])
        row = next(row for row in history_rows(self.server.history) if row['turn_id'] == line_id)
        if correct:
            self.assertEqual(row['state'], 'cancelled')
            self.assertEqual(self.server.memory.text(original), '报告改为先给结论')
            self.assertEqual(self.server.memory.text(sibling), '会议使用中文')
        else:
            self.assertEqual((row['state'], row['user_text'], row['reply'], row['raw_reply']), ('cancelled', '', '', None))
            traced = self.db.execute('SELECT event,text FROM trace_events WHERE turn_id=?', (line_id,)).fetchall()
            self.assertEqual(len(traced), len(before))
            self.assertTrue(all(private not in event and text is None for event, text in traced))

    def test_server_delete_shared_memory_interrupts_sibling_reader_and_erases_delivered_text(self):
        self.assert_shared_memory_delivery_retracted(correct=False)

    def test_window_permission_revocation_deletes_only_dependent_summaries(self):
        self.source();self.reply=self.findings();result=self.pipeline.run_once()
        episode=result['episode_id']
        threads=self.server.episodes.get(episode)['threads'];threads[0]['requires']=['window_text']
        self.db.execute('UPDATE episodes SET threads=? WHERE id=?',(json.dumps(threads),episode));self.db.commit()
        self.assertFalse(self.c._permitted('episodes',self.server.episodes.get(episode)))
        self.assertEqual(self.server.episodes.delete_permissions({'window_text'}),[episode])

    def test_page_text_off_at_startup_deletes_only_page_text_summaries_and_their_facts(self):
        guess='建议改用更短的报告。'
        self.source();self.reply=self.findings(guess);chat=self.pipeline.run_once()
        self.assertEqual(chat['memories'][0]['state'],'candidate')
        self.source('看下这个网页','网页上写着先给证据。',ident='turn-page');self.reply=self.findings('网页上写着先给证据。')
        page=self.pipeline.run_once()
        threads=self.server.episodes.get(page['episode_id'])['threads']
        for thread in threads: thread['requires']=['page_text']
        self.db.execute('UPDATE episodes SET threads=? WHERE id=?',(json.dumps(threads),page['episode_id']));self.db.commit()
        # The fixture has no attention, so typed_text stays on.
        self.server.share_page_text,self.server.share_typed_text=False,True
        startup_privacy(self.server)
        self.assertIsNotNone(self.server.episodes.get(chat['episode_id']))
        self.assertEqual([f['fact_id'] for f in self.server.memory.candidates()],[chat['memories'][0]['fact_id']])
        self.assertIsNone(self.server.episodes.get(page['episode_id']))
        startup_privacy(self.server)
        self.assertEqual(len(self.server.memory.candidates()),1)
        self.source('帮我看看这份报告',guess,ident='turn-again');self.reply=self.findings(guess)
        again=self.pipeline.run_once()
        self.assertNotIn('previously_forgotten',[r['reason'] for r in again['rejected']])

    def test_quiet_usage_cap_blocks_native_session_and_retains_reason(self):
        with patch.object(self.c.semantic.usage,'admit',return_value=False):
            with self.assertRaisesRegex(ValueError,'usage_cap'):
                self.c.semantic.run('proactive_decide','返回JSON',{})
        self.assertFalse(self.sessions)
        self.assertFalse(self.c.memory_journal.list())
        self.assertEqual(self.db.execute('SELECT purpose,outcome FROM semantic_attempts').fetchall(),[('proactive_decide','usage_cap')])

    def test_meter_failure_still_closes_native_session_and_releases_slot(self):
        with patch.object(self.c.semantic.usage,'record',side_effect=ValueError('meter_unavailable')):
            with self.assertRaisesRegex(ValueError,'usage_meter_failed'):
                self.c.semantic.run('proactive_decide','返回JSON',{})
        self.assertEqual(self.sessions[0].closed,1);self.assertFalse(self.c.semantic.scheduler.slot.locked())
        self.assertEqual(self.c.memory_journal.list()[0]['state'],'failed')

    def test_pause_resume_does_not_backfill_paused_history(self):
        def tick():  # a user's turn and resume are ticks apart; Windows' 15.6 ms clock gives back-to-back calls one time
            start=time.time()
            while time.time()==start: pass
        self.server.memory.set_paused(True);self.source(ago=0);tick()
        self.server.memory.set_paused(False);tick()
        self.assertFalse(self.pipeline.sources())
        self.source(ident='after-resume',ago=0)
        self.assertEqual(len(self.pipeline.sources()),1)

    def test_generation_requires_current_journal_before_any_domain_commit(self):
        self.source();self.reply=self.findings()
        original=self.pipeline.commit
        def cleared(run,sources,findings,valid):
            self.c.memory_journal.clear()
            return original(run,sources,findings,valid)
        self.pipeline.commit=cleared
        result=self.pipeline.run_once()
        self.assertEqual(result['state'],'rejected')
        self.assertFalse(self.server.memory.active())
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM episodes').fetchone()[0],0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM agent_memory_processed').fetchone()[0],0)

    def test_shutdown_stops_a_pending_extraction_before_domain_commit(self):
        self.source();self.reply=self.findings();self.during=self.pipeline.close
        with self.assertRaisesRegex(ValueError,'semantic_cancelled'):self.pipeline.run_once()
        self.assertFalse(self.server.memory.active())

    def test_image_evidence_records_hash_but_never_pixel_payload(self):
        def factory(definitions):
            def script(session,prompt,options):
                result=yield from session.use(options,'observation_image',{})
                self.assertEqual(result['content'][0]['type'],'image')
                yield {'type':'result','success':True,'final_text':'{}'}
            return FakeSession(script)
        self.c.session_factory_override=factory
        run=self.c.semantic.run('observation_vision','读取图片',{},image=b'synthetic-pixel-private')
        detail=self.c.memory_journal.get(run['run_id'])['detail']
        self.assertIn('image_read',str(detail['trace']))
        self.assertNotIn('c3ludGhldGljLXBpeGVsLXByaXZhdGU=',str(detail))

    def test_invalid_semantic_format_gets_one_repair(self):
        for purpose, output, code, repaired in (
            ('thought', '{"draft": {}, "answer":', 'invalid_semantic_json', '{}'),
            ('observation_interpret', '{}\n{"answer": true}', 'invalid_semantic_json', '{}'),
            ('worklog_fast', '[{"answer": true}]', 'semantic_object_required', '[{"answer": true}]'),
        ):
            with self.subTest(purpose=purpose):
                def factory(definitions):
                    final_text = repaired if self.sessions else output
                    def script(session, prompt, options):
                        yield {'type':'result', 'success':True, 'final_text':final_text}
                    session = FakeSession(script); self.sessions.append(session); return session
                self.c.session_factory_override = factory
                self.sessions.clear()
                evidence = {'source': 'sample'}
                if repaired == '{}':
                    run = self.c.semantic.run(purpose, 'Return a JSON object.', evidence)
                    self.assertEqual(run['value'], {})
                else:
                    with self.assertRaisesRegex(ValueError, code):
                        self.c.semantic.run(purpose, 'Return a JSON object.', evidence)
                self.assertEqual([len(session.calls) for session in self.sessions], [1, 1])
                repair = json.loads(self.sessions[1].calls[0]['prompt'])
                self.assertEqual(repair['evidence'], evidence)
                self.assertEqual(repair['output_repair']['code'], code)


if __name__=='__main__':unittest.main()
