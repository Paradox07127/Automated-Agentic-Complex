"""Actual stores: trusted inputs, mutation receipts, erasure and generation visibility."""
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.memory_service import MemoryJournal
from personal.episodes import Episodes
from personal.memory import Memory
from infra.store import open_store
from support import add_episode


class RoleMemoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.now = 1800000000.
        self.memory = Memory(self.db, clock=lambda: self.now)
        self.approve = Mock(return_value={'request_id': 'card', 'input_sha256': 'x'})
        self.journal = MemoryJournal(self.memory, clock=lambda: self.now, interactions=SimpleNamespace(approve=self.approve),
                                     language=lambda: 'zh-Hans')
        self.live = True

    def tearDown(self):
        self.db.close(); self.tmp.cleanup()

    def turn(self, text, run='one', allowed=True):
        t = self.journal.turn(run, text, 'codex', 'native', 'aster', {'input': text}, allowed=allowed)
        t.open(lambda: self.live)
        return t

    def add(self, t, text='报告先给结论，再给依据', **kw):
        return t.call('memory_propose', {'operation': 'add', 'text': text,
            'evidence_quote': text, 'kind': 'preference', **kw}, 'call-1')

    def test_explicit_name_or_birthday_is_stored_and_paraphrase_is_candidate(self):
        for kind, text in (('name', '我叫林澄'), ('birthday', '我生日是三月五日')):
            result = self.add(self.turn('记住：' + text, run=kind), text, kind=kind)
            self.assertEqual(result['outcome'], 'stored', kind)
        clean = self.turn('Remember: my birthday is March 5', run='clean-bday').call('memory_propose', {
            'operation': 'add', 'kind': 'birthday', 'text': "User's birthday is March 5",
            'evidence_quote': 'my birthday is March 5'})
        self.assertEqual(clean['outcome'], 'stored')
        inferred = self.turn('今天天气不错', run='guess-name').call('memory_propose', {
            'operation': 'add', 'kind': 'name', 'text': '用户叫林澄'})
        self.assertEqual(inferred['outcome'], 'candidate')
        self.assertEqual(len(self.memory.active()), 3)

    def test_failed_proposal_receipt_rolls_back_fact_and_allows_retry(self):
        turn = self.turn('请记住：报告先给结论，再给依据')
        revision = self.memory.revision
        with patch.object(turn, '_event', side_effect=sqlite3.OperationalError('synthetic journal failure')):
            with self.assertRaises(sqlite3.OperationalError):
                self.add(turn)
        self.assertFalse(self.db.in_transaction)
        self.assertFalse(self.memory.active())
        self.assertEqual(self.memory.revision, revision)
        self.assertEqual(turn.stored, [])
        self.assertEqual(self.journal.get('one')['events'], [])
        self.assertEqual(self.add(turn)['outcome'], 'stored')

    def test_model_cannot_invent_authority(self):
        t = self.turn('请记住：报告先给结论，再给依据', 'two')
        self.assertEqual(self.add(t, source='confirmed_by_user')['error']['code'], 'invalid_memory_proposal')
        self.assertFalse(self.memory.active())

    def test_repeat_call_is_idempotent_and_call_id_conflicts_rejected(self):
        t = self.turn('请记住：报告先给结论，再给依据；我喜欢详细报告')
        first = self.add(t)
        self.assertEqual(first, self.add(t))
        self.assertEqual(self.add(t, text='我喜欢详细报告')['error']['code'], 'memory_call_conflict')
        self.assertEqual(len(self.memory.active()), 1)

    def test_correct_requires_fresh_version(self):
        ident = self.memory.add('报告先给结论，再给依据', 'asserted_by_user', kind='preference')
        t = self.turn('请把报告先给结论更正为：报告先给详细证据')
        args = {'operation': 'correct', 'text': '报告先给详细证据', 'evidence_quote': '报告先给详细证据',
                'fact_id': ident, 'expected_version': 2, 'target_quote': '报告先给结论'}
        self.assertEqual(t.call('memory_propose', args)['error']['code'], 'memory_version_changed')
        args['expected_version'] = 1
        self.assertEqual(t.call('memory_propose', args)['outcome'], 'corrected')
        fact = self.memory.active()[0]
        self.assertEqual((fact['version'], fact['text']), (2, '报告先给详细证据'))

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

    def test_forget_erases_content_copies_and_does_not_recreate_them(self):
        t = self.turn('请记住：报告先给结论，再给依据')
        ident = self.add(t)['fact_id']; t.finish('completed', '报告先给结论')
        t = self.turn('请忘记报告先给结论这个偏好', 'two')
        result = t.call('memory_propose', {'operation': 'forget', 'evidence_quote': '报告先给结论',
            'target_quote': '报告先给结论', 'fact_id': ident, 'expected_version': 1})
        self.assertEqual(result['outcome'], 'forgotten')
        t.finish('completed', '已忘记')
        self.assertFalse(self.memory.active())
        self.assertTrue(all(r[0] is None for r in self.db.execute('SELECT detail FROM memory_agent_runs')))
        self.assertNotIn('报告先给结论', json.dumps(self.journal.get('two'), ensure_ascii=False))

    def test_forget_and_correct_leave_no_search_row_for_the_old_words(self):
        bank = self.add(self.turn('请记住：我的银行卡密码提示是猫的名字'), text='我的银行卡密码提示是猫的名字', kind='fact')['fact_id']
        self.turn('请忘记银行卡那条', 'two').call('memory_propose', {'operation': 'forget', 'fact_id': bank, 'expected_version': 1})
        home = self.add(self.turn('请记住：我住在杭州', 'three'), text='我住在杭州', kind='fact')['fact_id']
        self.turn('更正：我住在上海', 'four').call('memory_propose', {'operation': 'correct', 'text': '我住在上海',
            'fact_id': home, 'expected_version': 1})
        self.assertEqual(self.db.execute('SELECT f.state, f.text FROM facts_fts b JOIN facts f ON f.id = b.rowid').fetchall(),
                         [('active', '我住在上海')])
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM facts_fts').fetchone()[0], 1)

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
        args, kwargs = self.approve.call_args
        self.assertEqual((args[0], args[1]['source'], args[1]['kind']), ('allowed', 'agentd', 'other'))
        self.assertEqual(list(args[1]['raw_input'].values()), ['报告先给结论，再给依据', '报告先给详细证据'])
        self.assertTrue(kwargs['single_only'])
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

    def test_explicit_correct_applies_directly_while_explicit_forget_still_waits_for_card(self):
        ident = self.memory.add('报告先给结论，再给依据', 'asserted_by_user', kind='preference')
        t = self.turn('请改成：报告先给详细证据', 'explicit-correct')
        result = t.call('memory_propose', {'operation': 'correct', 'text': '报告先给详细证据',
            'evidence_quote': '报告先给详细证据', 'fact_id': ident, 'expected_version': 1})
        self.assertEqual((result['outcome'], result['source']), ('corrected', 'current_user_message'))
        self.approve.assert_not_called()
        self.approve.side_effect = ValueError('approval_denied')
        denied = self.turn('忘记报告先给详细证据', 'explicit-forget').call('memory_propose', {
            'operation': 'forget', 'evidence_quote': '报告先给详细证据', 'fact_id': ident, 'expected_version': 2})
        self.assertEqual(denied['error']['code'], 'user_declined')
        self.approve.assert_called_once()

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

    def test_a_forget_card_takes_only_the_facts_it_showed(self):
        episodes = Episodes(self.db, lock=self.memory.lock, clock=lambda: self.now)
        shared = f"episode:{add_episode(episodes, self.now - 1800, self.now - 1200, '写代码')}@2027-01-15"
        target = self.memory.add('可能常在晚上写代码', 'inferred_hypothesis', evidence=[shared])
        shown = self.memory.add('周末去爬山', 'inferred_hypothesis', evidence=[shared])
        def replaced(*a, **k):
            self.db.execute("UPDATE facts SET state='corrected' WHERE fact_id=?", (shown,)); self.db.commit()
            self.memory.add('周末去爬山', 'inferred_hypothesis', evidence=[shared])
            return {}
        self.approve.side_effect = replaced
        result = self.turn('忘掉晚上写代码那条', 'replaced').call('memory_propose', {'operation': 'forget', 'fact_id': target, 'expected_version': 1})
        self.assertEqual(result['error']['code'], 'memory_version_changed')
        self.assertEqual(sorted(f['text'] for f in self.memory.active()), sorted(['周末去爬山', '可能常在晚上写代码']))

    def test_temporary_pause_and_cancellation_do_not_store_new_content(self):
        for run, allowed, paused in [('temp', False, False), ('paused', True, True)]:
            self.memory.set_paused(paused)
            t = self.turn('请记住：报告先给结论，再给依据', run, allowed)
            self.assertEqual(self.add(t)['error']['code'], 'memory_write_not_allowed')
            t.finish('completed', '不可保存')
            self.assertIsNone(self.journal.get(run))
        self.memory.set_paused(False)
        t = self.turn('请记住：报告先给结论，再给依据', 'cancelled')
        self.live = False
        self.assertEqual(self.add(t)['error']['code'], 'memory_write_not_allowed')
        t.finish('cancelled')
        self.assertIsNone(self.journal.get('cancelled')['detail'])

    def test_reopened_journal_settles_incomplete_runs_and_redacts_content(self):
        with patch.object(MemoryJournal, '_schedule_purge'):
            journal = MemoryJournal(self.memory, interactions=None)
            turn = journal.turn('interrupted', 'private-input', 'codex', 'test', 'aster', {'prompt':'private-prompt'})
            turn.open(lambda: True)
            turn.record('assistant_text', {'text':'private-partial-output'})
            done = journal.turn('complete', '', 'codex', 'test', 'aster', {})
            done.open(lambda: True)
            done.finish('completed', 'delivered-output')
            recovered = MemoryJournal(self.memory, interactions=None)
        row = recovered.get('interrupted')
        self.assertEqual(row['state'], 'interrupted')
        self.assertIsNotNone(row['finished_at'])
        self.assertNotIn('private-', json.dumps(row['detail']))
        self.assertEqual(recovered.get('complete')['state'], 'completed')


if __name__ == '__main__': unittest.main()
