"""What the daily pass reads, keeps and leaves alone."""
import datetime
import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support
from character_agent.services.jobs import JobStore
from character_agent.services.memory_pipeline import MemoryPipeline
from character_agent.services.semantic import SemanticScheduler
from daemon.start_storage import remember_goals_and_candidates
from infra.localtime import day_span
from infra.store import open_store
from observation.blacklist import Blacklist
from observation.summary import FAILURES, Summarizer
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
        self.server = SimpleNamespace(memory=self.memory, feed=Mock(), character='c1', closing=False,
                                      avatar={'visible': True}, observation_paused=lambda: False, summarizer=None,
                                      consent=SimpleNamespace(snapshot=lambda: ({'window_text': True}, 0)), kept_allowed=lambda requires: True,
                                      episodes=Episodes(self.db),
                                      history=History(self.db, character_id='c1'),
                                      characters=SimpleNamespace(ids=lambda: ['c1', 'c2'], available=lambda cid: True))
        self.lists = Blacklist(Path(self.tmp.name) / 'blacklist.json')
        support.open_timeline(self, Path(self.tmp.name) / 'timeline.sqlite', self.lists, self.server, clock=lambda: self.now)
        self.calls, self.reply, self.during_run, self.run_error = [], {'no_new_knowledge': True, 'memories': []}, None, None
        queue = SemanticScheduler()
        def run(purpose, instructions, evidence, *, schema, valid, validate_output, character_id, item):
            queue.acquire(purpose, valid)
            queue.release(purpose)
            self.calls.append(evidence)
            if self.run_error: raise ValueError(self.run_error)
            if self.during_run: self.during_run()
            validate_output(self.reply)
            return {'run_id': f'day-run-{len(self.calls)}', 'value': self.reply,
                    'evidence': []}
        controller = SimpleNamespace(server=self.server, semantic=SimpleNamespace(run=run, chars=lambda most: most), _permitted=lambda source, row=None: True,
                                     knowledge=lambda **_: SimpleNamespace(sanitize=lambda item, complete: item), jobs=None, observations=None,
                                     store=SimpleNamespace(keep_detail=Mock(), redacted_sources=[]))
        self.pipeline = MemoryPipeline(controller, clock=lambda: self.now)
        self.day = datetime.datetime(2026, 12, 16, 10, 0).timestamp()

    def summary(self, at, title, text, app='Code'):
        """The id of a ten-minute summary of app's window, made from its text."""
        self.now = at + 600
        self.server.timeline.ingest([{**dict.fromkeys(('pid', 'window_id', 'url_host', 'target', 'keys', 'text')), 'ts': at,
                                      'kind': 'screen_text', 'app': app, 'bundle_id': 'x.' + app, 'window_title': title,
                                      'tree': {'mode': 'window_text', 'text': text}}])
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

    def test_a_task_asked_for_before_memory_was_resumed_is_no_source(self):
        self.memory.set_setting('agent_memory_since', str(self.day + 3600))
        asked = {'state': 'succeeded', 'title': '私下的事', 'result': {}, 'verified': True, 'updated_at': self.day + 7300}
        payload = {'own_words': True, 'user_request': '私下的事', 'character_id': self.server.character, 'added': [
            {'run_id': None, 'at': self.day + 7200, 'said': '用蓝色'}]}
        jobs = [{**asked, 'job_id': name, 'run_id': name, 'created_at': at, 'payload': payload}
                for name, at in (('before', self.day), ('after', self.day + 7000))]
        store = SimpleNamespace(list=lambda **_: jobs, results_since=lambda since: jobs)
        self.server.characters.entries = lambda: []
        with patch.object(self.pipeline.controller, 'jobs', SimpleNamespace(store=store), create=True):
            self.assertEqual({s['source_id']: s['task'] for s in self.pipeline.day_sources(day_span(datetime.date(2026, 12, 16)), 10**6, 'c1')},
                             {'job:before': '', 'job:after': '私下的事'})
            self.assertEqual([s['source_id'] for s in self.pipeline.candidates()], ['job:after'])

    def test_another_character_coming_while_a_day_is_read_leaves_it_to_the_one_who_was_there(self):
        self.turn('said', '叫我林', self.day)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'name', 'text': '林', 'evidence': [{'source_id': 'history:said', 'quote': '叫我林'}]}]}
        self.during_run = lambda: setattr(self.server, 'character', 'c2')
        self.assertEqual(self.run_previous_day()['state'], 'committed')
        self.assertEqual(self.memory.title(), '林')
        self.assertEqual(list(json.loads(self.memory.setting('agent_memory_day_cursor'))), ['c1'])

    def test_a_day_that_waits_for_the_model_is_not_sent_once_one_of_its_turns_is_deleted(self):
        self.turn('said', '我住在杭州', self.day)
        self.caught_up()
        run = self.pipeline.controller.semantic.run

        def deleted_first(*args, **options):
            self.db.execute("INSERT INTO agent_memory_processed VALUES ('history:said','forgotten')")
            return run(*args, **options)
        self.pipeline.controller.semantic.run = deleted_first
        with self.assertRaisesRegex(ValueError, 'semantic_cancelled'):
            self.run_previous_day()
        self.assertEqual(self.calls, [])

    def test_a_day_that_waits_for_the_model_is_not_sent_once_the_user_pauses_or_switches_off_what_it_holds(self):
        changes = {'paused': {'observation_paused': lambda: True}, 'switched off': {'kept_allowed': lambda requires: not requires}}
        for held in ('a summary', 'a known fact', 'chat alone'):
            for name, change in changes.items():
                with self.subTest(held=held, change=name):
                    self.setUp()
                    if held == 'a summary':
                        self.summary(self.day, '写作', '小说写到第三章')
                    elif held == 'a known fact':
                        self.memory.add('写长篇小说', 'observed_context', evidence=['requires:window_text'])
                    self.turn('said', '我住在杭州', self.day)
                    self.caught_up()
                    asked, run = [], self.pipeline.controller.semantic.run

                    def changed_first(*args, **options):
                        asked.append(args[0])
                        with patch.multiple(self.server, **change):
                            return run(*args, **options)
                    self.pipeline.controller.semantic.run = changed_first
                    if held == 'chat alone':
                        self.run_previous_day()
                    else:
                        with self.assertRaisesRegex(ValueError, 'semantic_cancelled'):
                            self.run_previous_day()
                    self.assertEqual((len(asked), len(self.calls)), (1, int(held == 'chat alone')))

    def test_a_forgotten_turn_is_not_read_again(self):
        self.turn('forgotten', '我住在杭州', self.day)
        self.turn('kept', '我平时用 Blender', self.day + 60)
        self.caught_up()
        self.memory.delete(self.memory.add('住在杭州', 'asserted_by_user'))
        self.run_previous_day()
        self.assertEqual(self.sent(), ['history:kept'])

    def test_one_of_two_memories_of_an_episode_goes_alone_and_no_later_day_brings_it_back(self):
        source = self.summary(self.day, '写作', '在写长篇小说，用 Blender 做封面')
        self.turn('said', '我住在杭州，养了一只猫', self.day)
        self.caught_up()
        memories = [{'scope': 'shared', 'kind': 'fact', 'text': text, 'evidence': [{'source_id': ident, 'quote': quote}]}
                    for text, ident, quote in (('写长篇小说', source, '在写长篇小说'), ('用 Blender', source, '用 Blender 做封面'),
                                               ('住在杭州', 'history:said', '我住在杭州'), ('养猫', 'history:said', '养了一只猫'))]
        self.reply = {'no_new_knowledge': False, 'memories': memories,
                      'episodes': [{'title': '写小说', 'summary': '写了一章。', 'sources': [source]}]}
        self.run_previous_day()
        facts = {f['text']: f for f in self.memory.active()}
        self.assertEqual([ref for ref in facts['养猫']['evidence'] if ref.startswith('quote:')], ['quote:2026-12-16:养了一只猫'])
        self.memory.delete(facts['写长篇小说']['fact_id'])
        self.memory.delete(facts['住在杭州']['fact_id'])
        left = [('用 Blender', facts['用 Blender']['evidence']), ('养猫', facts['养猫']['evidence'])]
        self.assertEqual([(f['text'], f['evidence']) for f in self.memory.active()], left)
        self.assertEqual([(e['title'], e['apps']) for e in self.server.episodes.day(datetime.date(2026, 12, 16))], [('写小说', ['Code'])])
        self.assertEqual([t['user_text'] for t in self.server.history.page()[0]], ['我住在杭州，养了一只猫'])
        self.db.execute("DELETE FROM agent_memory_processed WHERE source_id LIKE 'day:%'")
        self.db.commit()
        self.memory.set_setting('agent_memory_day_cursor', None)
        self.calls.clear()
        self.run_previous_day()
        self.assertEqual(self.calls, [])  # what they were read from is not read again
        self.assertEqual([(f['text'], f['evidence']) for f in self.memory.active()], left)

    def test_a_conversation_deleted_while_its_day_is_written_down_leaves_no_words(self):
        history = self.server.history
        topic = history.conversations.create()['id']
        history.record(turn_id='gone', source='text', character_id='c1', persona_revision=1, user_text='我喜欢去松湖徒步', reply='好的',
                       state='completed', started_at=self.day, conversation_id=topic)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '喜欢徒步', 'confidence': .9,
             'evidence': [{'source_id': 'history:gone', 'quote': '我喜欢去松湖徒步'}]}]}
        commit = self.pipeline.commit

        def deleted_first(*args, **kwargs):
            history.conversations.delete(topic, {'expected_version': history.conversations.get(topic)['revision']})
            return commit(*args, **kwargs)
        with patch.object(self.pipeline, 'commit', deleted_first):
            result = self.run_previous_day()
        self.assertEqual((self.memory.active(), result.get('reason')), ([], 'memory_sources_changed'))

    def test_a_memory_loses_the_words_of_a_turn_whose_conversation_is_deleted_and_no_others(self):
        history = self.server.history
        topics = {}
        for turn_id, text, at in (('first', '我住在杭州', self.day - 86400), ('second', '我养了一只猫', self.day)):
            topics[turn_id] = history.conversations.create()['id']
            history.record(turn_id=turn_id, source='text', character_id='c1', persona_revision=1, user_text=text, reply='好的',
                           state='completed', started_at=at, conversation_id=topics[turn_id])
        self.caught_up()
        item = lambda text, turn_id, quote, **more: {'scope': 'shared', 'kind': 'fact', 'text': text,  # noqa: E731
                                                     'evidence': [{'source_id': 'history:' + turn_id, 'quote': quote}], **more}
        self.pipeline.validate_day = lambda value, sources: {'projects': [], 'rejected': [], 'noop': False, 'episodes': [], 'accepted': [
            {**item, 'source': 'inferred_hypothesis'} for item in value['memories'] if item['evidence'][0]['source_id'] in {s['source_id'] for s in sources}]}
        self.reply = {'memories': [item('住在杭州', 'first', '我住在杭州')]}
        self.now = datetime.datetime(2026, 12, 16, 5, 0).timestamp()
        self.pipeline.run_day()
        [home] = self.memory.active()
        self.reply = {'memories': [item('住在杭州', 'second', '我养了一只猫', same_as=home['fact_id']), item('养猫', 'second', '我养了一只猫')]}
        self.run_previous_day()
        quotes = lambda: {f['text']: [r for r in f['evidence'] if r.startswith('quote:')] for f in self.memory.active()}  # noqa: E731
        self.assertEqual(quotes(), {'住在杭州': ['quote:2026-12-15:我住在杭州'], '养猫': ['quote:2026-12-16:我养了一只猫']})
        delete = lambda ident: history.conversations.delete(ident, {'expected_version': history.conversations.get(ident)['revision']})  # noqa: E731
        delete(topics['second'])
        self.assertEqual(quotes(), {'住在杭州': ['quote:2026-12-15:我住在杭州'], '养猫': ['quote:2026-12-16:']})
        delete(topics['first'])
        self.assertEqual(quotes(), {'住在杭州': ['quote:2026-12-15:'], '养猫': ['quote:2026-12-16:']})

    def test_a_memory_loses_the_words_of_a_chat_stored_without_turn_ids_when_it_is_deleted(self):
        history = self.server.history
        topic = history.conversations.create()['id']
        history.record(turn_id=None, source='text', character_id='c1', persona_revision=1, user_text='我住在杭州', reply='好的',
                       state='completed', started_at=self.day, conversation_id=topic)
        self.caught_up()
        [ident] = self.db.execute('SELECT id FROM history_turns').fetchone()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '住在杭州', 'evidence': [{'source_id': f'history:{ident}', 'quote': '我住在杭州'}]}]}
        self.run_previous_day()
        quotes = lambda: [ref for fact in self.memory.active() for ref in fact['evidence'] if ref.startswith('quote:')]  # noqa: E731
        self.assertEqual(quotes(), ['quote:2026-12-16:我住在杭州'])
        history.conversations.delete(topic, {'expected_version': history.conversations.get(topic)['revision']})
        self.assertEqual(quotes(), ['quote:2026-12-16:'])

    def job(self, request, at, *words, conversation_id=None, **payload):
        """The id of a task of hers: what the user asked for at `at` and (when, their words, the chat turn that heard them) added to it."""
        store = self.pipeline.controller.jobs.store
        self.now = at
        ident = store.submit('周报', {'character_id': 'c1', 'user_request': request, 'instruction': '写周报', **payload},
                             conversation_id=conversation_id)['job_id']
        for self.now, said, heard in words:
            store.add(ident, store.get(ident)['run_id'], said, '', heard)
        return ident

    def test_what_the_user_wrote_at_a_task_is_read_on_the_day_they_wrote_it_and_what_the_chat_has_is_not_read_twice(self):
        self.pipeline.controller.jobs = SimpleNamespace(store=JobStore(self.memory, lambda: self.now))
        typed = self.job('写本周周报', self.day - 86400, (self.day, '别用列表，写成一段', None), (self.day + 60, '再短一点', None),
                         (self.day + 90, '聊天里说的', 'turn-1'), own_words=True)
        asked = self.job('整理下载文件夹', self.day, own_words=True)
        self.job('聊天里派的', self.day, source_run_id='turn-2')
        self.job('提醒里写的', self.day)
        self.job('跟别人说的', self.day, own_words=True, character_id='c2')
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '写周报时写成一段话，不用列表', 'evidence': [{'source_id': 'job:' + typed, 'quote': '别用列表，写成一段'}]}]}
        self.run_previous_day()
        self.run_previous_day()
        self.assertEqual([[(s['source_id'], s['task'], s['user']) for s in call['sources']] for call in self.calls],
                         [[('job:' + typed, '周报', '写本周周报')], [('job:' + asked, '周报', '整理下载文件夹'), ('job:' + typed, '周报', '别用列表，写成一段\n再短一点')]])
        [fact] = self.memory.active()
        self.assertEqual([ref for ref in fact['evidence'] if ref.startswith('quote:')], ['quote:2026-12-16:别用列表，写成一段'])
        self.memory.delete(fact['fact_id'])
        self.db.execute("DELETE FROM agent_memory_processed WHERE source_id LIKE 'day:%'")
        self.db.commit()
        self.memory.set_setting('agent_memory_day_cursor', None)
        self.run_previous_day()
        self.assertNotIn('job:' + typed, self.sent())  # the user deleted what was read from it

    def test_of_two_names_the_one_said_last_stays_wherever_it_was_said(self):
        name = lambda text, source, quote: {'scope': 'shared', 'kind': 'name', 'text': text, 'evidence': [{'source_id': source, 'quote': quote}]}  # noqa: E731
        for last, added in (('Susan', ('叫我 Susan', '再短一点')), ('Anna', ('再短一点', '写成一段'))):
            with self.subTest(last):
                self.setUp()
                self.pipeline.controller.jobs = SimpleNamespace(store=JobStore(self.memory, lambda: self.now))
                ident = self.job('写周报，叫我 Bob', self.day + 20, (self.day + 250, added[0], None), (self.day + 260, added[1], None), own_words=True)
                self.turn('chat', '叫我 Anna', self.day + 180)
                self.caught_up()
                self.reply = {'no_new_knowledge': False, 'memories': [
                    name('Bob', 'job:' + ident, '叫我 Bob'), name('Anna', 'history:chat', '叫我 Anna'),
                    *([name('Susan', 'job:' + ident, '叫我 Susan')] if last == 'Susan' else [])]}
                self.run_previous_day()
                self.assertEqual(self.memory.name()[1], last)
                self.assertEqual({'words' in s for s in self.pipeline.controller.store.keep_detail.call_args.args[1]['sources']}, {False})
                self.assertEqual(self.memory.name()[3], self.day + (250 if last == 'Susan' else 180))

    def test_a_memory_loses_the_words_of_a_task_that_goes_with_its_conversation(self):
        self.pipeline.controller.jobs = SimpleNamespace(store=JobStore(self.memory, lambda: self.now))
        conversations = self.server.history.conversations
        topic = conversations.create()['id']
        ident = self.job('写本周周报', self.day - 86400, (self.day, '别用列表', None), conversation_id=topic, source_run_id='turn-1')
        self.db.execute("UPDATE personal_jobs SET state='succeeded'")
        self.db.commit()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '周报不用列表', 'evidence': [{'source_id': 'job:' + ident, 'quote': '别用列表'}]}]}
        self.run_previous_day()
        conversations.delete(topic, {'expected_version': conversations.get(topic)['revision']})
        [fact] = self.memory.active()
        self.assertEqual([ref for ref in fact['evidence'] if ref.startswith('quote:')], ['quote:2026-12-16:'])

    def test_an_edit_while_the_day_is_read_does_not_stop_it(self):
        other = self.memory.add('喜欢绿茶', 'asserted_by_user')
        self.turn('said', '我平时用 Blender', self.day)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '平时用 Blender', 'evidence': [{'source_id': 'history:said', 'quote': '平时用 Blender'}]}]}
        self.during_run = lambda: self.memory.correct(other, '喜欢红茶')
        self.run_previous_day()
        self.assertEqual({f['text'] for f in self.memory.active()}, {'喜欢红茶', '平时用 Blender'})

    def test_words_the_user_takes_back_while_the_day_is_read_are_not_kept(self):
        self.turn('said', '我住在杭州', self.day)
        self.caught_up()
        told = self.memory.add('住在杭州', 'asserted_by_user')
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'fact', 'text': '家在杭州', 'evidence': [{'source_id': 'history:said', 'quote': '我住在杭州'}]}]}
        self.during_run = lambda: self.memory.delete(told)
        self.assertEqual(self.run_previous_day()['reason'], 'memory_sources_changed')
        self.assertEqual(self.memory.active(), [])

    def test_memories_an_earlier_version_kept_waiting_are_remembered_at_the_next_start(self):
        ident = self.memory.add('可能喜欢爵士乐', 'inferred_hypothesis')
        self.db.execute("UPDATE facts SET state='candidate'")
        self.db.commit()
        self.assertEqual(self.memory.active(), [])
        remember_goals_and_candidates(self.memory)
        self.assertEqual([(f['fact_id'], f['source']) for f in self.memory.active()], [(ident, 'inferred_hypothesis')])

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
        newer = self.memory.add('喜欢深色主题', 'asserted_by_user', kind='preference')
        self.turn('old', '我喜欢浅色主题', self.day)
        self.caught_up()
        self.reply = {'no_new_knowledge': False, 'memories': [
            {'scope': 'shared', 'kind': 'preference', 'text': '喜欢浅色主题', 'confidence': .9, 'supersedes': newer,
             'evidence': [{'source_id': 'history:old', 'quote': '喜欢浅色主题'}]}]}
        result = self.run_previous_day()
        self.assertEqual([f['text'] for f in self.memory.active()], ['喜欢深色主题'])
        self.assertEqual([r['reason'] for r in result['rejected']], ['stale_supersede'])

    def test_what_was_only_seen_later_does_not_outdate_what_the_user_says_in_between(self):
        self.now = self.day
        coffee, running = (self.memory.add(text, 'asserted_by_user', kind='preference') for text in ('我爱喝咖啡', '我爱跑步'))
        self.turn('again', '我爱跑步', self.day + 60)
        self.turn('tea', '我改喝茶了', self.day + 3600)
        self.turn('swim', '我改游泳了', self.day + 3660)
        seen = {'source_id': self.summary(self.day + 7200, '购物', '咖啡豆和跑鞋'), 'quote': '咖啡豆和跑鞋'}
        self.caught_up()
        said = lambda turn_id, text: {'source_id': f'history:{turn_id}', 'quote': text}  # noqa: E731
        item = lambda text, *evidence, **more: {'scope': 'shared', 'kind': 'preference', 'text': text, 'evidence': evidence, **more}  # noqa: E731
        self.reply = {'no_new_knowledge': False, 'memories': [json.loads(json.dumps(row)) for row in (
            item('爱喝咖啡', seen, same_as=coffee), item('我爱跑步', said('again', '我爱跑步'), seen, same_as=running),
            item('我改喝茶了', said('tea', '我改喝茶了'), supersedes=coffee), item('我改游泳了', said('swim', '我改游泳了'), supersedes=running))]}
        result = self.run_previous_day()
        self.assertEqual(result['rejected'], [])
        self.assertCountEqual([f['text'] for f in self.memory.active()], ['我改喝茶了', '我改游泳了'])

    def test_days_read_late_keep_the_order_the_user_said_things_in(self):
        said = lambda turn_id, kind, text, **more: {'no_new_knowledge': False, 'memories': [  # noqa: E731
            {'scope': 'shared', 'kind': kind, 'text': text, 'evidence': [{'source_id': f'history:{turn_id}', 'quote': text}], **more}]}
        self.turn('lyon', '我住在里昂', self.day - 86400)
        self.turn('nice', '我住在尼斯', self.day)
        self.reply = said('lyon', 'fact', '我住在里昂')
        self.run_previous_day()
        self.reply = said('nice', 'fact', '我住在尼斯', supersedes=self.memory.active()[0]['fact_id'])
        self.run_previous_day()
        self.assertEqual([f['text'] for f in self.memory.active()], ['我住在尼斯'])
        # An edit in the profile is newer than what was said before it, whenever the day of that is read.
        self.turn('dana', '叫我小达', self.day + 86400)
        self.turn('morgan', '叫我阿摩', self.day + 2 * 86400)
        self.now = self.day + 86400 + 19 * 3600
        self.reply = said('dana', 'name', '小达', evidence=[{'source_id': 'history:dana', 'quote': '叫我小达'}])
        self.pipeline.run_day()
        self.now = self.day + 2 * 86400 + 18 * 3600
        self.memory.correct(self.memory.name()[0], '莱利')
        self.now += 3600
        self.reply = said('morgan', 'name', '阿摩', evidence=[{'source_id': 'history:morgan', 'quote': '叫我阿摩'}])
        self.pipeline.run_day()
        self.assertEqual((len(self.calls), self.memory.title()), (4, '莱利'))

    def test_a_day_whose_only_turn_is_too_long_for_the_window_is_read_with_the_users_words_first(self):
        self.pipeline.controller.semantic.chars = lambda most: 1000
        for turn_id, text, reply, at in (('table', '我住在里昂，做一张表', '| 一行 |' * 500, self.day - 2 * 86400),
                                         ('log', '我住在里昂' + '\n"' * 3000, '好的', self.day - 86400), ('pasted', '我住在里昂。' * 500, '好的', self.day)):
            self.server.history.record(turn_id=turn_id, source='text', character_id='c1', persona_revision=1, user_text=text, reply=reply,
                                       state='completed', started_at=at)
            self.run_previous_day()
            [source] = self.calls[-1]['sources']
            self.assertEqual(source['source_id'], f'history:{turn_id}')
            self.assertTrue(source['user'].startswith('我住在里昂'))

    def test_a_day_waits_for_its_last_summary_unless_none_will_come(self):
        s = self.server
        s.privacy_config = s.usage = None
        s.character_agent = SimpleNamespace(semantic=SimpleNamespace(away=lambda purpose, item: 'network'),
                                            observations=SimpleNamespace(pictured=lambda since: set()))
        s.summarizer = Summarizer(s)
        s.clock = lambda: self.now
        self.summary(self.day, '目录', '起草了目录')
        late = int(self.day + 13 * 3600 + 3000)  # 23:50
        self.now = late + 540
        s.timeline.ingest([{**dict.fromkeys(('pid', 'window_id', 'url_host', 'target', 'keys', 'text')), 'ts': self.now,
                            'kind': 'screen_text', 'app': 'Code', 'bundle_id': 'x.Code', 'window_title': '目录',
                            'tree': {'mode': 'window_text', 'text': '决定用 SQLite'}}])
        self.assertIsNone(self.run_previous_day())
        self.assertEqual(self.calls, [])
        s.summarizer.failures[late] = FAILURES - 1
        self.assertIsNone(self.run_previous_day())
        s.summarizer.failures[late] = FAILURES
        self.run_previous_day()
        self.assertEqual(self.sent(), [f'tl-{int(self.day)}'])

    def test_a_message_answered_with_the_next_one_is_a_source_of_its_own(self):
        midnight = day_span(datetime.date(2026, 12, 16))[0]
        for turn_id, text, at, state in (('first', '我会弹羽管键琴', midnight - 5, 'failed'), ('stopped', '算了', self.day, 'cancelled')):
            self.server.history.record(turn_id=turn_id, source='text', character_id='c1', persona_revision=1, user_text=text, reply='',
                                       state=state, started_at=at)
        self.server.history.record(turn_id='second', source='text', character_id='c1', persona_revision=1, user_text='接下来练什么？',
                                   reply='练音阶', state='completed', started_at=midnight + 5, took_up='first')
        self.run_previous_day()
        self.assertEqual([(s['source_id'], s['user']) for s in self.calls[-1]['sources']],
                         [('history:first', '我会弹羽管键琴'), ('history:second', '接下来练什么？')])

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

    def test_a_deleted_memory_is_not_kept_in_another_spelling_and_a_confirmed_fact_outlives_the_summary_that_repeated_it(self):
        self.memory.delete(self.memory.add('喜欢 Markdown 简洁报告', 'inferred_hypothesis', kind='preference'))
        confirmed = self.memory.add('喜欢简洁的报告', 'confirmed_by_user', kind='preference')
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
                         ('导出接口改成分页', ['Code'], [['Code', 'x.Code', None, '导出接口', False]], 'c1'))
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

    def test_an_episode_goes_with_the_program_id_of_a_window_it_was_made_from(self):
        source = self.summary(self.day, '导出接口', '导出接口改成分页')
        self.reply = {'no_new_knowledge': False, 'memories': [],
                      'episodes': [{'title': '导出接口', 'summary': '分页版通过了测试', 'sources': [source]}]}
        self.run_previous_day()
        episodes = self.server.episodes
        episodes.blacklist = self.lists
        [episode] = episodes.search('分页', character_id='c1')
        self.lists.add('bundle_ids', 'x.Code')
        self.assertEqual(episodes.search('分页', character_id='c1'), [])
        self.assertEqual(episodes.delete_matching(lambda window: window['bundle_id'] == 'x.Code'), [episode['id']])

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
