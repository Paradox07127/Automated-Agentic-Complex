"""Candidate decisions, independent sightings and actual prompt-use receipts."""
import datetime
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api.memory import MemoryMixin
from character_agent.services.knowledge import KnowledgeService
from character_agent.services.memory_pipeline import MemoryPipeline, called_as
from infra.store import open_store
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from route_registry import REGISTRY
import test_character_agent_runtime as runtime_fixture


class CandidateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'memory.sqlite')
        self.addCleanup(self.db.close)
        self.now = 1793700000
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.server = SimpleNamespace(memory=self.memory, feed=Mock())
        self.pipeline = MemoryPipeline(SimpleNamespace(server=self.server), clock=lambda: self.now)

    def extract(self, ident, confidence=.9, text='喜欢简洁的报告'):
        sources = [{'source_id':ident, 'version':'v1', 'kind':'conversation', 'at':self.now,
                    'user':'可以把报告写简洁一些吗？', 'assistant':'', 'requires':[]}]
        value = {'no_new_knowledge':False, 'title':'报告格式', 'summary':'讨论报告长度',
                 'projects':[{'subject':'报告', 'goal':'调整长度', 'evidence':[ident]}],
                 'memories':[{'scope':'shared', 'kind':'preference', 'text':text, 'confidence':confidence,
                              'evidence':[{'source_id':ident, 'quote':sources[0]['user']}]}]}
        findings = self.pipeline.validate(value, sources)
        run = {'run_id':ident, 'value':value, 'journal':SimpleNamespace(commit_extraction=lambda *_:'committed')}
        return self.pipeline.commit(run, sources, findings, lambda:True)

    def test_reject_route_blocks_normalized_reproposal(self):
        [fact] = self.extract('first', text='喜欢 Markdown 简洁报告')['memories']
        path = '/memory/facts/' + fact['fact_id'] + '/reject'
        route = next((r for r in REGISTRY if r.method == 'POST' and not isinstance(r.path, str)
                      and r.path.fullmatch(path)), None)
        self.assertIsNotNone(route, 'candidate rejection needs a registered write route')
        handler = MemoryMixin()
        handler.server = self.server
        handler.path = path
        handler._json = Mock()
        handler._memory_post(route.path.fullmatch(path), {'expected_version':0})
        self.assertEqual(handler._json.call_args.args, (409, {'error':'version_conflict', 'current_version':1}))
        self.assertEqual(len(self.memory.candidates()), 1)
        handler._memory_post(route.path.fullmatch(path), {'expected_version':1})
        self.assertEqual(handler._json.call_args.args, (200, {'rejected':True}))
        self.assertFalse(self.memory.candidates())
        with self.assertRaises(KeyError): self.memory.confirm(fact['fact_id'])
        self.assertFalse(self.extract('again', text='  喜欢 ＭＡＲＫＤＯＷＮ   简洁报告  ')['memories'])
        self.assertEqual(self.db.execute("SELECT state FROM facts WHERE fact_id=?", (fact['fact_id'],)).fetchone()[0], 'rejected')

    def test_three_high_confidence_days_auto_activate_without_user_provenance(self):
        self.extract('day-one')
        self.assertFalse(self.memory.active())
        self.now += 86400
        self.extract('day-two')
        self.assertFalse(self.memory.active())
        self.now += 86400
        self.extract('day-three')
        [fact] = self.memory.active()
        self.assertEqual(fact['source'], 'inferred_hypothesis')
        self.assertFalse(self.memory.candidates())
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM fact_sightings').fetchone()[0], 3)
        found = KnowledgeService(memory=self.memory, permitted=lambda source, row: True).call(
            'knowledge_search', {'query':'简洁的报告', 'sources':['memory']})['items']
        self.assertEqual([(r['id'], r['authority']) for r in found], [(fact['fact_id'], 'inferred_hypothesis')])

    def test_deleting_a_batch_fact_keeps_a_confirmed_fact_the_batch_only_reinforced(self):
        confirmed = self.memory.add('喜欢简洁的报告', 'confirmed_by_user', kind='preference', manual=True)
        sources = [{'source_id':'batch', 'version':'v1', 'kind':'conversation', 'at':self.now,
                    'user':'可以把报告写简洁一些吗？周五前交初稿', 'assistant':'', 'requires':[]}]
        value = {'no_new_knowledge':False, 'title':'报告格式', 'summary':'讨论报告长度',
                 'projects':[{'subject':'报告', 'goal':'调整长度', 'evidence':['batch']}],
                 'memories':[{'scope':'shared', 'kind':'preference', 'text':'喜欢简洁的报告', 'confidence':.9,
                              'evidence':[{'source_id':'batch', 'quote':'可以把报告写简洁一些吗？'}]},
                             {'scope':'shared', 'kind':'agreement', 'text':'周五前交初稿', 'confidence':.9,
                              'evidence':[{'source_id':'batch', 'quote':'周五前交初稿'}]}]}
        run = {'run_id':'batch', 'value':value, 'journal':SimpleNamespace(commit_extraction=lambda *_:'committed')}
        commits = self.pipeline.commit(run, sources, self.pipeline.validate(value, sources), lambda:True)['memories']
        other = next(m['fact_id'] for m in commits if m['fact_id'] != confirmed)
        self.memory.delete(other)
        self.assertEqual(self.db.execute("SELECT state,text FROM facts WHERE fact_id=? ORDER BY version DESC",
                                         (confirmed,)).fetchone(), ('active', '喜欢简洁的报告'))

    def test_same_day_and_low_confidence_do_not_count_as_three_days(self):
        self.extract('one')
        self.extract('two')
        self.extract('three')
        self.now += 86400
        self.extract('low', confidence=.79)
        self.now += 86400
        self.extract('missing', confidence=None)
        self.assertFalse(self.memory.active())
        self.now += 86400
        self.extract('second-day', confidence=.8)
        self.assertFalse(self.memory.active())
        self.now += 86400
        self.extract('third-day', confidence=.8)
        self.assertEqual(len(self.memory.active()), 1)


class PromptUseTests(unittest.TestCase):
    setUp = runtime_fixture.RuntimeTests.setUp
    tearDown = runtime_fixture.RuntimeTests.tearDown
    knowledge = runtime_fixture.RuntimeTests.knowledge
    factory = runtime_fixture.RuntimeTests.factory
    make_runtime = runtime_fixture.RuntimeTests.make_runtime
    run_agent = runtime_fixture.RuntimeTests.run_agent

    def test_confirm_retrieves_and_prompt_records_each_use_once_even_on_failure(self):
        ident = self.memory.add('报告先列证据', 'inferred_hypothesis', kind='preference', state='candidate')
        self.assertFalse(self.knowledge().call('personal_profile', {})['items'])
        handler = MemoryMixin()
        handler.server = SimpleNamespace(memory=self.memory, feed=Mock())
        handler.path = '/memory/facts/' + ident + '/confirm'
        handler._json = Mock()
        route = next(r for r in REGISTRY if '/memory/facts/:fact_id/confirm' in r.templates)
        handler._memory_post(route.path.fullmatch(handler.path), {'expected_version':1})
        self.assertEqual(handler._json.call_args.args, (200, {'version':2}))
        for run in ('answer', 'failed-answer'):
            knowledge = self.knowledge()
            profile = knowledge.call('personal_profile', {})
            self.assertEqual(profile['items'][0]['id'], ident)
            # Looking at a fact is not yet a model prompt.
            before = self.db.execute('SELECT COUNT(*) FROM fact_uses').fetchone()[0]
            def script(session, prompt, options):
                self.assertIn('报告先列证据', prompt)
                self.assertEqual(self.db.execute('SELECT COUNT(*) FROM fact_uses').fetchone()[0], before+1)
                yield from session.use(options, 'knowledge_read', {'source':'memory', 'id':ident})
                yield {'type':'result', 'success':run == 'answer', 'final_text':'收到'}
            self.script = script
            answer = self.run_agent(run, context=json.dumps(profile, ensure_ascii=False), knowledge_service=knowledge)
            if run == 'answer': self.assertIsNone(answer.error)
            else: self.assertIsNotNone(answer.error)
            self.assertEqual(self.db.execute('SELECT fact_id,version,line_id,mode FROM fact_uses WHERE line_id=?', (run,)).fetchall(),
                             [(ident, 2, run, 'injected')])


class DailyPassTests(unittest.TestCase):
    """The once-a-day pass reads the previous day's episodes and conversation and keeps a single clear mention."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'memory.sqlite')
        self.addCleanup(self.db.close)
        self.now = datetime.datetime(2026, 12, 17, 3, 0).timestamp()
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.server = SimpleNamespace(memory=self.memory, feed=Mock(), character='c1', resetting=False, closing=False, history_generation=0,
                                      episodes=Episodes(self.db, self.memory.lock),
                                      history=History(self.db, self.memory.lock, character_id='c1'),
                                      characters=SimpleNamespace(ids=lambda: ['c1', 'c2'], available=lambda cid: True))
        self.calls, self.reply, self.during_run, self.run_error = [], {'no_new_knowledge': True, 'memories': []}, None, None
        def run(purpose, instructions, evidence, *, valid, validate_output, character_id):
            self.calls.append(evidence)
            if self.run_error: raise ValueError(self.run_error)
            if self.during_run: self.during_run()
            validate_output(self.reply)
            return {'run_id': f'day-run-{len(self.calls)}', 'value': self.reply,
                    'journal': SimpleNamespace(commit_extraction=lambda *_: 'committed', record=Mock(), outcome=Mock(), finish=Mock())}
        controller = SimpleNamespace(server=self.server, semantic=SimpleNamespace(run=run), _permitted=lambda source, row=None: True,
                                     knowledge=lambda **_: SimpleNamespace(sanitize=lambda item, part: item), jobs=None)
        self.pipeline = MemoryPipeline(controller, clock=lambda: self.now)
        self.day = datetime.datetime(2026, 12, 16, 10, 0).timestamp()

    def episode(self, at, title, description, owner='c1'):
        values = (at, at + 600, title, description, '[]', '[]', '[]', '[]', at, '[]', 0, 'unknown', '[]', '[]', 3, None, 0, owner)
        return self.db.execute('INSERT INTO episodes(start,end,title,description,threads,open_questions,apps,hosts,created_at,titles,typed,'
                               'presence,user_actions,agent_actions,version,run_id,edited,owner) VALUES(' + ','.join('?' * 18) + ')', values).lastrowid

    def turn(self, turn_id, text, at, character_id='c1'):
        self.server.history.record(turn_id=turn_id, source='text', character_id=character_id, persona_revision=1,
                                   user_text=text, reply='好的', state='completed', started_at=at)
        self.db.commit()

    def caught_up(self):
        """The batch pass has read every turn so far."""
        last = self.db.execute('SELECT MAX(id) FROM history_turns').fetchone()[0]
        self.memory.set_setting('agent_memory_history_cursor', str(last))

    def run_previous_day(self):
        self.now = datetime.datetime(2026, 12, 17, 5, 0).timestamp()
        return self.pipeline.run_day()

    def sent(self):
        return [s['source_id'] for s in self.calls[-1]['sources']]

    def test_previous_day_is_read_whole_and_a_single_mention_is_active_at_once(self):
        day = datetime.datetime(2026, 12, 16, 10, 0).timestamp()
        known = self.memory.add('用户叫小林', 'asserted_by_user', manual=True)
        first = self.episode(day, '主页设计反馈', '用户说主页不能把一堆按钮丢在桌面上，功能环不做。')
        second = self.episode(day + 3600, '表情映射', '统计本机舞蹈用到的表情。')
        self.episode(datetime.datetime(2026, 12, 17, 1, 0).timestamp(), '次日', '不属于前一天。')
        self.server.history.record(turn_id='t1', source='text', character_id='c1', persona_revision=1,
                                   user_text='我平时用 Blender 做渲染检查', reply='好的', state='completed', started_at=day + 7200)
        self.db.commit()
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '不喜欢主页上堆按钮', 'confidence': .9,
             'evidence': [{'source_id': f'episode:{first}', 'quote': '主页不能把一堆按钮丢在桌面上'}]},
            {'scope': 'shared', 'kind': 'fact', 'text': '平时用 Blender 做渲染检查', 'confidence': .9,
             'evidence': [{'source_id': 'history:t1', 'quote': '平时用 Blender 做渲染检查'}]}]}

        # Before 04:00 the previous day is not due yet, and the day before it has nothing.
        self.assertIsNone(self.pipeline.run_day())
        self.assertFalse(self.calls)

        self.now = datetime.datetime(2026, 12, 17, 5, 0).timestamp()
        self.pipeline.run_day()
        [evidence] = self.calls
        self.assertEqual({s['source_id'] for s in evidence['sources']}, {f'episode:{first}', f'episode:{second}', 'history:t1'})
        self.assertIn(known, [f['fact_id'] for f in evidence['existing']])
        stored = {f['text']: f for f in self.memory.active()}
        self.assertEqual(stored['不喜欢主页上堆按钮']['source'], 'observed_context')
        self.assertEqual(stored['平时用 Blender 做渲染检查']['source'], 'asserted_by_user')
        self.assertFalse(self.memory.candidates())

        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 1, 'a day is read once')

        # Forgetting the episode takes what was learned from it.
        self.memory.delete_derived([first])
        self.assertNotIn('不喜欢主页上堆按钮', [f['text'] for f in self.memory.active()])

    def test_a_candidate_the_day_confirms_becomes_active(self):
        candidate = self.memory.add('深夜还在写代码', 'observed_context', kind='fact', state='candidate')
        first = self.episode(datetime.datetime(2026, 12, 16, 23, 30).timestamp(), '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '深夜还在写代码', 'confidence': .9, 'same_as': candidate,
             'evidence': [{'source_id': f'episode:{first}', 'quote': '23 点后仍在提交代码'}]}]}
        self.now = datetime.datetime(2026, 12, 17, 5, 0).timestamp()
        self.pipeline.run_day()
        self.assertEqual([f['fact_id'] for f in self.memory.active()], [candidate])

    def test_memory_pipeline_does_not_run_while_character_is_hidden(self):
        self.server.avatar = {'visible': False}
        self.episode(datetime.datetime(2026, 12, 16, 23, 30).timestamp(), '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.now = datetime.datetime(2026, 12, 17, 5, 0).timestamp()
        self.assertIsNone(self.pipeline.run_once())
        self.pipeline.tick(self.now + 200)
        self.assertEqual(self.calls, [])
        self.assertFalse(self.pipeline.running)

    def test_daily_pass_does_not_run_or_commit_while_character_is_hidden(self):
        first = self.episode(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.server.avatar = {'visible': False}
        self.assertIsNone(self.run_previous_day())
        self.assertEqual(self.calls, [])
        self.server.avatar = {'visible': True}
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '深夜还在写代码', 'confidence': .9,
             'evidence': [{'source_id': f'episode:{first}', 'quote': '23 点后仍在提交代码'}]}]}
        self.during_run = lambda: setattr(self.server, 'avatar', {'visible': False})
        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(self.memory.active())

    def test_each_character_reads_the_day_once_and_episode_evidence_names_the_day(self):
        first = self.episode(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '深夜还在写代码', 'confidence': .9,
             'evidence': [{'source_id': f'episode:{first}', 'quote': '23 点后仍在提交代码'}]}]}
        self.run_previous_day()
        [fact] = self.memory.active()
        self.assertIn(f'episode:{first}@2026-12-16', fact['evidence'])
        self.server.character = 'c2'
        self.turn('t2', '我平时用 Blender 做渲染检查', self.day + 60, 'c2')
        self.caught_up()
        self.reply = {'no_new_knowledge': True, 'memories': []}
        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.sent(), ['history:t2'])

    def test_a_day_missed_while_the_app_was_off_is_read_on_the_next_day(self):
        self.turn('t1', '我平时用 Blender', self.day)
        self.caught_up()
        self.now = datetime.datetime(2026, 12, 18, 5, 0).timestamp()  # the app was off all of 12-17
        self.pipeline.run_day()
        self.assertEqual([(evidence['day'], [s['source_id'] for s in evidence['sources']]) for evidence in self.calls],
                         [('2026-12-16', ['history:t1'])])
        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 1)

    def test_missed_days_are_read_oldest_first_one_per_pass_and_only_a_week_back(self):
        for n in (1, 2, 8):
            self.turn(f'back{n}', f'{n} 天前说的话', self.day - n * 86400)
        self.caught_up()
        self.now = datetime.datetime(2026, 12, 17, 5, 0).timestamp()
        for _ in range(4): self.pipeline.run_day()
        self.assertEqual([evidence['day'] for evidence in self.calls], ['2026-12-14', '2026-12-15'])

    def test_turns_and_episodes_from_before_memory_was_resumed_are_not_read(self):
        self.memory.set_setting('agent_memory_since', str(self.day + 3600))
        self.episode(self.day, '暂停时', '暂停期间的工作。')
        later = self.episode(self.day + 7200, '恢复后', '恢复后的工作。')
        self.db.commit()
        self.turn('paused', '暂停期间说的话', self.day + 60)
        self.turn('resumed', '恢复后说的话', self.day + 7300)
        self.caught_up()
        self.run_previous_day()
        self.assertEqual(self.sent(), [f'episode:{later}', 'history:resumed'])

    def test_a_forgotten_turn_is_not_read_again(self):
        self.turn('forgotten', '我住在杭州', self.day)
        self.turn('kept', '我平时用 Blender', self.day + 60)
        self.caught_up()
        self.memory.delete(self.memory.add('住在杭州', 'asserted_by_user', manual=True))
        self.run_previous_day()
        self.assertEqual(self.sent(), ['history:kept'])

    def test_another_characters_episodes_and_candidates_are_not_read(self):
        mine = self.episode(self.day, '我的', '和 c1 一起。')
        self.episode(self.day + 60, '别人的', '和 c2 一起。', owner='c2')
        with self.memory.lock:
            self.memory._insert('theirs', 1, 'agreement', '和 c2 的约定', 'observed_context', '[]', None,
                                state='candidate', owner='c2', by='pipeline')
        self.db.commit()
        shared = self.memory.add('深夜还在写代码', 'observed_context', kind='fact', state='candidate')
        self.run_previous_day()
        self.assertEqual(self.sent(), [f'episode:{mine}'])
        self.assertEqual([f['fact_id'] for f in self.calls[-1]['existing']], [shared])

    def test_the_day_waits_until_the_batch_pass_has_read_every_turn(self):
        self.episode(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.turn('pending', '我平时用 Blender', self.day + 60)
        self.assertIsNone(self.run_previous_day())
        self.assertEqual(self.calls, [])
        self.caught_up()
        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 1)

    def test_a_pending_turn_of_today_does_not_hold_yesterday(self):
        self.turn('yesterday', '我平时用 Blender', self.day)
        self.caught_up()
        self.turn('today', '今天说的话', datetime.datetime(2026, 12, 17, 4, 30).timestamp())
        self.run_previous_day()
        self.assertEqual(len(self.calls), 1, 'yesterday waits only for its own sources')
        self.assertEqual(self.sent(), ['history:yesterday'])

    def test_a_long_day_sends_at_most_a_hundred_sources(self):
        for i in range(105): self.turn(f't{i}', f'第{i}句话', self.day + i)
        self.caught_up()
        self.run_previous_day()
        self.assertEqual(self.sent(), [f'history:t{i}' for i in range(100)])

    def test_an_oversized_source_does_not_hide_the_rest_of_the_day(self):
        self.turn('huge', '长' * 70000, self.day)
        self.turn('short', '我平时用 Blender', self.day + 60)
        self.caught_up()
        self.run_previous_day()
        self.assertEqual(self.sent(), ['history:short'])

    def test_the_newest_hundred_memories_are_sent(self):
        ids = [self.memory.add(f'记忆{i}', 'asserted_by_user', manual=True) for i in range(150)]
        self.episode(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.run_previous_day()
        self.assertEqual([f['fact_id'] for f in self.calls[-1]['existing']], ids[50:])

    def test_a_day_whose_reply_stays_malformed_is_not_asked_again(self):
        self.episode(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.run_error = 'semantic_busy'
        with self.assertRaises(ValueError): self.run_previous_day()
        self.assertFalse(self.db.execute("SELECT 1 FROM agent_memory_processed WHERE source_id LIKE 'day:%'").fetchall())
        self.run_error = 'invalid_semantic_json'
        self.pipeline.run_day()
        [(version,)] = self.db.execute("SELECT version FROM agent_memory_processed WHERE source_id LIKE 'day:%'").fetchall()
        self.assertTrue(version.startswith('quarantined:'))
        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 2)

    def test_a_day_does_not_replace_a_fact_stated_after_it(self):
        newer = self.memory.add('喜欢深色主题', 'asserted_by_user', kind='preference', manual=True)
        self.turn('old', '我喜欢浅色主题', self.day)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '喜欢浅色主题', 'confidence': .9, 'supersedes': newer,
             'evidence': [{'source_id': 'history:old', 'quote': '喜欢浅色主题'}]}]}
        result = self.run_previous_day()
        self.assertEqual([f['text'] for f in self.memory.active()], ['喜欢深色主题'])
        self.assertEqual([r['reason'] for r in result['rejected']], ['stale_supersede'])

    def test_the_users_own_words_confirm_an_observed_candidate(self):
        candidate = self.memory.add('喜欢胶囊形按钮', 'observed_context', kind='preference', state='candidate')
        self.turn('t1', '我喜欢胶囊形按钮', self.day)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '喜欢胶囊形按钮', 'confidence': .9, 'same_as': candidate,
             'evidence': [{'source_id': 'history:t1', 'quote': '喜欢胶囊形按钮'}]}]}
        self.run_previous_day()
        [fact] = self.memory.active()
        self.assertEqual((fact['fact_id'], fact['source']), (candidate, 'asserted_by_user'))
        profile = KnowledgeService(memory=self.memory, permitted=lambda source, row: True).call('personal_profile', {})['items']
        self.assertIn(candidate, [item['id'] for item in profile])


class NameTests(unittest.TestCase):
    """How the user asks to be called, and which name a new title replaces."""
    setUp = CandidateTests.setUp

    def name(self, ident, title, at):
        sources = [{'source_id':ident, 'version':'v1', 'kind':'conversation', 'at':at, 'user':f'叫我{title}', 'assistant':'', 'requires':[]}]
        value = {'no_new_knowledge':False, 'title':'称呼', 'summary':'用户说怎么称呼',
                 'projects':[{'subject':'称呼', 'goal':'改称呼', 'evidence':[ident]}],
                 'memories':[{'scope':'shared', 'kind':'name', 'text':title, 'confidence':.9,
                              'evidence':[{'source_id':ident, 'quote':f'叫我{title}'}]}]}
        run = {'run_id':ident, 'value':value, 'journal':SimpleNamespace(commit_extraction=lambda *_:'committed')}
        return self.pipeline.commit(run, sources, self.pipeline.validate(value, sources), lambda:True)

    def test_requests_that_are_not_titles_give_no_name(self):
        for text in ('call me a taxi', 'Call me at noon', 'call me maybe', '叫我明早六点起床', '叫我七点'):
            self.assertIsNone(called_as(text), text)
        self.assertEqual(called_as('call me Lin please'), 'Lin')
        self.assertEqual(called_as('call me Lin'), 'Lin')
        self.assertEqual(called_as('叫我小林'), '小林')
        self.assertEqual(called_as('叫我明明'), '明明')
        self.assertIsNone(called_as('叫我晚上十点睡觉'))

    def test_a_new_title_replaces_the_name_in_use(self):
        older = self.memory.add('小林', 'confirmed_by_user', kind='name', manual=True)
        self.now += 60
        newer = self.memory.add('小王', 'confirmed_by_user', kind='name', manual=True)
        self.pipeline.heard('叫我小周', 'line-1')
        states = lambda ident: self.db.execute('SELECT state FROM facts WHERE fact_id=? ORDER BY version', (ident,)).fetchall()
        self.assertEqual(states(older), [('active',)])
        self.assertEqual(states(newer), [('corrected',), ('active',)])
        self.assertEqual(self.memory.title(), '小周')

    def test_a_name_said_later_replaces_one_committed_late(self):
        said = self.now
        self.now += 100
        self.name('first', '小林', said)
        self.assertEqual(self.memory.title(), '小林')
        self.name('second', '小周', said + 50)
        self.assertEqual(self.memory.title(), '小周')


if __name__ == '__main__': unittest.main()
