"""The character agent's interaction cards: questions and approvals of a run, and harness permission requests."""
from pathlib import Path
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.interactions import InteractionService
from character_agent.services.store import RunStore


class OwnershipTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')

    def tearDown(self):
        self.store.close(); self.tmp.cleanup()

    def test_failed_dispatch_rearms_interaction_with_higher_generation(self):
        service = InteractionService(self.store, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        row = service.list()[0]
        answered = service.resume_answer(service.record_answer(row['request_id'], row['revision'], {'q': ['核查']}))
        service.claim(row['request_id'], answered['revision'])
        before = service.get(row['request_id'])
        service.settle(row['request_id'], False)
        rearmed = service.get(row['request_id'])
        self.assertEqual(rearmed['state'], 'answered')
        self.assertGreater(rearmed['generation'], before['generation'])

    def test_restart_recovers_resuming_answer(self):
        service = InteractionService(self.store, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        row = service.list()[0]
        answered = service.resume_answer(service.record_answer(row['request_id'], row['revision'], {'q': ['核查']}))
        service.claim(row['request_id'], answered['revision'])
        before = service.get(row['request_id'])
        self.store.close()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        restarted = InteractionService(self.store)
        recovered = restarted.get(row['request_id'])
        self.assertEqual(recovered['state'], 'answered')
        self.assertEqual(recovered['answer'], {'answers': {'q': ['核查']}})
        self.assertGreater(recovered['generation'], before['generation'])
        self.assertGreater(recovered['revision'], before['revision'])
        self.assertEqual(restarted.claim(row['request_id'], recovered['revision'])['answer'], recovered['answer'])

    def test_invalidate_only_selected_run_questions_and_approvals(self):
        service = InteractionService(self.store, wait_seconds=0)
        for run in ('affected', 'other'):
            for kind, error in (('question', 'interaction_pending'), ('approval', 'approval_expired')):
                with self.assertRaisesRegex(ValueError, error):
                    service.ask(run, [{'id': 'q', 'question': '用途？'}], kind=kind,
                        valid=lambda: True, character_id='aster')
        rows = self.store.db.execute('SELECT request_id,run_id FROM character_interactions').fetchall()
        service.invalidate(run_ids={'affected'})
        for ident, run in rows:
            self.assertEqual(service.get(ident) is None, run == 'affected')
        card = service.list()[0]
        self.assertEqual(service.resume_answer(service.record_answer(card['request_id'], card['revision'], {'q': ['核查']}))['state'], 'answered')

    def unlocked_recorder(self):
        events = []
        def emit(event):
            free = []
            def probe():
                free.append(self.store.lock.acquire(blocking=False))
                if free[0]: self.store.lock.release()
            thread = threading.Thread(target=probe)
            thread.start(); thread.join()
            events.append((event, free[0]))
        return events, emit

    def test_an_approval_that_lapses_while_waiting_emits_expired(self):
        events, emit = self.unlocked_recorder()
        service = InteractionService(self.store, emit=emit, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'approval_expired'):
            service.ask('run', [{'id': 'decision', 'question': '允许？'}], valid=lambda: True, character_id='aster',
                        kind='approval')
        [(pending, _), *rest] = events
        self.assertEqual(rest, [({'request_id': pending['request_id'], 'kind': 'approval', 'state': 'expired'}, True)])
        self.assertEqual(service.get(pending['request_id'])['state'], 'expired')
        service.list()
        self.assertEqual(len(events), 2)


class HarnessPermissionDangerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.addCleanup(self.tmp.cleanup); self.addCleanup(self.store.close)

    def card(self, run_id, request, egress=None):
        """The approval row the harness permission request opened, as it read while pending."""
        from types import MethodType, SimpleNamespace
        from brain.egress import EgressPolicy
        from character_agent.integration import CharacterAgentController
        rows = []
        service = InteractionService(self.store, emit=lambda e: rows.append(service.get(e['request_id'])), wait_seconds=0)
        self.addCleanup(service.close)
        controller = SimpleNamespace(store=self.store, interactions=service, semantic=SimpleNamespace(reply=lambda: None),
                                     server=SimpleNamespace(_turn_trace=None, egress=egress or EgressPolicy()))
        self.store.begin(run_id, 'c' * 32, 'aster', 1)
        MethodType(CharacterAgentController._harness_permission, controller)(
            {'run_id': run_id, 'options': [{'option_id': 'allow-once', 'kind': 'allow_once'}], **request}, 'claude', 'Claude Code')
        [row] = [r for r in rows if r and r['state'] == 'pending']
        return row['data']

    def test_a_dangerous_command_is_marked_with_its_rule_and_a_file_read_is_not(self):
        for name, request, expected in (
                ('claude rm', {'title': 'Bash: rm -rf build', 'kind': None, 'locations': None,
                               'raw_input': {'command': 'rm -rf build'}}, (True, 'rm_recursive')),
                ('acp execute', {'title': '`rm -rf ~/x`', 'kind': 'execute', 'locations': None,
                                 'raw_input': {'command': 'rm -rf ~/x'}}, (True, 'rm_recursive')),
                ('claude read', {'title': 'Read', 'kind': None, 'locations': ['/Users/me/notes.md'],
                                 'raw_input': {'file_path': '/Users/me/notes.md'}}, (False, None)),
                ('acp read', {'title': 'Read notes.md', 'kind': 'read', 'locations': ['/Users/me/notes.md'],
                              'raw_input': {'path': '/Users/me/notes.md'}}, (False, None))):
            with self.subTest(name):
                data = self.card(name, request)
                self.assertEqual((data['dangerous'], data['danger_rule']), expected)

    def test_the_stored_preview_masks_a_secret_in_the_command(self):
        command = 'curl -H "Authorization: Bearer sk-test-1234567890abcdefghij" https://example.test'
        data = self.card('secret', {'title': 'Bash: ' + command, 'kind': None, 'locations': None,
                                    'raw_input': {'command': command}})
        stored = ' '.join(str(row[0]) for row in self.store.db.execute('SELECT data FROM character_interactions'))
        self.assertNotIn('sk-test-1234567890', stored)
        self.assertIn('[已遮蔽:密钥]', data['preview']['raw_input']['command'])


class HarnessPermissionDropScopeTest(unittest.TestCase):
    """A Claude Read of a file the user dropped on her needs no card; another file beside it is refused by name."""
    def setUp(self):
        from types import SimpleNamespace
        from brain.egress import EgressPolicy
        from character_agent.services.workspace import WorkspaceService
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.addCleanup(self.store.close)
        self.workspace = WorkspaceService(Path(self.tmp.name) / 'state')
        self.addCleanup(self.workspace.close)
        self.downloads = Path(self.tmp.name) / 'Downloads'
        self.downloads.mkdir()
        self.dropped = self.downloads / 'HYTu01.txt'
        self.dropped.write_text('hello', encoding='utf-8')
        (self.downloads / 'other.txt').write_text('private', encoding='utf-8')
        self.scope = self.workspace.create_scope(files=[str(self.dropped)])
        self.rows, self.steps = [], []
        self.service = InteractionService(self.store, emit=lambda e: self.rows.append(self.service.get(e['request_id'])),
                                          wait_seconds=0)
        self.addCleanup(self.service.close)
        self.controller = SimpleNamespace(
            store=self.store, interactions=self.service, semantic=SimpleNamespace(reply=lambda: None),
            workspace=self.workspace, server=SimpleNamespace(
                _turn_trace={'turn_id': 'run'}, _traced=lambda trace: True, egress=EgressPolicy(),
                _step=lambda trace, kind, span, **kw: self.steps.append((kind, kw['attrs']))))
        self.store.begin('run', 'c' * 32, 'aster', 1, self.scope['scope_id'])

    def ask(self, request):
        from types import MethodType
        from character_agent.integration import CharacterAgentController
        return MethodType(CharacterAgentController._harness_permission, self.controller)(
            {'run_id': 'run', 'request_id': 'req', 'kind': None,
             'options': [{'option_id': 'allow_once', 'kind': 'allow_once'},
                         {'option_id': 'reject_once', 'kind': 'reject_once'}], **request}, 'claude', 'Claude Code')

    def read(self, path):
        return self.ask({'title': 'Read', 'locations': [str(path)], 'raw_input': {'file_path': str(path)}})

    def test_a_read_of_another_file_beside_it_is_refused_with_the_dropped_paths(self):
        option_id, message = self.read(self.downloads / 'HYTUO1.txt')
        self.assertIsNone(option_id)
        self.assertEqual(message, 'Not a dropped file. The dropped files are: ' + str(self.dropped.resolve()))
        self.assertEqual(self.rows, [])
        self.assertEqual([(kind, attrs['decision'], attrs['by']) for kind, attrs in self.steps],
                         [('approval.decided', 'deny', 'drop_scope')])

    def test_a_read_of_the_dropped_file_after_its_scope_is_revoked_opens_a_card(self):
        self.workspace.revoke_scope(self.scope['scope_id'])
        self.assertIsNone(self.read(self.dropped))
        self.assertEqual([row['state'] for row in self.rows if row][0], 'pending')

    def test_a_dropped_folder_allows_its_readable_files_and_not_its_env_file(self):
        folder = Path(self.tmp.name) / 'project'
        folder.mkdir()
        (folder / 'notes.md').write_text('notes', encoding='utf-8')
        (folder / '.env').write_text('KEY=private', encoding='utf-8')
        scope = self.workspace.create_scope(files=[str(folder)])
        self.store.begin('run-drop', 'd' * 32, 'aster', 1, scope['scope_id'])
        read = lambda path: self.ask({'run_id': 'run-drop', 'title': 'Read', 'locations': [str(path)],
                                      'raw_input': {'file_path': str(path)}})
        self.assertEqual(read(folder / 'notes.md'), 'allow_once')
        self.assertIsNone(read(folder / '.env'))
        self.assertEqual([row['state'] for row in self.rows if row][0], 'pending')

    def test_a_command_in_a_run_with_a_drop_scope_opens_a_card(self):
        self.assertIsNone(self.ask({'title': 'Bash: ls -la ' + str(self.downloads), 'locations': None,
                                    'raw_input': {'command': 'ls -la ' + str(self.downloads)}}))
        self.assertEqual([row['state'] for row in self.rows if row][0], 'pending')
