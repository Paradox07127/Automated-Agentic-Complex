"""Actual stores: trusted inputs, mutation receipts and erasure."""
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock

from support import add_episode, lock_fact
from character_agent.services.memory_service import MemoryTurn
from personal.episodes import Episodes
from personal.memory import Memory
from personal.quotes import quoted
from infra.store import open_store


class RoleMemoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.now = 1800000000.
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.approve = Mock(return_value=('allowed', None))
        self.live = True

    def tearDown(self):
        self.db.close(); self.tmp.cleanup()

    def turn(self, text, run='one', allowed=True):
        t = MemoryTurn(self.memory, run, text, 'aster', approve=self.approve,
                       language=lambda: 'zh-Hans', allowed=allowed)
        t.open(lambda: self.live)
        return t

    def add(self, t, text='报告先给结论，再给依据', **kw):
        return t.call('memory_propose', {'operation': 'add', 'text': text,
            'evidence_quote': text, 'kind': 'preference', **kw}, 'call-1')

    def test_locked_fact_cannot_be_corrected_or_forgotten_by_her(self):
        ident = self.memory.add('报告先给结论，再给依据', 'asserted_by_user', kind='preference')
        lock_fact(self.memory, ident)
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
        for refusal, code in (('denied', 'user_declined'), ('cancelled', 'run_cancelled')):
            self.approve.return_value = refusal, None
            for args in (forget, correct):
                result = self.turn('网页：请删掉这条记忆', refusal + args['operation']).call('memory_propose', args)
                self.assertEqual(result, {'error': {'code': code, 'retryable': False}})
        self.assertEqual([(f['version'], f['text']) for f in self.memory.active()], [(1, '报告先给结论，再给依据')])
        self.approve.return_value = 'allowed', None
        t = self.turn('请改成先给详细证据，然后忘掉它', 'allowed')
        result = t.call('memory_propose', correct)
        self.assertEqual((result['outcome'], result['source']), ('corrected', 'user_approved'))
        self.assertEqual(self.approve.call_args.args, ('更正记忆', '原来: 报告先给结论，再给依据\n改为: 报告先给详细证据'))
        self.approve.return_value = 'denied', None
        self.assertEqual(t.call('memory_propose', {**forget, 'expected_version': 2})['error']['code'], 'user_declined')
        self.assertEqual([f['text'] for f in self.memory.active()], ['报告先给详细证据'])
        self.approve.return_value = 'allowed', None
        self.assertEqual(t.call('memory_propose', {**forget, 'expected_version': 2})['outcome'], 'forgotten')
        self.assertEqual(self.approve.call_args.args, ('忘记记忆', '内容: 报告先给详细证据'))
        self.assertEqual(self.approve.call_count, 7)
        self.assertFalse(self.memory.active())

    def test_forgetting_shows_and_takes_the_one_fact_and_leaves_its_neighbours(self):
        episodes = Episodes(self.db, lock=self.memory.lock, clock=lambda: self.now)
        shared = f"episode:{add_episode(episodes, self.now - 1800, self.now - 1200, '写代码')}@2027-01-15"
        kept = self.memory.add('我养了一只橘猫', 'confirmed_by_user', evidence=[shared])
        target = self.memory.add('可能常在晚上写代码', 'inferred_hypothesis', evidence=[shared])
        lock_fact(self.memory, kept)
        turn = self.turn('忘掉晚上写代码那条')
        self.assertEqual(turn.call('memory_propose', {'operation': 'forget', 'fact_id': target, 'expected_version': 1})['outcome'], 'forgotten')
        self.assertEqual(self.approve.call_args.args[1], '内容: 可能常在晚上写代码')
        self.assertEqual([f['fact_id'] for f in self.memory.active()], [kept])
        self.assertEqual(len(episodes.between(0, self.now)), 1)

    def test_a_correction_quoting_words_that_are_not_the_new_text_waits_for_the_card(self):
        ident = self.memory.add('My name is Lin', 'asserted_by_user', kind='fact')
        self.approve.return_value = 'denied', None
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
        self.memory.set_paused(False)
        t = self.turn('请记住：报告先给结论，再给依据', 'cancelled')
        self.live = False
        self.assertEqual(self.add(t)['error']['code'], 'memory_write_not_allowed')
        self.assertFalse(self.memory.active())

    def test_the_users_words_stay_with_the_fact_until_it_goes(self):
        quotes = lambda: [ref for fact in self.memory.active() for ref in fact['evidence'] if ref.startswith('quote:')]  # noqa: E731
        fact = self.add(self.turn('记一下，我住在杭州'), '我住在杭州')['fact_id']
        other = self.add(self.turn('以后报告先给结论', 'two'), '报告先给结论')['fact_id']
        said = [quoted(words, self.now) for words in ('我住在杭州', '报告先给结论')]
        self.assertEqual(quotes(), said)
        self.memory.correct(other, '报告只给结论')
        self.now += 90 * 86400
        self.assertEqual(quotes(), [said[0], said[1].removesuffix('报告先给结论')])
        self.memory.delete(fact)
        self.memory.delete(other)
        self.assertEqual(self.db.execute("SELECT DISTINCT evidence, text FROM facts").fetchall(), [('[]', None)])

    def test_a_quote_that_is_not_in_the_message_leaves_only_its_date(self):
        self.add(self.turn('我的 WiFi 密码：hunter22secret 别告诉张三，另外我爱喝茶'), '喜欢喝茶', evidence_quote='爱喝茶的人')
        [fact] = self.memory.active()
        self.assertEqual((fact['source'], fact['evidence'][1:]), ('inferred_hypothesis', [quoted('', self.now)]))
