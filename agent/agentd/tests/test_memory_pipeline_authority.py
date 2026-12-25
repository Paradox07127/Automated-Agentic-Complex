"""What an extraction may store, replace and be sent."""
import json
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import lock_fact
import test_character_agent_semantic as semantic_fixture


class MemoryAuthorityTests(unittest.TestCase):
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory
    source = semantic_fixture.SemanticTests.source
    findings = semantic_fixture.SemanticTests.findings
    daily = semantic_fixture.SemanticTests.daily

    def extracted(self, old, quote, text=None, said=None, reply=''):
        """What the daily pass keeps of a line whose memory replaces old with quote (or text)."""
        self.source(text=said or quote, reply=reply)
        self.pipeline.run_once()
        self.db.execute('UPDATE facts SET recorded_at=recorded_at-3600')  # known before the line was said
        return self.daily(('history:turn-one', quote, {'kind': 'fact', 'text': text or quote, 'supersedes': old}))

    def versions(self, ident):
        return self.db.execute('SELECT version, text, state FROM facts WHERE fact_id=? ORDER BY version', (ident,)).fetchall()

    def test_a_locked_fact_is_not_superseded(self):
        memory = self.server.memory
        old = memory.add('我住在上海', 'asserted_by_user', kind='fact')
        lock_fact(memory, old)
        result = self.extracted(old, '我搬到北京住了')
        self.assertEqual((result['memories'], [r['reason'] for r in result['rejected']]), ([], ['memory_locked']))
        self.assertEqual(self.versions(old), [(1, '我住在上海', 'active')])

    def test_an_inference_does_not_supersede_what_the_user_said(self):
        memory = self.server.memory
        old = memory.add('我住在上海', 'asserted_by_user', kind='fact')
        [fact] = self.extracted(old, '听起来你搬到北京了', said='今天好忙', reply='听起来你搬到北京了')['memories']
        self.assertNotEqual(fact['fact_id'], old)
        self.assertEqual(self.versions(old), [(1, '我住在上海', 'active')])

    def test_a_rewording_around_a_quoted_word_is_not_the_users_own_words(self):
        memory = self.server.memory
        old = memory.add('I love Python', 'asserted_by_user', kind='fact')
        [fact] = self.extracted(old, 'Python', text='The user hates Python', said='Python again today')['memories']
        self.assertEqual(fact['source'], 'inferred_hypothesis')
        self.assertNotEqual(fact['fact_id'], old)
        self.assertEqual(self.versions(old), [(1, 'I love Python', 'active')])

    def sent_existing(self):
        return self.sessions[-1].calls[-1]['prompt']

    def test_paused_observation_keeps_observed_facts_out_of_extraction(self):
        memory = self.server.memory
        memory.add('用户说过报告要先给证据', 'asserted_by_user', kind='fact')
        memory.add('屏幕上看到用户在改报告', 'observed_context', kind='fact', evidence=['requires:window_text'])
        self.server.share_screen_text = True
        self.source(ident='open')
        self.pipeline.run_once()
        self.daily()
        self.assertIn('屏幕上看到用户在改报告', self.sent_existing())
        with patch.object(self.server, 'observation_paused', return_value=True):
            self.daily()
        self.assertIn('用户说过报告要先给证据', self.sent_existing())
        self.assertNotIn('屏幕上看到用户在改报告', self.sent_existing())

    def test_the_model_reads_a_wish_not_to_remember_beside_what_it_is_about(self):
        said = ["Don't save the file yet. I moved to Berlin last month.", 'My old address is 5 Elm Street.', "Please don't remember that.",
                '忘掉旧方案，周五交付分页导出', '保存しないで。明るいテーマが好き']
        for i, text in enumerate(said):
            self.source(text=text, ident=f'turn-{i}')
        self.assertEqual([row['user'] for row in self.pipeline.sources()], said)
        self.daily()
        self.assertEqual([row['user'] for row in json.loads(self.sent_existing())['evidence']['sources']], said)

    def test_a_name_needs_the_users_own_words_with_the_title_in_them(self):
        source = {'source_id':'history:one', 'kind':'conversation', 'user':'以后叫我阿林就行了', 'assistant':'好的，小林', 'at':time.time()}
        for quote, title, reasons in (('叫我阿林', '阿林', []), ('叫我阿林', '小林', ['name_not_from_user']),
                                      ('好的，小林', '小林', ['name_not_from_user'])):
            result = self.pipeline.validate_day({'no_new_knowledge':False, 'memories':[
                {'scope':'shared', 'kind':'name', 'text':title, 'evidence':[{'source_id':'history:one', 'quote':quote}]}]}, [source])
            self.assertEqual([item['reason'] for item in result['rejected']], reasons, (quote, title))
