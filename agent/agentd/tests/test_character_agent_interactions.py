"""Her question cards, and the approval cards of what she does in a turn."""
from pathlib import Path
import queue
import sys
import tempfile
import threading
import time
from types import MethodType, SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy
from character_agent.integration import CharacterAgentController
from character_agent.services.approvals import WorkApprovals
from character_agent.services.interactions import InteractionService
from character_agent.services.jobs import users_words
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
        self.mode, self.in_force, self.stated, self.looked, self.decided = 'ask', None, False, [], []
        conversations = SimpleNamespace(users_words=lambda _: ['把 old.txt 删掉'])
        server = SimpleNamespace(_turn_trace=None, egress=EgressPolicy(), history=SimpleNamespace(conversations=conversations),
                                 running_words=lambda _: ['就现在'])
        self.asked = queue.Queue()
        self.approvals = WorkApprovals(self.broker, self.store, lambda: server.egress, lambda run_id: 'job-of-' + run_id,
                                       asked=self.asked.put)
        self.addCleanup(self.approvals.cancel)
        self.controller = SimpleNamespace(
            store=self.store, approvals=self.approvals, workspace=self.workspace, server=server, jobs=None,
            settings=SimpleNamespace(snapshot=lambda: {'approval_mode': self.mode}), semantic=SimpleNamespace(run=self.look),
            engine=SimpleNamespace(approval_in_force=lambda source, chosen: self.in_force or chosen),
            _decided=lambda request, source, tool, **answer: self.decided.append((tool, answer)))
        for method in ('_user_words', '_user_asked_for'):
            setattr(self.controller, method, MethodType(getattr(CharacterAgentController, method), self.controller))

    def look(self, purpose, instructions, evidence, **_):
        self.looked.append(evidence)
        if self.stated is None:
            raise ValueError('semantic_incomplete')
        return {'value': {'stated': self.stated}}

    def unasked(self):
        """Refuses the card that opens next, so that a request which needs none returns."""
        threading.Thread(target=self.refuse_next, daemon=True).start()

    def refuse_next(self):
        card = self.asked.get()
        self.broker.decide(card.request_id, card.generation, 'deny')

    def begin(self, run_id, scope_id=None):
        self.store.begin(run_id, 'c' * 32, 'aster', 1, scope_id)

    def answered(self, decision, run_id, **request):
        """(what the engine is told, the card that opened and got this decision or None)"""
        opened = []

        def answer():
            card = self.asked.get()
            if card:
                opened.append(card.to_dict(self.broker.clock()))
                self.assertTrue(self.broker.decide(card.request_id, card.generation, decision)[0])
        worker = threading.Thread(target=answer)
        worker.start()
        told = self.ask(run_id, **request)
        self.asked.put(None)
        worker.join(5)
        while not self.asked.empty():
            self.asked.get()
        return told, opened[0] if opened else None

    def ask(self, run_id, source='claude', **request):
        """What the harness is told: the option id of an allow, else None (or None and why)."""
        return MethodType(CharacterAgentController._harness_permission, self.controller)(
            {'run_id': run_id, 'request_id': 'req', 'kind': None, 'locations': None,
             'options': [{'option_id': 'allow-once', 'kind': 'allow_once'},
                         {'option_id': 'reject-once', 'kind': 'reject_once'}], **request}, source, 'Claude Code')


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


class ApprovalModeTest(PermissionCase):
    @staticmethod
    def bash(command):
        return {'title': 'Bash: ' + command, 'kind': 'execute', 'raw_input': {'command': command}}

    def card(self, source, **request):
        return self.answered('deny', 'run', source=source, **request)[1]

    def setUp(self):
        super().setUp()
        self.begin('run')

    def test_pi_and_acp_agents_are_answered_by_the_setting(self):
        write = {'title': 'write: a.md', 'kind': 'edit', 'raw_input': {'path': 'a.md'}, 'locations': ['/w/a.md']}
        for source in ('pi', 'acp_agent'):
            for mode, request, cards in (('ask', self.bash('ls'), 1), ('ask', write, 1), ('auto', self.bash('ls'), 0), ('auto', write, 0),
                                         ('auto', {'title': 'mcp__notes__list', 'raw_input': {}}, 0),
                                         ('auto', self.bash('cat docs/release-notes.md'), 0), ('auto', self.bash('rg -n delete src'), 0),
                                         ('auto', {'title': 'Read docs/release-notes.md', 'kind': 'read', 'raw_input': {}}, 0), ('all', self.bash('rm -rf ~'), 0)):
                with self.subTest(source, mode=mode, request=request['title']):
                    self.mode = mode
                    self.assertEqual(self.card(source, **request) is not None, bool(cards))
        self.assertEqual(self.looked, [])

    def test_in_automatic_mode_a_grave_call_runs_only_if_the_user_named_it(self):
        self.mode = 'auto'
        outside = {'title': 'read: /x/a.txt', 'kind': 'read', 'raw_input': {'path': '/x/a.txt'}, 'locations': ['/x/a.txt'], 'outside': True}
        requests = (self.bash('rm old.txt'), self.bash('git push --force'), {'title': 'mcp__mail__send', 'raw_input': {'to': 'ann'}}, outside,
                    self.bash('docker system prune -af'), {'title': 'mcp__cal__create_event', 'raw_input': {'with': 'ann'}},
                    {'title': 'Read .env', 'kind': 'read', 'raw_input': {}}, {'title': 'Search', 'kind': 'search', 'raw_input': {'command': 'rm a.txt'}},
                    {'title': 'Edit', 'kind': 'edit', 'raw_input': {}, 'locations': ['/Users/me/.ssh/config']},
                    {'title': 'Bash', 'kind': 'execute', 'raw_input': {'command': 'x' * 9, 'truncated': True}})
        for stated, cards in ((True, 0), (False, 1), (None, 1)):
            for request in requests:
                with self.subTest(stated=stated, request=request['title']):
                    self.stated = stated
                    self.decided.clear()
                    self.assertEqual(self.card('pi', **request) is not None, bool(cards))
                    self.assertEqual([answer for _, answer in self.decided], [] if cards else [{'decision': 'allow', 'by': 'stated'}])
        self.assertEqual(self.looked[0], {'user_words': ['把 old.txt 删掉', '就现在'], 'action': 'Bash\nrm old.txt'})

    def test_a_card_opens_when_the_look_at_the_users_words_has_to_wait(self):
        def waits(*_, valid, **__):
            deadline = time.monotonic() + 5
            while valid() and time.monotonic() < deadline:
                time.sleep(.01)
            raise ValueError('semantic_cancelled')
        self.mode, self.controller.semantic.run = 'auto', waits
        started = time.monotonic()
        with patch('character_agent.integration.LOOK_SECONDS', .05):
            self.assertIsNotNone(self.card('pi', **self.bash('rm old.txt')))
        self.assertLess(time.monotonic() - started, 4)

    def test_what_she_wrote_into_a_schedule_is_not_what_the_user_said(self):
        self.mode, self.stated = 'auto', True
        self.controller.server.history.conversations.users_words = lambda _: []
        self.controller.server.running_words = lambda _: []
        payload = {'user_request': 'git push --force', 'source_run_id': None}
        for more, words in (({}, None), ({'source_run_id': 'run-of-a-chat'}, ['git push --force']), ({'own_words': True}, ['git push --force']),
                            ({'added': [{'said': '推吧'}]}, ['推吧']),
                            ({'source_run_id': 'run-of-a-button', 'shown': ''}, None)):
            with self.subTest(more):
                self.looked.clear()
                stored = {**payload, **more}
                self.controller.jobs = SimpleNamespace(store=SimpleNamespace(
                    by_run=lambda *_, **__: {'payload': {**stored, 'users_words': users_words(stored)}}))
                self.assertEqual(self.card('pi', **self.bash('git push --force')) is None, words is not None)
                self.assertEqual([evidence['user_words'] for evidence in self.looked], [words] if words else [])

    def test_what_claude_code_and_codex_leave_to_the_user_is_a_card_in_every_mode(self):
        for source in ('claude', 'codex'):
            for mode in ('ask', 'auto', 'all'):
                with self.subTest(source, mode=mode):
                    self.mode = mode
                    self.assertIsNotNone(self.card(source, **self.bash('ls')))
        self.assertEqual(self.looked, [])

    def test_a_yes_for_the_conversation_covers_the_same_action_there_and_no_dangerous_one(self):
        told, card = self.answered('allow_session', 'run', **self.bash('git status'))
        self.assertEqual((told, card['options'], card['session_scope']),
                         ('allow-once', ['allow', 'allow_session', 'deny'], {'kind': 'rule', 'detail': 'git status …'}))
        self.decided.clear()
        self.assertEqual(self.answered('deny', 'run', **self.bash('git status -s')), ('allow-once', None))
        self.assertEqual(self.decided, [('Bash', {'decision': 'allow', 'by': 'conversation'})])
        self.answered('allow_session', 'run', **self.bash('docker system df'))
        for command in ('docker system prune -af', 'git push --force', 'git status; rm -rf x', 'git status > a', 'git status $(id)', 'git log', 'ls'):
            with self.subTest(command):
                self.assertIsNotNone(self.card('claude', **self.bash(command)))
        self.assertIsNotNone(self.card('codex', **self.bash('git status')))
        self.store.begin('elsewhere', 'd' * 32, 'aster', 1)
        self.assertIsNotNone(self.answered('deny', 'elsewhere', **self.bash('git status'))[1])

    def test_a_card_offers_the_conversation_only_for_an_action_it_can_name(self):
        folder = self.root / 'notes'
        folder.mkdir()
        edit = lambda path, tool='Write': {'title': tool, 'raw_input': {}, 'locations': [str(path)]}  # noqa: E731
        for request, detail in (
                (self.bash('npm run build'), 'npm run build …'), (self.bash('python3 a.py'), 'python3 a.py'), (self.bash('git -C /x status'), 'git -C /x status'),
                (self.bash('docker run x'), 'docker run x'), (self.bash('git push'), None), (self.bash('rm a'), None), (self.bash('a && b'), None),
                (edit(folder / 'a.md'), str(folder)), (edit(folder, 'Read'), str(folder)), (edit(folder / '.env'), None),
                ({'title': 'mcp__notes__add', 'raw_input': {}}, 'mcp__notes__add'), ({'title': 'mcp__mail__send', 'raw_input': {}}, None),
                ({'title': 'notes: Allow?', 'kind': 'other', 'raw_input': {'serverName': 'notes', 'tool_name': 'add'}}, 'notes add'),
                ({'title': 'Bash', 'raw_input': {'command': 'git status', 'truncated': True}}, None), ({'title': 'Something else', 'raw_input': {}}, None)):
            with self.subTest(request['title'], detail=detail):
                scope = self.card('claude', **request)['session_scope']
                self.assertEqual(scope and scope['detail'], detail)
        for self.mode, self.in_force, offered in (('auto', None, False), ('auto', 'ask', True)):
            self.assertEqual(self.card('claude', **self.bash('git status'))['session_scope'] is not None, offered)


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
