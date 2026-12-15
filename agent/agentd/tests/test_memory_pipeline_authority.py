"""Memory authority, hedge filtering and model-directed semantic reinforcement."""
import json
from pathlib import Path
import sys
import unittest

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
            'authority':'asserted_by_user', 'evidence':[{'source_id':observed['source_id'], 'quote':'报告项目正在核对来源'}]}]
        result = self.pipeline.validate(value, [observed])
        self.assertEqual(result['rejected'], [])
        self.assertEqual(result['accepted'][0]['source'], 'observed_context')
        self.assertEqual(result['accepted'][0]['state'], 'candidate')
        self.assertEqual(result['projects'][0]['evidence'], [observed['source_id']])
        value = self.findings()
        value['memories'][0]['authority'] = 'inferred_hypothesis'
        result = self.pipeline.validate(value, self.pipeline.sources())
        self.assertEqual(result['accepted'][0]['source'], 'asserted_by_user')
        value['memories'][0].update(text='用户偏好更短的报告', authority='asserted_by_user')
        result = self.pipeline.validate(value, self.pipeline.sources())
        self.assertEqual(result['accepted'][0]['source'], 'inferred_hypothesis')

    def test_a_batch_with_no_project_and_no_valid_memory_indexes_no_summary(self):
        self.source()
        self.reply = {**self.findings(), 'projects': []}
        self.reply['memories'][0]['evidence'][0]['quote'] = '不在来源里的引用'
        result = self.pipeline.run_once()
        self.assertEqual(result['rejected'][0]['reason'], 'unsupported_memory_quote')
        self.assertIsNone(result['episode_id'])
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM episodes').fetchone()[0], 0)
        self.assertFalse(self.pipeline.sources())

    def test_an_observed_batch_with_no_project_keeps_its_memory_and_indexes_no_summary(self):
        self.source()
        sources = self.pipeline.sources
        self.pipeline.sources = lambda: [{**item, 'requires': ['window_text']} for item in sources()]
        self.reply = {**self.findings(), 'projects': []}
        result = self.pipeline.run_once()
        self.assertIsNone(result['episode_id'])
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM episodes').fetchone()[0], 0)
        [fact] = result['memories']
        evidence = json.loads(self.db.execute('SELECT evidence FROM facts WHERE fact_id=?', (fact['fact_id'],)).fetchone()[0])
        self.assertFalse([ref for ref in evidence if ref.startswith('episode:')])

    def test_observed_habit_is_accepted_as_an_observed_candidate(self):
        self.source()
        value = self.findings()
        observed = {'source_id':'observation:habit', 'kind':'authorized_observation',
                    'content':{'summary':'晚上 11 点后还在写代码'}}
        value['projects'][0]['evidence'] = [observed['source_id']]
        value['memories'] = [{'scope':'shared', 'kind':'preference', 'text':'晚上 11 点后还在写代码', 'authority':'observed_context',
            'evidence':[{'source_id':observed['source_id'], 'quote':'晚上 11 点后还在写代码'}]}]
        result = self.pipeline.validate(value, [observed])
        self.assertEqual(result['rejected'], [])
        self.assertEqual((result['accepted'][0]['source'], result['accepted'][0]['state']), ('observed_context', 'candidate'))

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

    def test_locked_fact_is_left_alone_by_consolidation(self):
        memory = self.server.memory
        ident = memory.add('用户偏好简短回答', 'inferred_hypothesis', kind='preference', state='candidate')
        memory.set_mark(ident, 'locked', True)
        before = self.db.execute('SELECT evidence, reinforcement FROM facts WHERE fact_id=?', (ident,)).fetchone()
        self.source(reply='用户喜欢简短的回答')
        self.reply = self.findings('用户喜欢简短的回答')
        self.reply['memories'][0].update(same_as=ident, confidence=.9)
        result = self.pipeline.run_once()
        self.assertEqual(result['memories'], [])
        self.assertEqual([r['reason'] for r in result['rejected']], ['memory_locked'])
        self.assertEqual(self.db.execute('SELECT evidence, reinforcement FROM facts WHERE fact_id=?', (ident,)).fetchone(), before)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM fact_sightings WHERE fact_id=?', (ident,)).fetchone()[0], 0)
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts').fetchone()[0], 1)

    def supersede(self, old, said):
        self.source(text=said)
        self.reply = self.findings(said)
        self.reply['memories'][0].update(kind='fact', supersedes=old)
        return self.pipeline.run_once()

    def versions(self, ident):
        return self.db.execute('SELECT version, text, state FROM facts WHERE fact_id=? ORDER BY version', (ident,)).fetchall()

    def test_a_change_of_mind_makes_the_old_fact_a_past_version_that_is_no_longer_retrieved(self):
        memory = self.server.memory
        old = memory.add('我住在上海', 'asserted_by_user', kind='fact', evidence=['history:earlier'])
        [fact] = self.supersede(old, '我搬到北京住了')['memories']
        self.assertEqual((fact['fact_id'], fact['version'], fact['state']), (old, 2, 'active'))
        self.assertEqual(self.versions(old), [(1, '我住在上海', 'corrected'), (2, '我搬到北京住了', 'active')])
        self.assertEqual(json.loads(self.db.execute("SELECT evidence FROM facts WHERE fact_id=? AND version=1", (old,)).fetchone()[0]),
                         ['history:earlier'])
        found = self.c.knowledge().call('knowledge_search', {'query': '我住在上海还是北京', 'sources': ['memory']})['items']
        self.assertEqual([(r['id'], r['text']) for r in found], [(old, '我搬到北京住了')])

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

    def test_consolidation_writes_its_versions_as_pipeline(self):
        self.source(reply='用户喜欢简短的回答')
        self.reply = self.findings('用户喜欢简短的回答')
        [written] = self.pipeline.run_once()['memories']
        self.assertEqual([v['by'] for v in self.server.memory.versions(written['fact_id'])], ['pipeline'])

    def test_similar_ranks_only_live_facts_of_same_kind_and_limits_results(self):
        memory = self.server.memory
        far = memory.add('报告需要保留来源', 'inferred_hypothesis', kind='preference', state='candidate')
        close = memory.add('用户喜欢简短的回答', 'asserted_by_user', kind='preference')
        closest = memory.add('用户偏好简短回答', 'inferred_hypothesis', kind='preference', state='candidate')
        memory.add('用户偏好简短回答', 'asserted_by_user', kind='fact')
        retired = memory.add('用户偏好简短回答', 'inferred_hypothesis', kind='preference', state='candidate')
        memory.reject(retired, expected_version=1)
        rows = memory.similar('用户偏好简短回答', 'preference')
        self.assertEqual([row['fact_id'] for row in rows], [closest, close, far])
        self.assertEqual(rows[0]['text'], '用户偏好简短回答')
        self.assertEqual(memory.similar('用户偏好简短回答', 'preference', k=1), rows[:1])

    def test_extraction_prompt_includes_top_five_existing_facts_per_kind(self):
        memory = self.server.memory
        expected = set()
        for kind in ('fact', 'preference', 'experience', 'agreement'):
            for index in range(6):
                ident = memory.add('报告交付的来源'+str(index), 'inferred_hypothesis', kind=kind, state='candidate')
                if index: expected.add(ident)
        self.source()
        self.pipeline.run_once()
        evidence = json.loads(self.sessions[0].calls[0]['prompt'])['evidence']
        self.assertEqual({item['fact_id'] for item in evidence['existing']}, expected)
        self.assertTrue(all(set(item) == {'fact_id','text'} for item in evidence['existing']))


if __name__ == '__main__': unittest.main()
