"""Memory authority, hedge filtering and model-directed semantic reinforcement."""
import datetime as dt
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

    def test_hedge_item_is_dropped_without_losing_clean_sibling(self):
        hedge = '这不是用户偏好的证据，用户提到了 X'
        self.source(reply=hedge)
        value = self.findings()
        value['memories'].append({'scope':'shared', 'kind':'fact', 'text':hedge,
            'evidence':[{'source_id':self.pipeline.sources()[0]['source_id'], 'quote':hedge}]})
        result = self.pipeline.validate(value, self.pipeline.sources())
        self.assertEqual([item['text'] for item in result['accepted']], [value['memories'][0]['text']])
        self.assertEqual(result['rejected'][0]['reason'], 'hedge_memory_text')

    def test_authority_is_derived_from_evidence_not_model_assertion(self):
        self.source()
        value = self.findings()
        observed = {'source_id':'observation:one', 'kind':'authorized_observation',
                    'content':{'summary':'报告项目正在核对来源'}}
        value['projects'][0]['evidence'] = [observed['source_id']]
        value['memories'] = [{'scope':'shared', 'kind':'fact', 'text':'报告项目正在核对来源',
            'evidence':[{'source_id':observed['source_id'], 'quote':'报告项目正在核对来源'}]}]
        result = self.pipeline.validate(value, [observed])
        self.assertEqual(result['rejected'], [])
        self.assertEqual(result['accepted'][0]['source'], 'observed_context')
        self.assertEqual(result['accepted'][0]['state'], 'candidate')
        self.assertEqual(result['projects'][0]['evidence'], [observed['source_id']])
        value = self.findings()
        result = self.pipeline.validate(value, self.pipeline.sources())
        self.assertEqual(result['accepted'][0]['source'], 'asserted_by_user')
        value['memories'][0].update(text='用户偏好更短的报告')
        result = self.pipeline.validate(value, self.pipeline.sources())
        self.assertEqual(result['accepted'][0]['source'], 'inferred_hypothesis')

    def test_same_as_reinforces_and_promotes_only_after_three_distinct_days(self):
        memory = self.server.memory
        ident = memory.add('用户偏好简短回答', 'inferred_hypothesis', kind='preference', state='candidate')
        base = 1793448000
        for index, offset in enumerate((0, 0, 86400, 172800)):
            text = '用户喜欢简短的回答'
            self.server.history.record(turn_id='sighting-'+str(index), source='text', character_id='aster',
                persona_revision='v1', user_text='整理报告工作', reply=text, state='completed', started_at=base+offset)
            self.reply = self.findings(text)
            self.reply['memories'][0].update(same_as=ident, confidence=.9)
            result = self.pipeline.run_once()
            self.assertEqual(result['memories'][0]['fact_id'], ident)
            self.assertEqual(result['memories'][0]['state'], 'active' if index == 3 else 'candidate')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts').fetchone()[0], 1)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM fact_sightings WHERE fact_id=?', (ident,)).fetchone()[0], 4)
        self.assertEqual(memory.active()[0]['text'], '用户偏好简短回答')
        other = memory.add('报告工作需要核对来源', 'asserted_by_user', kind='fact')
        retired = memory.add('退役的简短回答约定', 'inferred_hypothesis', kind='preference', state='candidate')
        memory.reject(retired, expected_version=1)
        for index, same_as in enumerate(('unknown-id', other, retired, ['invalid-id'])):
            text = '新的报告约定'+str(index)
            self.source(reply=text, ident='fallback-'+str(index))
            self.reply = self.findings(text)
            self.reply['memories'][0]['same_as'] = same_as
            result = self.pipeline.run_once()
            self.assertNotIn(result['memories'][0]['fact_id'], (ident, other, retired))
            self.assertEqual(result['memories'][0]['state'], 'candidate')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts').fetchone()[0], 7)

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

    def test_paused_observation_keeps_observed_facts_out_of_the_daily_pass(self):
        memory = self.server.memory
        memory.add('用户说过报告要先给证据', 'asserted_by_user', kind='fact')
        memory.add('屏幕上看到用户在改报告', 'observed_context', kind='fact')
        self.pipeline.clock = lambda: dt.datetime(2026, 12, 17, 12, 0).timestamp()
        self.source(ago=time.time() - dt.datetime(2026, 12, 16, 10, 0).timestamp())
        last = self.db.execute('SELECT MAX(id) FROM history_turns').fetchone()[0]
        memory.set_setting('agent_memory_history_cursor', str(last))
        self.reply = {'no_new_knowledge':True, 'memories':[]}
        with patch.object(self.server, 'page_text_allowed', return_value=True), \
                patch.object(self.server, 'observation_paused', return_value=True):
            self.pipeline.run_day()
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
                    'これは覚えないで', '今の話は記録しないでください', 'さっきのことは忘れて')
        kept = ('别忘了记这个', '记得别迟到', '不要记错时间', '要不要记一下', '我忘记带钥匙了',
                "don't forget this", "Please don't forget to save the file", "I don't remember where I parked",
                'これは覚えておいて', '忘れないでね', '昨日のことを忘れてしまった')
        now = time.time()
        for i, text in enumerate(withheld + kept):
            self.server.history.record(turn_id='deny-'+str(i), source='text', character_id='aster', persona_revision='v1',
                user_text=text, reply='好', state='completed', started_at=now-8*3600+i)
        self.assertEqual([row['user'] for row in self.pipeline.sources()], list(kept))

    def test_a_refusal_after_spaces_a_dash_or_a_greeting_is_heard(self):
        withheld = ("  don't remember this password", "This is private — don't remember it", "That's private - don't save it",
                    "Hi, forget my address", "OK — forget what I said about my job", "Notes:\nDon't store this",
                    '  别记这个', '这是隐私——不要记下来', '对了，忘掉我的地址',
                    '  これは覚えないで', '秘密です——記録しないで')
        kept = ("I don't remember where I parked", "Hi, don't forget the meeting", "Sorry, I forgot my keys",
                '昨天，忘记带伞了', '我忘掉了那件事的细节', '忘れないでね')
        now = time.time()
        for i, text in enumerate(withheld + kept):
            self.server.history.record(turn_id='clause-'+str(i), source='text', character_id='aster', persona_revision='v1',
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

    def test_another_word_ending_in_bie_is_not_a_request_not_to_remember(self):
        withheld = ('别记这个', '这个别记了', '你别记下来')
        kept = ('你要特别记住我对花生过敏', '分别记录两次的结果', '我特别记得那天')
        now = time.time()
        for i, text in enumerate(withheld + kept):
            self.server.history.record(turn_id='bie-'+str(i), source='text', character_id='aster', persona_revision='v1',
                user_text=text, reply='好', state='completed', started_at=now-8*3600+i)
        self.assertEqual([row['user'] for row in self.pipeline.sources()], list(kept))

    def test_unclear_kinship_and_negated_titles_do_not_name_the_user(self):
        from character_agent.services.memory_pipeline import called_as, names_self
        # 叫我妈 can mean "call my mom"; a whole kinship title such as 哥哥 or 老公 cannot.
        for text in ('叫我妈来', '叫我妈', '叫我哥来一下', '叫我爸接电话', '叫我老公来接我', '叫我哥哥过来', 'call me your friend'):
            self.assertIsNone(called_as(text), text)
        for text, title in (('叫我小林就行', '小林'), ('以后叫我阿林吧', '阿林'), ('call me Lin', 'Lin'), ('リンと呼んでください', 'リン'),
                            ('叫我哥哥', '哥哥'), ('以后叫我姐姐吧', '姐姐'), ('叫我老公', '老公'), ('叫我老妈就行', '老妈'), ('叫我阿姨', '阿姨'),
                            ('call me Daddy', 'Daddy'), ('お兄ちゃんと呼んで', 'お兄ちゃん'), ('ママって呼んで', 'ママ')):
            self.assertEqual(called_as(text), title, text)
        for quote, title in (('别叫我小林', '小林'), ('不要再叫我小林了', '小林'), ('我不是小林', '小林'), ('我是你爸爸', '你爸爸'),
                             ('我是你爸爸', '爸爸'), ("don't call me Lin", 'Lin'), ('Never call me Lin', 'Lin'), ("I'm not Lin", 'Lin'),
                             ('リンと呼ばないで', 'リン'), ('リンと呼んでほしくない', 'リン'), ('私はリンではありません', 'リン'),
                             ('叫我妈来', '妈'), ('叫我哥哥过来', '哥哥'), ('叫我老公来接我吧', '老公'), ('call me your friend', 'your friend')):
            self.assertFalse(names_self(quote, title), quote)
        for quote, title in (('叫我小林就行', '小林'), ('我是小林', '小林'), ('call me Lin', 'Lin'), ("I'm Lin", 'Lin'),
                             ('リンって呼んで', 'リン'), ('私はリンです', 'リン'), ('以后叫我哥哥就行了', '哥哥'), ('叫我老婆', '老婆'),
                             ('call me Dad', 'Dad'), ('パパと呼んで', 'パパ'), ('お兄ちゃんって呼んで', 'お兄ちゃん')):
            self.assertTrue(names_self(quote, title), quote)
        # In the whole message the quote was cut from: a longer name, or a negation a word or two before.
        for quote, title, message in (('My name is Chris', 'Chris', 'My name is Christopher'),
                                      ('call me Lin', 'Lin', 'Please do not ever call me Lin'),
                                      ('call me Lin', 'Lin', "Don't ever again call me Lin"),
                                      ('叫我小林', '小林', '不要老是叫我小林')):
            self.assertFalse(names_self(quote, title, message), message)
        for quote, title, message in (('My name is Chris', 'Chris', 'My name is Chris.'),
                                      ('call me Lin', 'Lin', 'Please call me Lin, not Linda'),
                                      ('call me Lin', 'Lin', 'I never said so, but call me Lin'),
                                      ('叫我Lin', 'Lin', '以后叫我Lin吧')):
            self.assertTrue(names_self(quote, title, message), message)


if __name__ == '__main__': unittest.main()
