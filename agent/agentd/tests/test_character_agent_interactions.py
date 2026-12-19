"""The character agent's interaction cards: questions and approvals of a run, and harness permission requests."""
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.interactions import InteractionService, approved
from character_agent.services.store import RunStore


class OwnershipTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')

    def tearDown(self):
        self.store.close(); self.tmp.cleanup()

    def test_a_question_returns_immediately_and_is_answerable_after_two_days(self):
        now = [100.]
        service = InteractionService(self.store, clock=lambda: now[0], wait_seconds=30)
        self.addCleanup(service.close)
        finished = threading.Event(); errors = []
        def ask():
            try:
                service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
            except ValueError as error:
                errors.append(str(error))
            finally: finished.set()
        thread = threading.Thread(target=ask)
        thread.start()
        try:
            self.assertTrue(finished.wait(.2), 'question kept its execution thread')
            self.assertEqual(errors, ['interaction_pending'])
            now[0] += 2 * 86400
            card = service.list()[0]
            self.assertEqual(service.respond(card['request_id'], card['revision'], {'q': ['核查']})['state'], 'answered')
        finally:
            service.close(); thread.join(1)

    def test_questions_and_approvals_inherit_the_run_conversation(self):
        self.store.begin('run-x', 'conversation-x', 'aster', 0)
        events = []
        service = InteractionService(self.store, emit=events.append, wait_seconds=0)
        for kind, error in (('question', 'interaction_pending'), ('approval', 'approval_expired')):
            with self.assertRaisesRegex(ValueError, error):
                service.ask('run-x', [{'id': 'q', 'question': '用途？'}], kind=kind,
                    valid=lambda: True, character_id='aster')
            row = service.get(events[-1]['request_id'])
            self.assertEqual(row['conversation_id'], 'conversation-x')
            self.assertEqual(row['run_id'], 'run-x')
            self.assertEqual(row['generation'], 0)

    def test_failed_dispatch_rearms_interaction_with_higher_generation(self):
        service = InteractionService(self.store, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        row = service.list()[0]
        answered = service.respond(row['request_id'], row['revision'], {'q': ['核查']})
        service.claim(row['request_id'], answered['revision'])
        before = service.get(row['request_id'])
        service.settle(row['request_id'], False)
        rearmed = service.get(row['request_id'])
        self.assertEqual(rearmed['state'], 'answered')
        self.assertGreater(rearmed['generation'], before['generation'])

    def test_answer_receipt_is_stable_when_consumer_delivers_before_response(self):
        def emit(event):
            if event['state'] == 'answered':
                with self.store.lock:
                    self.store.db.execute("UPDATE character_interactions SET state='delivered',answer=NULL,data=NULL WHERE request_id=?",
                                          (event['request_id'],))
                    self.store.db.commit()
        service = InteractionService(self.store, emit=emit, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        row = service.list()[0]
        receipt = service.respond(row['request_id'], row['revision'], {'q': ['核查']})
        self.assertEqual(receipt['answer'], {'answers': {'q': ['核查']}})
        self.assertEqual(receipt['state'], 'answered')
        self.assertEqual(service.get(row['request_id'])['state'], 'delivered')

    def test_answer_is_acknowledged_when_another_turn_delays_continuation(self):
        def busy(ident, revision):
            service.claim(ident,revision)
            service.settle(ident,False)
            raise ValueError('character_busy')
        service=InteractionService(self.store,resume=busy)
        with self.assertRaisesRegex(ValueError,'interaction_pending'):
            service.ask('run',[{'id':'q','question':'用途？'}],valid=lambda:True,character_id='aster')
        row=service.list()[0]
        receipt=service.respond(row['request_id'],row['revision'],{'q':['核查']})
        self.assertEqual(receipt['state'],'answered')
        self.assertTrue(receipt['resume_required'])
        self.assertEqual(receipt['answer'],{'answers':{'q':['核查']}})
        self.assertEqual(service.get(row['request_id'])['answer'],receipt['answer'])

    def test_restart_recovers_resuming_answer(self):
        service = InteractionService(self.store, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        row = service.list()[0]
        answered = service.respond(row['request_id'], row['revision'], {'q': ['核查']})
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
        self.assertEqual(service.respond(card['request_id'], card['revision'], {'q': ['核查']})['state'], 'answered')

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

    def test_dismiss_emits_dismissed_outside_the_lock(self):
        events, emit = self.unlocked_recorder()
        service = InteractionService(self.store, emit=emit, wait_seconds=0)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            service.ask('run', [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        card = service.list()[0]
        with self.assertRaisesRegex(ValueError, 'interaction_version_changed'):
            service.dismiss(card['request_id'], card['revision'] + 1)
        self.assertEqual(len(events), 1)
        service.dismiss(card['request_id'], card['revision'])
        self.assertEqual(events[1:], [({'request_id': card['request_id'], 'kind': 'question', 'state': 'dismissed'}, True)])

    def test_invalidate_emits_invalidated_for_each_deleted_id(self):
        events, emit = self.unlocked_recorder()
        service = InteractionService(self.store, emit=emit, wait_seconds=0)
        for run in ('affected', 'other'):
            for kind, error in (('question', 'interaction_pending'), ('approval', 'approval_expired')):
                with self.assertRaisesRegex(ValueError, error):
                    service.ask(run, [{'id': 'q', 'question': '用途？'}], kind=kind,
                        valid=lambda: True, character_id='aster')
        rows = self.store.db.execute('SELECT request_id,run_id,kind FROM character_interactions').fetchall()
        del events[:]
        service.invalidate(run_ids={'affected'})
        expected = [({'request_id': ident, 'kind': kind, 'state': 'invalidated'}, True)
                    for ident, run, kind in rows if run == 'affected']
        self.assertEqual(sorted(events, key=lambda e: e[0]['request_id']), sorted(expected, key=lambda e: e[0]['request_id']))
        del events[:]
        service.invalidate()
        expected = [({'request_id': ident, 'kind': kind, 'state': 'invalidated'}, True)
                    for ident, run, kind in rows if run == 'other']
        self.assertEqual(sorted(events, key=lambda e: e[0]['request_id']), sorted(expected, key=lambda e: e[0]['request_id']))

    def test_list_emits_expired_for_each_lapsed_role_approval(self):
        events, emit = self.unlocked_recorder()
        service = InteractionService(self.store, emit=emit, clock=lambda: 500)
        for ident, kind, state, expires in (('late', 'approval', 'pending', 400), ('late-answered', 'approval', 'answered', 450),
                                            ('fresh', 'approval', 'pending', 600), ('question', 'question', 'pending', 0)):
            self.store.db.execute("INSERT INTO character_interactions(request_id,run_id,kind,state,revision,data,created_at,expires_at) "
                "VALUES(?,'run',?,?,1,'{}',300,?)", (ident, kind, state, expires))
        self.store.db.commit()
        self.assertEqual(sorted(row['request_id'] for row in service.list()), ['fresh', 'question'])
        self.assertEqual(sorted(events, key=lambda e: e[0]['request_id']), [
            ({'request_id': 'late', 'kind': 'approval', 'state': 'expired'}, True),
            ({'request_id': 'late-answered', 'kind': 'approval', 'state': 'expired'}, True)])
        del events[:]
        service.list()
        self.assertEqual(events, [])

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

    def test_approved_tells_a_refused_card_from_a_lapsed_or_dismissed_one(self):
        def answered(outcome):
            def emit(event):
                if event['state'] != 'pending':
                    return
                row = service.get(event['request_id'])
                if outcome == 'dismiss':
                    service.dismiss(row['request_id'], row['revision'])
                elif outcome != 'expire':
                    service.respond(row['request_id'], row['revision'], {'decision': [outcome]})
            service = InteractionService(self.store, emit=emit, wait_seconds=0 if outcome == 'expire' else 5)
            self.addCleanup(service.close)
            return approved(service, 'run', '取消提醒：喝水', {}, valid=lambda: True, character_id='aster')
        self.assertEqual({outcome: answered(outcome) for outcome in ('允许', '拒绝', 'expire', 'dismiss')},
                         {'允许': 'allowed', '拒绝': 'denied', 'expire': 'expired', 'dismiss': 'dismissed'})

    def test_approval_wait_returns_on_wake_without_sleep_loop(self):
        service = InteractionService(self.store, wait_seconds=30)
        wake = mock.Mock(); waits = []
        def wait(timeout):
            waits.append(timeout)
            row = service.list()[0]
            service.respond(row['request_id'], row['revision'], {'decision': ['允许']})
            return True
        wake.wait.side_effect = wait
        with mock.patch('character_agent.services.interactions.threading.Event', return_value=wake), \
                mock.patch('character_agent.services.interactions.time.sleep') as sleep:
            result = service.ask('run', [{'id': 'decision', 'question': '允许？'}], valid=lambda: True, character_id='aster', kind='approval')
        self.assertEqual(result['answers'], {'decision': ['允许']})
        self.assertEqual(len(waits), 1)
        self.assertEqual(waits[0], .5)
        wake.clear.assert_not_called()
        sleep.assert_not_called()

    def test_invalid_run_stops_approval_wait_within_one_second(self):
        waiting, cancelled, finished = threading.Event(), threading.Event(), threading.Event()
        errors = []
        def emit(event):
            if event['state'] != 'pending':
                return
            wake = service.live[event['request_id']][0]
            wait = wake.wait
            def observed_wait(timeout):
                waiting.set()
                return wait(timeout)
            wake.wait = observed_wait
        service = InteractionService(self.store, emit=emit, wait_seconds=30)
        def ask():
            try:
                service.ask('run', [{'id': 'decision', 'question': '允许？'}],
                    valid=lambda: not cancelled.is_set(), character_id='aster', kind='approval')
            except ValueError as error: errors.append(str(error))
            finally: finished.set()
        worker = threading.Thread(target=ask)
        worker.start()
        try:
            self.assertTrue(waiting.wait(1))
            cancelled.set()
            self.assertTrue(finished.wait(1), 'invalid run left answer wait blocked')
            self.assertEqual(errors, ['interaction_cancelled'])
            self.assertEqual(service.live, {})
        finally:
            service.close(); worker.join(1)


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

    def test_the_stored_preview_follows_the_masking_switch_and_counts(self):
        from brain.egress import EgressPolicy
        command = 'curl -H "Authorization: Bearer sk-test-1234567890abcdefghij" https://example.test'
        request = {'title': 'Bash: ' + command, 'kind': None, 'locations': None, 'raw_input': {'command': command}}
        egress = EgressPolicy()
        self.card('masked', request, egress)
        self.assertEqual(egress.redactions['key'], 2)
        data = self.card('plain', request, EgressPolicy(redact=False))
        self.assertEqual((data['preview']['title'], data['preview']['raw_input']['command']), ('Bash: ' + command, command))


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

    def test_a_read_of_the_dropped_file_is_allowed_without_a_card(self):
        self.assertEqual(self.read(self.dropped), 'allow_once')
        self.assertEqual(self.rows, [])
        self.assertEqual(self.steps, [('approval.decided', {'request_id': 'req', 'kernel': 'claude', 'tool': 'Read',
                                                            'decision': 'allow', 'by': 'drop_scope'})])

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

    def test_a_read_in_a_chosen_folder_opens_a_card(self):
        scope = self.workspace.create_scope([str(self.downloads)])
        self.store.begin('run-folder', 'd' * 32, 'aster', 1, scope['scope_id'])
        self.assertIsNone(self.ask({'run_id': 'run-folder', 'title': 'Read', 'locations': [str(self.dropped)],
                                    'raw_input': {'file_path': str(self.dropped)}}))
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
