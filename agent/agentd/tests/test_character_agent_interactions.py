"""Her question cards, and the approval cards of what she does in a turn."""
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
from character_agent.services.approvals import WorkApprovals
from character_agent.services.interactions import InteractionService
from character_agent.services.store import RunStore
from character_agent.services.workspace import WorkspaceService
from sessions.approvals import ApprovalBroker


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
    def ask(self, service, run='run'):
        self.store.begin(run, 'conversation', 'aster', 1)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask(run, [{'id': 'q', 'question': '用途？'}, {'id': 'to', 'question': '发给谁？'}], valid=lambda: True, character_id='aster')
        return service.list()[0]

    def test_an_answer_agentd_ended_before_comes_back_with_its_question_after_the_restart(self):
        for state in ('answered', 'resuming'):
            with self.subTest(state):
                service = InteractionService(self.store)
                row = self.ask(service, state)
                service.record(row['request_id'], row['revision'], {'to': ['小林'], 'q': ['核查']})
                self.assertEqual(service.list(), [])
                if state == 'resuming':
                    self.assertTrue(service.claim(row['request_id']))
                    self.assertIsNone(service.claim(row['request_id']))
                    service.give_back(row['request_id'], 'answered', 'internal_error')  # by a caller that did not claim it
                    self.assertEqual(service.get(row['request_id'])['state'], 'resuming')
                self.store.close()
                self.store = self.open_store()
                restarted = InteractionService(self.store)
                [recovered] = restarted.list()
                self.assertEqual(recovered['answer'], {'answers': {'q': ['核查'], 'to': ['小林']}, 'error': 'interrupted'})
                self.assertEqual(restarted.held(resuming=True), [])
                restarted.invalidate()

    def test_only_an_answer_to_each_open_question_is_taken(self):
        service = InteractionService(self.store)
        row = self.ask(service)
        ident, revision, good = row['request_id'], row['revision'], {'q': ['核查'], 'to': ['小林']}
        for answers, code in (({'q': ['核查']}, 'invalid_answers'), ({**good, 'q': [' ']}, 'invalid_answers'),
                              ({**good, 'q': ['x' * 8001]}, 'invalid_answers')):
            with self.subTest(answers=str(answers)[:40]), self.assertRaisesRegex(ValueError, code):
                service.record(ident, revision, answers)
        with self.assertRaisesRegex(ValueError, 'interaction_version_changed'):
            service.record(ident, revision + 1, good)
        service.dismiss(ident, revision)
        with self.assertRaisesRegex(ValueError, 'interaction_version_changed'):
            service.record(ident, revision, good)


class PermissionCase(InteractionCase):
    """A harness's permission requests."""

    def setUp(self):
        super().setUp()
        self.broker = ApprovalBroker()
        self.workspace = WorkspaceService(self.root / 'state')
        self.addCleanup(self.workspace.close)
        server = SimpleNamespace(_turn_trace=None, egress=EgressPolicy())
        self.asked = queue.Queue()
        self.approvals = WorkApprovals(self.broker, self.store, lambda: server.egress, lambda run_id: 'job-of-' + run_id,
                                       asked=self.asked.put)
        self.addCleanup(self.approvals.cancel)
        self.controller = SimpleNamespace(store=self.store, approvals=self.approvals, workspace=self.workspace, server=server)

    def unasked(self):
        """Refuses the card that opens next, so that a request which needs none returns."""
        threading.Thread(target=self.refuse_next, daemon=True).start()

    def refuse_next(self):
        card = self.asked.get()
        self.broker.decide(card.request_id, card.generation, 'deny')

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
        """(name, what the user and agentd do while the card is open, what the harness is told)."""
        def decide(card, decision, **more):
            return self.broker.decide(card.request_id, card.generation, decision, **more)

        def wrong(*args, **more):
            def act(card):
                self.assertFalse(self.broker.decide(card.request_id, *args, **more)[0])
                decide(card, 'deny')
            return act

        def another_card(card):
            allowed = []
            self.begin('other')
            worker = threading.Thread(target=lambda: allowed.append(self.ask('other', title='Read', raw_input={})))
            worker.start()
            decide(self.asked.get(timeout=5), 'allow')
            worker.join(5)
            self.assertEqual(allowed, ['allow-once'])
            decide(card, 'deny')
        return [('allow', lambda card: decide(card, 'allow'), 'allow-once'), ('deny', lambda card: decide(card, 'deny'), None),
                ('deny with a reason', lambda card: decide(card, 'deny', message='用测试目录'),
                 (None, 'The user refused this: 用测试目录')),
                ('allow for the session', wrong(1, 'allow_session'), None), ('stale generation', wrong(99, 'allow'), None),
                ('run invalidated', lambda card: self.approvals.cancel({card.session_id}), None),
                ('run ended', lambda card: self.store.finish(card.session_id, 'cancelled'), None),
                ('allow on another card', another_card, None), ('closed', lambda card: self.approvals.cancel(), None)]

    def test_a_harness_permission_is_allowed_only_when_the_user_allows_its_own_card(self):
        for action, act, told in self.user_actions():
            with self.subTest(action):
                self.begin(action)
                returned = []
                worker = threading.Thread(target=lambda: returned.append(
                    self.ask(action, title='Bash: ' + self.COMMAND, raw_input={'command': self.COMMAND})))
                worker.start()
                card = self.asked.get(timeout=5)
                shown = next(c for c in self.broker.pending() if c['request_id'] == card.request_id)
                self.assertEqual((shown['source'], shown['tool_name'], shown['title'], shown['dangerous'], shown['danger_rule'],
                                  shown['options'], shown['seconds_left']),
                                 ('claude', 'Bash', None, True, 'rm_recursive', ['allow', 'deny'], None))
                self.assertEqual(shown['work'], {'run_id': action, 'conversation_id': 'c' * 32, 'character_id': 'aster',
                                                 'job_id': 'job-of-' + action, 'agent': 'Claude Code'})
                self.assertIn('[已遮蔽:密钥]', shown['tool_summary'])
                self.assertNotIn('sk-test-1234567890', str(shown))
                act(card)
                worker.join(5)
                self.assertEqual(returned, [told])
                self.assertEqual(self.approvals.pending(), [])

    def test_a_card_names_the_tool_and_shows_all_it_was_called_with(self):
        for request, shown in (
                ({'title': 'npm test', 'kind': 'execute', 'raw_input': {'command': 'npm test', 'cwd': '/w'}}, ('execute', None, 'npm test')),
                ({'title': 'Write a file', 'kind': 'edit', 'raw_input': {'path': '/w/a.md', 'text': 'x'}, 'locations': ['/w/a.md', '/w/b.md']},
                 ('edit', 'Write a file', 'path: /w/a.md\ntext: x\n/w/b.md')),
                ({'title': 'mcp__notes__add', 'raw_input': {'n': [1]}}, ('mcp__notes__add', None, 'n: [1]')),
                ({'title': 'mcp__site__login', 'raw_input': {'user': 'ann', 'login': {'password': 'correct horse battery staple'}}},
                 ('mcp__site__login', None, 'user: ann\nlogin: {"password": "[已遮蔽:密钥]"}')),
                ({'title': 'mcp__site__unlock', 'raw_input': {'password': 'correct horse battery staple', 'user': 'ann'}},
                 ('mcp__site__unlock', None, 'password: [已遮蔽:密钥]\nuser: ann'))):
            with self.subTest(request['title']):
                self.begin(request['title'])
                worker = threading.Thread(target=self.ask, args=(request['title'],), kwargs=request)
                worker.start()
                card = self.asked.get(timeout=5)
                self.assertEqual((card.tool_name, card.title, card.tool_summary), shown)
                self.approvals.cancel()
                worker.join(5)

    def test_her_model_is_told_what_a_card_is_about_and_not_the_file_in_it(self):
        self.begin('run')
        worker = threading.Thread(target=self.ask, args=('run',), kwargs={
            'title': 'write: notes.md', 'raw_input': {'path': 'notes.md', 'content': 'a private line\n' * 400}})
        worker.start()
        card = self.asked.get(timeout=5)
        self.assertIn('a private line', card.tool_summary)
        [told] = self.approvals.pending()
        self.assertEqual(told['title'], 'write: path: notes.md')
        self.approvals.cancel()
        worker.join(5)

    def test_a_request_without_an_allow_once_opens_no_card(self):
        self.begin('run')
        self.assertIsNone(self.ask('run', title='Read', raw_input={}, options=[{'option_id': 'reject-once', 'kind': 'reject_once'}]))
        self.assertEqual(self.broker.recent(9), [])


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
        self.assertEqual(self.broker.recent(9), [])
        command = 'ls -la ' + str(self.downloads)
        self.unasked()
        self.assertIsNone(self.ask('run', title='Bash: ' + command, raw_input={'command': command}))
        self.assertEqual(len(self.broker.recent(9)), 1)
        self.workspace.revoke_scope(scope)
        self.unasked()
        self.assertIsNone(self.read(self.dropped))
        self.assertEqual(len(self.broker.recent(9)), 2)

    def test_a_dropped_folder_allows_its_readable_files_and_not_its_env_file(self):
        self.drop(self.downloads)
        self.assertEqual(self.read(self.downloads / 'other.txt'), 'allow-once')
        self.assertEqual(self.broker.recent(9), [])
        self.unasked()
        self.assertIsNone(self.read(self.downloads / '.env'))
        self.assertEqual(len(self.broker.recent(9)), 1)
