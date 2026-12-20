"""Candidate decisions, independent sightings and actual prompt-use receipts."""
import datetime
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api.memory import MemoryMixin
from character_agent.services.knowledge import KnowledgeService
from character_agent.services.memory_pipeline import MemoryPipeline
from infra.store import open_store
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory
from route_registry import REGISTRY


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
        handler.json = Mock()
        handler.route_match = route.path.fullmatch(path)
        handler._memory_post(body={'expected_version':0})
        self.assertEqual(handler.json.call_args.args, (409, {'error':'version_conflict', 'current_version':1}))
        self.assertEqual(len(self.memory.candidates()), 1)
        handler._memory_post(body={'expected_version':1})
        self.assertEqual(handler.json.call_args.args, (200, {'rejected':True}))
        self.assertFalse(self.memory.candidates())
        with self.assertRaises(KeyError): self.memory.confirm(fact['fact_id'])
        self.assertFalse(self.extract('again', text='  喜欢 ＭＡＲＫＤＯＷＮ   简洁报告  ')['memories'])
        self.assertEqual(self.db.execute("SELECT state FROM facts WHERE fact_id=?", (fact['fact_id'],)).fetchone()[0], 'rejected')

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
                                      avatar={'visible': True},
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
                                     knowledge=lambda **_: SimpleNamespace(sanitize=lambda item, part: item), jobs=None, observations=None)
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

    def test_a_pending_turn_of_today_does_not_hold_yesterday(self):
        self.turn('yesterday', '我平时用 Blender', self.day)
        self.caught_up()
        self.turn('today', '今天说的话', datetime.datetime(2026, 12, 17, 4, 30).timestamp())
        self.run_previous_day()
        self.assertEqual(len(self.calls), 1, 'yesterday waits only for its own sources')
        self.assertEqual(self.sent(), ['history:yesterday'])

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


if __name__ == '__main__': unittest.main()
