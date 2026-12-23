"""What an extraction may store, replace and be sent."""
from pathlib import Path
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as semantic_fixture


class MemoryAuthorityTests(unittest.TestCase):
    setUp = semantic_fixture.SemanticTests.setUp
    tearDown = semantic_fixture.SemanticTests.tearDown
    factory = semantic_fixture.SemanticTests.factory
    source = semantic_fixture.SemanticTests.source
    findings = semantic_fixture.SemanticTests.findings

    def supersede(self, old, said):
        self.source(text=said)
        self.reply = self.findings(said)
        self.reply['memories'][0].update(kind='fact', supersedes=old)
        return self.pipeline.run_once()

    def versions(self, ident):
        return self.db.execute('SELECT version, text, state FROM facts WHERE fact_id=? ORDER BY version', (ident,)).fetchall()

    def test_a_locked_fact_is_not_superseded(self):
        memory = self.server.memory
        old = memory.add('我住在上海', 'asserted_by_user', kind='fact')
        memory.set_mark(old, 'locked', True)
        result = self.supersede(old, '我搬到北京住了')
        self.assertEqual((result['memories'], [r['reason'] for r in result['rejected']]), ([], ['memory_locked']))
        self.assertEqual(self.versions(old), [(1, '我住在上海', 'active')])

    def test_an_inference_does_not_supersede_what_the_user_said(self):
        memory = self.server.memory
        old = memory.add('我住在上海', 'asserted_by_user', kind='fact')
        self.source(reply='听起来你搬到北京了')
        self.reply = self.findings('听起来你搬到北京了')
        self.reply['memories'][0].update(kind='fact', supersedes=old)
        [fact] = self.pipeline.run_once()['memories']
        self.assertNotEqual(fact['fact_id'], old)
        self.assertEqual(self.versions(old), [(1, '我住在上海', 'active')])

    def test_a_rewording_around_a_quoted_word_is_not_the_users_own_words(self):
        memory = self.server.memory
        old = memory.add('I love Python', 'asserted_by_user', kind='fact')
        self.source(text='Python again today')
        self.reply = self.findings('Python')
        self.reply['memories'][0].update(kind='fact', text='The user hates Python', supersedes=old)
        [fact] = self.pipeline.run_once()['memories']
        self.assertEqual((fact['source'], fact['state']), ('inferred_hypothesis', 'candidate'))
        self.assertNotEqual(fact['fact_id'], old)
        self.assertEqual(self.versions(old), [(1, 'I love Python', 'active')])

    def sent_existing(self):
        return self.sessions[-1].calls[-1]['prompt']

    def test_paused_observation_keeps_observed_facts_out_of_extraction(self):
        memory = self.server.memory
        memory.add('用户说过报告要先给证据', 'asserted_by_user', kind='fact')
        memory.add('屏幕上看到用户在改报告', 'observed_context', kind='fact', state='candidate')
        with patch.object(self.server, 'page_text_allowed', return_value=True):
            self.source(ident='open')
            self.reply = {'no_new_knowledge':True, 'projects':[], 'memories':[]}
            self.pipeline.run_once()
            self.assertIn('屏幕上看到用户在改报告', self.sent_existing())
            with patch.object(self.server, 'observation_paused', return_value=True):
                self.source(ident='paused')
                self.pipeline.run_once()
        self.assertIn('用户说过报告要先给证据', self.sent_existing())
        self.assertNotIn('屏幕上看到用户在改报告', self.sent_existing())

    def test_a_memory_from_an_observation_goes_when_the_kind_that_observation_needed_is_revoked(self):
        seen = {'work-0':('分页导出改用游标', ['screenshots']), 'work-1':('测试窗口里写着三项通过', ['window_text'])}
        events = [{'id':'work-'+str(i), 'at':time.time()-300+i, 'character_id':'aster', 'title':'修改导出接口',
                   'summary':seen.get('work-'+str(i), ('其他工作'+str(i),))[0],
                   'dependencies':[{'requires':seen.get('work-'+str(i), ('', ['window_text']))[1]}]} for i in range(6)]
        self.c.observations = SimpleNamespace(task_understanding_context=lambda *_:{'available':False,'segments':[],'hypotheses':[]},
            events=lambda *a, **k:events, close=lambda:None, clear=lambda:None, allowed=lambda:False)
        self.reply = {'title':'导出', 'summary':'导出改为分页', 'no_new_knowledge':False, 'projects':[],  # no project: no episode
            'memories':[{'scope':'shared', 'kind':'fact', 'text':quote, 'evidence':[{'source_id':'observation:'+ident, 'quote':quote}]}
                        for ident, (quote, _) in seen.items()]}
        self.pipeline.run_once()
        facts = {f['text']:f['evidence'] for f in self.server.memory.candidates()}
        self.assertEqual(facts['分页导出改用游标'][-2:], ['requires:screenshots', facts['分页导出改用游标'][-1]])
        self.assertTrue(facts['分页导出改用游标'][-1].startswith('agent_run:'))
        self.assertNotIn('requires:screenshots', facts['测试窗口里写着三项通过'])
        self.server.sync_privacy(['screenshots'])
        self.assertEqual([f['text'] for f in self.server.memory.candidates()], ['测试窗口里写着三项通过'])

    def test_not_to_remember_or_to_forget_is_heard_in_every_reply_language(self):
        withheld = ('这个不用记', '刚才那句别记下来', '帮我把这件事忘掉', '无需保存这段',
                    "can you forget what I said", "ok, don't remember this", "That was private, don't save it",
                    "You don't need to remember that", "please forget my address",
                    "  don't remember this password", "This is private — don't remember it", "Hi, forget my address", '你别记下来',
                    'これは覚えないで', '今の話は記録しないでください', 'さっきのことは忘れて')
        kept = ('你要特别记住我对花生过敏', '昨天，忘记带伞了', '别忘了记这个', '记得别迟到', '不要记错时间', '我忘记带钥匙了',
                "don't forget this", "Please don't forget to save the file", "I don't remember where I parked",
                'これは覚えておいて', '忘れないでね', '昨日のことを忘れてしまった')
        now = time.time()
        for i, text in enumerate(withheld + kept):
            self.server.history.record(turn_id='deny-'+str(i), source='text', character_id='aster', persona_revision='v1',
                user_text=text, reply='好', state='completed', started_at=now-8*3600+i)
        self.assertEqual([row['user'] for row in self.pipeline.sources()], list(kept))

    def test_a_name_quote_cut_from_a_refusal_does_not_name_the_user(self):
        def named(message, quote, title):
            source = {'source_id':'history:one', 'kind':'conversation', 'user':message, 'assistant':'', 'at':time.time()}
            value = {'no_new_knowledge':False, 'title':'称呼', 'summary':'用户说了称呼。', 'projects':[],
                     'memories':[{'scope':'shared', 'kind':'name', 'text':title, 'evidence':[{'source_id':'history:one', 'quote':quote}]}]}
            result = self.pipeline.validate(value, [source])
            return [item['text'] for item in result['accepted']], [item['reason'] for item in result['rejected']]
        for message, quote, title in (("don't call me Lin", 'call me Lin', 'Lin'), ('不要叫我哥哥', '叫我哥哥', '哥哥'),
                                      ('リンと呼んでほしくない', 'リンと呼んで', 'リン'), ('叫我老公来接我吧', '叫我老公', '老公')):
            self.assertEqual(named(message, quote, title), ([], ['name_not_from_user']), message)
        for message, quote, title in (('以后叫我哥哥就行了', '叫我哥哥', '哥哥'), ('Please call me Lin', 'call me Lin', 'Lin'),
                                      ('リンと呼んでください', 'リンと呼んで', 'リン')):
            self.assertEqual(named(message, quote, title), ([title], []), message)



if __name__ == '__main__': unittest.main()
