"""What the daily pass reads, keeps and leaves alone."""
import datetime
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character_agent.services.memory_pipeline import MemoryPipeline
from infra.store import open_store
from observation.blacklist import Blacklist
from observation.timeline import Timeline
from personal.episodes import Episodes
from personal.history import History
from personal.memory import Memory


class DailyPassTests(unittest.TestCase):
    """The once-a-day pass reads the previous day's ten-minute summaries and conversation and keeps a single clear mention."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / 'memory.sqlite')
        self.addCleanup(self.db.close)
        self.now = datetime.datetime(2026, 12, 17, 3, 0).timestamp()
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.server = SimpleNamespace(memory=self.memory, feed=Mock(), character='c1', resetting=False, closing=False, history_generation=0,
                                      avatar={'visible': True}, observation_paused=lambda: False,
                                      consent=SimpleNamespace(snapshot=lambda: ({'window_text': True}, 0)),
                                      episodes=Episodes(self.db, self.memory.lock),
                                      history=History(self.db, self.memory.lock, character_id='c1'),
                                      characters=SimpleNamespace(ids=lambda: ['c1', 'c2'], available=lambda cid: True))
        self.lists = Blacklist(support.deny_blacklist(Path(self.tmp.name) / 'blacklist.json'))
        self.server.timeline = Timeline(Path(self.tmp.name) / 'timeline.sqlite', self.lists, clock=lambda: self.now)
        self.addCleanup(self.server.timeline.close)
        self.calls, self.reply, self.during_run, self.run_error = [], {'no_new_knowledge': True, 'memories': []}, None, None
        def run(purpose, instructions, evidence, *, schema, valid, validate_output, character_id):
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

    def summary(self, at, title, text, app='Code'):
        """The id of a ten-minute summary of app's window, made from its text."""
        self.now = at + 600
        self.server.timeline.ingest([{**dict.fromkeys(('pid', 'window_id', 'url_host', 'target', 'keys', 'text')), 'ts': at,
                                      'kind': 'screen_text', 'app': app, 'bundle_id': 'x.' + app, 'window_title': title,
                                      'tree': {'mode': 'screen_text', 'text': text}}])
        segment = int(at // 600 * 600)
        self.assertTrue(self.server.timeline.add_summary(segment, f'# {title}\nApps: {app}\n{text}', self.server.timeline.revision))
        return f'tl-{segment}'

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

    def test_daily_pass_does_not_run_or_commit_while_character_is_hidden(self):
        first = self.summary(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.server.avatar = {'visible': False}
        self.assertIsNone(self.run_previous_day())
        self.assertEqual(self.calls, [])
        self.server.avatar = {'visible': True}
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '深夜还在写代码', 'confidence': .9,
             'evidence': [{'source_id': first, 'quote': '23 点后仍在提交代码'}]}]}
        self.during_run = lambda: setattr(self.server, 'avatar', {'visible': False})
        self.pipeline.run_day()
        self.assertEqual(len(self.calls), 1)
        self.assertFalse(self.memory.active())

    def test_turns_and_summaries_from_before_memory_was_resumed_are_not_read(self):
        self.memory.set_setting('agent_memory_since', str(self.day + 3600))
        self.summary(self.day, '暂停时', '暂停期间的工作。')
        later = self.summary(self.day + 7200, '恢复后', '恢复后的工作。')
        self.db.commit()
        self.turn('paused', '暂停期间说的话', self.day + 60)
        self.turn('resumed', '恢复后说的话', self.day + 7300)
        self.caught_up()
        self.run_previous_day()
        self.assertEqual(self.sent(), [later, 'history:resumed'])

    def test_a_forgotten_turn_is_not_read_again(self):
        self.turn('forgotten', '我住在杭州', self.day)
        self.turn('kept', '我平时用 Blender', self.day + 60)
        self.caught_up()
        self.memory.delete(self.memory.add('住在杭州', 'asserted_by_user', manual=True))
        self.run_previous_day()
        self.assertEqual(self.sent(), ['history:kept'])

    def test_a_day_whose_reply_stays_malformed_is_not_asked_again(self):
        self.summary(self.day, '深夜开发', '23 点后仍在提交代码。')
        self.db.commit()
        self.run_error = 'day_cap'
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

    def test_a_kept_fact_is_named_by_the_turn_that_first_said_it(self):
        for turn_id, at in (('first', self.day), ('again', self.day + 86400)):
            self.turn(turn_id, '我平时用 Blender', at)
            self.caught_up()
            self.reply = {'no_new_knowledge': False, 'memories': [
                {'scope': 'shared', 'kind': 'fact', 'text': '平时用 Blender',
                 'evidence': [{'source_id': f'history:{turn_id}', 'quote': '平时用 Blender'}]}]}
            self.now = at + 19 * 3600
            self.pipeline.run_day()
        [fact] = self.memory.active()
        self.assertEqual(self.memory.learned(['history:first', 'history:again'], 'c1'),
                         {'history:first': [{'id': fact['fact_id'], 'text': '平时用 Blender'}]})

    def test_a_rejected_candidate_is_not_kept_in_another_spelling_and_a_confirmed_fact_outlives_the_summary_that_repeated_it(self):
        candidate = self.memory.add('喜欢 Markdown 简洁报告', 'inferred_hypothesis', kind='preference', state='candidate')
        self.memory.reject(candidate, expected_version=1)
        confirmed = self.memory.add('喜欢简洁的报告', 'confirmed_by_user', kind='preference', manual=True)
        source = self.summary(self.day, '报告格式', '报告写简洁一些，周五前交初稿')
        self.db.commit()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': kind, 'text': text, 'evidence': [{'source_id': source, 'quote': quote}]}
            for kind, text, quote in (('preference', '  喜欢 ＭＡＲＫＤＯＷＮ   简洁报告  ', '报告写简洁一些'),
                                      ('preference', '喜欢简洁的报告', '报告写简洁一些'), ('agreement', '周五前交初稿', '周五前交初稿'))]}
        result = self.run_previous_day()
        self.assertEqual([r['reason'] for r in result['rejected']], ['previously_forgotten'])
        self.memory.delete(next(m['fact_id'] for m in result['memories'] if m['fact_id'] != confirmed))
        self.assertEqual([(f['fact_id'], f['text']) for f in self.memory.active()], [(confirmed, '喜欢简洁的报告')])

    def test_one_call_picks_the_days_episodes_from_the_summaries_and_what_came_of_a_window_goes_with_it(self):
        export = self.summary(self.day, '导出接口', '导出接口改成分页，测试通过。用户在写数据工具')
        novel = self.summary(self.day + 600, '第三章', '小说写到第三章。周末在写长篇小说', app='Secret')
        self.summary(self.day + 1200, '邮件', '回了两封邮件。')
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': text, 'evidence': [{'source_id': source, 'quote': text}]}
            for source, text in ((export, '用户在写数据工具'), (novel, '周末在写长篇小说'))],
            'episodes': [{'title': '导出接口改成分页', 'summary': '分页版通过了测试，前端还没接。', 'sources': [export, 'history:none']},
                         {'title': '没有依据', 'summary': '编的', 'sources': ['tl-1']}]}
        self.run_previous_day()
        self.assertEqual(len(self.calls), 1)
        [episode] = self.server.episodes.day(datetime.date(2026, 12, 16))
        self.assertEqual((episode['title'], episode['apps'], episode['titles'], episode['owner']),
                         ('导出接口改成分页', ['Code'], ['导出接口'], 'c1'))
        self.assertEqual({r for t in episode['threads'] for r in t['requires']}, {'window_text'})
        texts = lambda: {f['text'] for f in self.memory.active()}  # noqa: E731
        self.assertEqual(texts(), {'用户在写数据工具', '周末在写长篇小说'})
        self.memory.blacklist = self.lists
        self.lists.add('app_names', 'secret')
        self.assertEqual(texts(), {'用户在写数据工具'})
        self.lists.remove('app_names', 'secret')
        self.memory.delete_derived((), hides=lambda window: window['app'] == 'Secret')
        self.assertEqual(texts(), {'用户在写数据工具'})
        self.memory.delete_derived((), revoked={'window_text'})
        self.assertEqual(texts(), set())

    def test_a_memory_of_the_screen_in_no_episode_goes_with_all_that_was_seen(self):
        source = self.summary(self.day, '建模', '在 Blender 里建模')
        self.turn('said', '我住在杭州', self.day)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'episodes': [], 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': text, 'evidence': [{'source_id': ident, 'quote': text}]}
            for ident, text in ((source, '在 Blender 里建模'), ('history:said', '我住在杭州'))]}
        self.run_previous_day()
        self.assertEqual({f['text'] for f in self.memory.active()}, {'在 Blender 里建模', '我住在杭州'})
        self.memory.delete_derived(None)
        self.assertEqual({f['text'] for f in self.memory.active()}, {'我住在杭州'})

    def test_a_day_with_summaries_waits_for_the_end_of_a_pause(self):
        source = self.summary(self.day, '导出接口', '导出接口改成分页')
        self.reply = {'no_new_knowledge': True, 'memories': [],
                      'episodes': [{'title': '导出接口改成分页', 'summary': '做完了。', 'sources': [source]}]}
        self.server.observation_paused = lambda: True
        self.run_previous_day()
        self.assertEqual(self.calls, [])
        self.server.observation_paused = lambda: False
        self.run_previous_day()
        self.assertEqual([e['title'] for e in self.server.episodes.day(datetime.date(2026, 12, 16))], ['导出接口改成分页'])

    def test_each_character_reads_only_the_summaries_of_her_own_time(self):
        self.now = self.day - 5 * 86400
        self.memory.character_came('c1')
        earlier = [self.summary(self.day + n * 86400, '写作', '小说写到第三章') for n in (-2, -1, 0)]
        self.now = self.day + 1800
        self.memory.character_came('c2')
        hers = self.summary(self.day + 3600, '导出接口', '导出接口改成分页')
        self.now += 3600
        self.memory.character_came('c1')
        back = self.summary(self.day + 4 * 3600, '邮件', '回了两封邮件')
        sent = {}
        for character in ('c2', 'c1'):
            self.server.character = character
            for _ in range(4):
                self.run_previous_day()
            sent[character] = {s['source_id'] for call in self.calls for s in call['sources']}
            self.calls.clear()
        self.assertEqual(sent, {'c2': {hers}, 'c1': {*earlier, back}})


if __name__ == '__main__': unittest.main()
