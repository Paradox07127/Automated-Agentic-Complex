"""Memory authority, hedge filtering and model-directed semantic reinforcement."""
import datetime as dt
from pathlib import Path
import sys
import time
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


if __name__ == '__main__': unittest.main()
