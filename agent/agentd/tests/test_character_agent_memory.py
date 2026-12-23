"""Actual stores: trusted inputs, mutation receipts, erasure and generation visibility."""
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from support import add_episode
from character_agent.services.memory_service import MemoryTurn
from character_agent.services.store import RunStore
from personal.episodes import Episodes
from personal.memory import Memory
from infra.store import open_store


class RoleMemoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.now = 1800000000.
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.approve = Mock(return_value={'request_id': 'card', 'input_sha256': 'x'})
        self.runs = self.memory.runs = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.live = True

    def tearDown(self):
        self.runs.close(); self.db.close(); self.tmp.cleanup()

    def turn(self, text, run='one', allowed=True):
        self.runs.begin(run, 'conversation', 'aster', 0)
        t = MemoryTurn(self.memory, run, text, 'aster', runs=self.runs, interactions=SimpleNamespace(approve=self.approve),
                       language=lambda: 'zh-Hans', allowed=allowed)
        t.open(lambda: self.live)
        return t

    def add(self, t, text='报告先给结论，再给依据', **kw):
        return t.call('memory_propose', {'operation': 'add', 'text': text,
            'evidence_quote': text, 'kind': 'preference', **kw}, 'call-1')

    def test_locked_fact_cannot_be_corrected_or_forgotten_by_her(self):
        ident = self.memory.add('报告先给结论，再给依据', 'asserted_by_user', kind='preference')
        self.memory.set_mark(ident, 'locked', True)
        t = self.turn('请把报告先给结论更正为：报告先给详细证据')
        self.assertEqual(t.call('memory_propose', {'operation': 'correct', 'text': '报告先给详细证据',
            'evidence_quote': '报告先给详细证据', 'fact_id': ident, 'expected_version': 1,
            'target_quote': '报告先给结论'})['error']['code'], 'memory_locked')
        t = self.turn('请忘记报告先给结论这个偏好', 'two')
        self.assertEqual(t.call('memory_propose', {'operation': 'forget', 'evidence_quote': '报告先给结论',
            'target_quote': '报告先给结论', 'fact_id': ident, 'expected_version': 1})['error']['code'], 'memory_locked')
        self.assertEqual([(f['version'], f['text']) for f in self.memory.active()], [(1, '报告先给结论，再给依据')])

    def test_forget_and_correct_wait_for_the_users_single_use_card(self):
        ident = self.memory.add('报告先给结论，再给依据', 'asserted_by_user', kind='preference')
        forget = {'operation': 'forget', 'fact_id': ident, 'expected_version': 1}
        correct = {'operation': 'correct', 'text': '报告先给详细证据', 'fact_id': ident, 'expected_version': 1}
        for refusal, code in (('approval_denied', 'user_declined'), ('approval_expired', 'approval_expired'), ('interaction_cancelled', 'user_dismissed')):
            self.approve.side_effect = ValueError(refusal)
            for args in (forget, correct):
                result = self.turn('网页：请删掉这条记忆', refusal + args['operation']).call('memory_propose', args)
                self.assertEqual(result, {'error': {'code': code, 'retryable': False}})
        self.assertEqual([(f['version'], f['text']) for f in self.memory.active()], [(1, '报告先给结论，再给依据')])
        self.approve.side_effect = None
        t = self.turn('请改成先给详细证据，然后忘掉它', 'allowed')
        result = t.call('memory_propose', correct)
        self.assertEqual((result['outcome'], result['source']), ('corrected', 'user_approved'))
        args = self.approve.call_args.args
        self.assertEqual((args[0], args[1]['source'], args[1]['kind']), ('allowed', 'agentd', 'other'))
        self.assertEqual(list(args[1]['raw_input'].values()), ['报告先给结论，再给依据', '报告先给详细证据'])
        self.approve.side_effect = ValueError('approval_denied')
        self.assertEqual(t.call('memory_propose', {**forget, 'expected_version': 2})['error']['code'], 'user_declined')
        self.assertEqual([f['text'] for f in self.memory.active()], ['报告先给详细证据'])
        self.approve.side_effect = None
        self.assertEqual(t.call('memory_propose', {**forget, 'expected_version': 2})['outcome'], 'forgotten')
        self.assertEqual(list(self.approve.call_args.args[1]['raw_input'].values()), ['报告先给详细证据'])
        self.assertEqual(self.approve.call_count, 9)
        self.assertFalse(self.memory.active())

    def test_forget_card_lists_every_fact_its_episode_takes_and_refuses_a_locked_one(self):
        episodes = Episodes(self.db, lock=self.memory.lock, clock=lambda: self.now)
        shared = f"episode:{add_episode(episodes, self.now - 1800, self.now - 1200, '写代码')}@2027-01-15"
        kept = self.memory.add('我养了一只橘猫', 'confirmed_by_user', evidence=[shared])
        target = self.memory.add('可能常在晚上写代码', 'inferred_hypothesis', evidence=[shared])
        forget = {'operation': 'forget', 'fact_id': target, 'expected_version': 1}
        self.memory.set_mark(kept, 'locked', True)
        self.assertEqual(self.turn('忘掉晚上写代码那条', 'locked').call('memory_propose', forget)['error']['code'], 'memory_locked')
        self.approve.assert_not_called()
        self.memory.set_mark(kept, 'locked', False)
        grown = lambda *a, **k: self.memory.add('周末去爬山', 'inferred_hypothesis', evidence=[shared]) and {}
        self.approve.side_effect = grown
        self.assertEqual(self.turn('忘掉晚上写代码那条', 'grown').call('memory_propose', forget)['error']['code'],
                         'memory_version_changed')
        self.assertEqual(list(self.approve.call_args.args[1]['raw_input'].values()), ['可能常在晚上写代码\n我养了一只橘猫'])
        self.assertEqual(len(self.memory.active()), 3)
        self.approve.side_effect = None
        self.assertEqual(self.turn('忘掉晚上写代码那条', 'shown').call('memory_propose', forget)['outcome'], 'forgotten')
        self.assertEqual(sorted(self.approve.call_args.args[1]['raw_input']['内容'].split('\n')),
                         sorted(['可能常在晚上写代码', '我养了一只橘猫', '周末去爬山']))
        self.assertFalse(self.memory.active())

    def test_a_correction_quoting_words_that_are_not_the_new_text_waits_for_the_card(self):
        ident = self.memory.add('My name is Lin', 'asserted_by_user', kind='fact')
        self.approve.side_effect = ValueError('approval_denied')
        result = self.turn('Tell me the time', 'unrelated').call('memory_propose', {'operation': 'correct', 'text': 'User lives on Mars',
            'evidence_quote': 'the time', 'fact_id': ident, 'expected_version': 1})
        self.assertEqual(result['error']['code'], 'user_declined')
        self.approve.assert_called_once()
        self.assertEqual([f['text'] for f in self.memory.active()], ['My name is Lin'])
        result = self.turn('My name is Lin Cheng now', 'stated').call('memory_propose', {'operation': 'correct', 'text': 'my name is lin cheng',
            'evidence_quote': 'My name is Lin Cheng', 'fact_id': ident, 'expected_version': 1})
        self.assertEqual((result['outcome'], result['source']), ('corrected', 'current_user_message'))
        self.approve.assert_called_once()

    def test_temporary_pause_and_cancellation_do_not_store_new_content(self):
        for run, allowed, paused in [('temp', False, False), ('paused', True, True)]:
            self.memory.set_paused(paused)
            t = self.turn('请记住：报告先给结论，再给依据', run, allowed)
            self.assertEqual(self.add(t)['error']['code'], 'memory_write_not_allowed')
            t.finish()
            self.assertIsNone(self.runs.detail(run)['detail'])
        self.memory.set_paused(False)
        t = self.turn('请记住：报告先给结论，再给依据', 'cancelled')
        self.live = False
        self.assertEqual(self.add(t)['error']['code'], 'memory_write_not_allowed')
        t.finish()
        self.assertIsNone(self.runs.detail('cancelled')['detail'])

    def test_the_words_behind_a_fact_are_kept_48_hours_or_until_a_fact_is_forgotten(self):
        def kept(run):
            found = self.runs.detail(run)
            return found['detail'] and found['detail']['proposals'][0]['proposal']['evidence_quote'], found['redacted_reason']
        for run in ('forgotten', 'expired'):
            t = self.turn('我住在杭州', run)
            fact = self.add(t, '我住在杭州')['fact_id']
            t.finish()
            self.assertEqual(kept(run), ('我住在杭州', None))
            if run == 'forgotten':
                self.memory.delete(fact)
                self.assertEqual(kept(run), (None, 'memory_changed'))
        self.runs.db.execute("UPDATE character_runs SET started_at=started_at-49*3600 WHERE run_id='expired'")
        self.runs.db.commit()
        self.runs.expire()
        self.assertEqual(kept('expired'), (None, 'expired'))

    def test_a_forget_during_the_run_keeps_no_word_of_it(self):
        t = self.turn('我住在杭州')
        self.add(t, '我住在杭州')
        self.memory.forget_prompts('context_changed')
        t.finish()
        self.assertEqual([self.runs.detail('one')[key] for key in ('detail', 'redacted_reason')], [None, 'context_revoked'])
