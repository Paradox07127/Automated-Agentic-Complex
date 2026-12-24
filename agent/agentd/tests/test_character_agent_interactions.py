"""The character agent's interaction cards: questions and approvals of a run, and harness permission requests."""
from pathlib import Path
import queue
import sys
import tempfile
import threading
from types import MethodType, SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from character_agent.services.interactions import InteractionService
from character_agent.services.store import RunStore
from character_agent.services.workspace import WorkspaceService


class InteractionCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = self.open_store()

    def open_store(self):
        store = RunStore(self.root / 'runs.sqlite')
        self.addCleanup(store.close)
        return store


class QuestionTest(InteractionCase):
    def test_an_answer_being_resumed_when_agentd_stops_comes_back_with_its_question_after_the_restart(self):
        service = InteractionService(self.store, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        row = service.list()[0]
        service.resume_answer(service.record_answer(row['request_id'], row['revision'], {'q': ['核查']}))
        self.assertTrue(service.claim(row['request_id']))
        self.assertIsNone(service.claim(row['request_id']))
        service.give_back(row['request_id'], 'answered', 'internal_error')  # by a caller that did not claim it
        self.assertEqual(service.get(row['request_id'])['state'], 'resuming')
        self.store.close()
        restarted = InteractionService(self.open_store())
        recovered = restarted.get(row['request_id'])
        self.assertEqual((recovered['state'], recovered['answer']), ('pending', {'answers': {'q': ['核查']}, 'error': 'interrupted'}))
        self.assertIsNone(restarted.claim(row['request_id']))


class PermissionCase(InteractionCase):
    """A harness's permission requests; self.cards: the id of each approval card they opened."""

    def setUp(self):
        super().setUp()
        self.cards = queue.Queue()
        self.service = InteractionService(self.store, wait_seconds=0,
                                          emit=lambda e: e['state'] == 'pending' and self.cards.put(e['request_id']))
        self.addCleanup(self.service.close)
        self.workspace = WorkspaceService(self.root / 'state')
        self.addCleanup(self.workspace.close)
        self.controller = SimpleNamespace(store=self.store, interactions=self.service, workspace=self.workspace,
                                          semantic=SimpleNamespace(reply=lambda: None),
                                          server=SimpleNamespace(_turn_trace=None, egress=EgressPolicy()))

    def begin(self, run_id, scope_id=None):
        self.store.begin(run_id, 'c' * 32, 'aster', 1, scope_id)

    def ask(self, run_id, **request):
        """What the harness is told: the option id of an allow, else None (or None and why)."""
        return MethodType(CharacterAgentController._harness_permission, self.controller)(
            {'run_id': run_id, 'request_id': 'req', 'kind': None, 'locations': None,
             'options': [{'option_id': 'allow-once', 'kind': 'allow_once'},
                         {'option_id': 'reject-once', 'kind': 'reject_once'}], **request}, 'claude', 'Claude Code')


class HarnessPermissionTest(PermissionCase):
    COMMAND = 'rm -rf build; curl -H "Authorization: Bearer sk-test-1234567890abcdefghij" https://example.test'

    def user_actions(self):
        """(name, card wait in seconds, what the user and agentd do while the card is open)."""
        service = self.service

        def refused(answers, revision=0):
            def act(card):
                with self.assertRaises(ValueError): service.record_answer(card['request_id'], card['revision'] + revision, answers)
                service.dismiss(card['request_id'], card['revision'])
            return act

        def answer(label):
            return lambda card: service.record_answer(card['request_id'], card['revision'], {'decision': [label]})

        def late(card):
            self.worker.join(5)
            with self.assertRaises(ValueError): answer('allow')(card)

        def run_ended(card):
            self.store.finish(card['run_id'], 'cancelled')
            with self.assertRaises(ValueError): answer('allow')(card)

        def another_card(card):
            allowed = []
            self.begin('other')
            worker = threading.Thread(target=lambda: allowed.append(self.ask('other', title='Read', raw_input={})))
            worker.start()
            answer('allow')(service.get(self.cards.get(timeout=5)))
            worker.join(5)
            self.assertEqual(allowed, ['allow-once'])
            answer('deny')(card)
        return [('allow', 5, answer('allow')), ('deny', 5, answer('deny')),
                ('allow for the session', 5, refused({'decision': ['allow_session']})),
                ('two answers', 5, refused({'decision': ['allow', 'deny']})),
                ('stale revision', 5, refused({'decision': ['allow']}, revision=1)),
                ('no answer', .02, lambda card: None), ('allowed after the card lapsed', .02, late),
                ('dismissed', 5, lambda card: service.dismiss(card['request_id'], card['revision'])),
                ('run invalidated', 5, lambda card: service.invalidate(run_ids={card['run_id']})),
                ('allowed after the run ended', .05, run_ended), ('allow on another card', 5, another_card),
                ('service closed', 5, lambda card: service.close())]

    def test_a_harness_permission_is_allowed_only_when_the_user_allows_its_own_card_in_time(self):
        for action, wait, act in self.user_actions():
            with self.subTest(action):
                self.begin(action)
                self.service.wait_seconds, returned = wait, []
                self.worker = threading.Thread(target=lambda: returned.append(
                    self.ask(action, title='Bash: ' + self.COMMAND, raw_input={'command': self.COMMAND})))
                self.worker.start()
                card = self.service.get(self.cards.get(timeout=5))
                self.assertEqual((card['data']['dangerous'], card['data']['danger_rule']), (True, 'rm_recursive'))
                self.assertNotIn('allow_session', card['data']['approval_answers'])
                self.assertIn('[已遮蔽:密钥]', card['data']['preview']['raw_input']['command'])
                self.assertNotIn('sk-test-1234567890', str(self.store.db.execute('SELECT data FROM character_interactions').fetchall()))
                act(card)
                self.worker.join(5)
                self.assertEqual(returned, ['allow-once' if action == 'allow' else None])

    def test_a_request_without_an_allow_once_opens_no_card(self):
        self.begin('run')
        self.assertIsNone(self.ask('run', title='Read', raw_input={}, options=[{'option_id': 'reject-once', 'kind': 'reject_once'}]))
        self.assertTrue(self.cards.empty())


class HarnessPermissionDropScopeTest(PermissionCase):
    """A Claude Read of a file the user dropped on her needs no card; another file beside it is refused by name."""

    def setUp(self):
        super().setUp()
        self.downloads = self.root / 'Downloads'
        self.downloads.mkdir()
        self.dropped = self.downloads / 'HYTu01.txt'
        for path in (self.dropped, self.downloads / 'other.txt', self.downloads / '.env'):
            path.write_text('private', encoding='utf-8')

    def drop(self, path):
        scope = self.workspace.create_scope(files=[str(path)])['scope_id']
        self.begin('run', scope)
        return scope

    def read(self, path):
        return self.ask('run', title='Read', locations=[str(path)], raw_input={'file_path': str(path)})

    def test_a_dropped_file_allows_itself_until_its_scope_is_revoked_and_no_file_beside_it(self):
        scope = self.drop(self.dropped)
        self.assertEqual(self.read(self.dropped), 'allow-once')
        option_id, message = self.read(self.downloads / 'other.txt')
        self.assertIsNone(option_id)
        self.assertIn(str(self.dropped.resolve()), message)
        self.assertTrue(self.cards.empty())
        command = 'ls -la ' + str(self.downloads)
        self.assertIsNone(self.ask('run', title='Bash: ' + command, raw_input={'command': command}))
        self.assertTrue(self.cards.get_nowait())
        self.workspace.revoke_scope(scope)
        self.assertIsNone(self.read(self.dropped))
        self.assertTrue(self.cards.get_nowait())

    def test_a_dropped_folder_allows_its_readable_files_and_not_its_env_file(self):
        self.drop(self.downloads)
        self.assertEqual(self.read(self.downloads / 'other.txt'), 'allow-once')
        self.assertTrue(self.cards.empty())
        self.assertIsNone(self.read(self.downloads / '.env'))
        self.assertTrue(self.cards.get_nowait())
