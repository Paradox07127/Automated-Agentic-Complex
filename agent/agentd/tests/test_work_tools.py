"""What she hands over, a word into it and its end, through the two tools a chat has for them."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import sys
import threading
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import control_panel
from character_agent.harness import claude_runner
from daemon.line import Message
from infra import plugins
from character_agent.services.knowledge import KnowledgeService
from character_agent.services.memory_pipeline import MemoryPipeline
from character_agent.services.orchestration import OrchestrationTurn
from character_agent.services.work import SENT, UNPRESSED, WAITING
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from daemon.agentd_server import AgentdServer
from models.plugin_state import collect
from sessions.events import normalize_claude
from sessions.own import SessionManager
from support import FakeProcess, enable_plugins, fetch, give_stores, HANG, dev_character, link_dir, model_services, until
from test_character_agent_runtime import FakeSession
from test_character_agent_runtime import chat
from test_session_titles import claude, lines, result, stop, tool


class WorkToolTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "personal_agent")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook', 'ui')
        self.server._stopped.set(); self.server._ticker.join(2)  # it would tell ended work in a run that takes a test's release
        self.db = give_stores(self, self.server, self.root)
        self.server.egress = EgressPolicy()
        model_services(self.server, self.root, self.db)
        self.server.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.server.server_close)
        self.controller.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        for backend in ('ClaudeBackend', 'CodexBackend'): self.enterContext(patch('sessions.own.' + backend, FakeProcess))
        workers = self.server.sessions = SessionManager(self.server.broker, self.server.announce, self.root, 'http://127.0.0.1:48810', 'hook', store=self.db)
        workers.on_job_turn = self.controller.job_runner.coding_turn_ended
        self.addCleanup(workers.close, 0)
        self.addCleanup(self.server.broker.cancel_all)
        self.project = self.root / 'Endfield'
        self.project.mkdir()
        self.controller.store.begin('chat-run', self.server.history.conversations.active, self.server.character, 1)

    def factory(self, definitions):
        session = FakeSession(lambda *args: self.script(*args)); self.sessions.append(session)
        return session

    def settled(self):
        deadline = time.monotonic() + HANG
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertFalse(self.server._live_lines)

    def tool(self, name, said='处理一下', run='chat-run', **args):
        turn = OrchestrationTurn(self.controller, said, self.controller.settings.snapshot(), self.server.character, None, run)
        turn.open(lambda: True)
        return turn.call(name, args)

    def test_a_tool_whose_feature_went_off_during_the_turn_offers_no_collaboration(self):
        enable_plugins(self, 'card_game')
        offered = []
        turn = OrchestrationTurn(self.controller, '打牌', self.controller.settings.snapshot(), self.server.character, None, 'chat-run',
                                 live_offer=lambda: offered.append(1) or {})
        turn.open(lambda: True)
        with patch.dict(plugins.resolved, {'card_game': False}):
            self.assertEqual(turn.call('card_table', {'action': 'deal'})['error']['code'], 'plugin_off')
        self.assertEqual(offered, [])

    def start(self, said='修一下这个项目的断线问题', **args):
        return self.tool('work_start', said, **{'title': '修断线', 'instruction': '修复断线，运行测试并汇报结果', **args})

    def test_a_turn_stopped_while_the_folder_is_looked_for_hands_nothing_over(self):
        turn = OrchestrationTurn(self.controller, '修一下', self.controller.settings.snapshot(), self.server.character, None, 'chat-run')
        runs = [True]
        turn.open(lambda: runs[0])

        def found(part, value):
            runs[0] = False
            return {'cwd': str(self.project), 'matched': 'project'}
        with patch('character_agent.services.work.WorkTurn._folder', found):
            self.assertEqual(turn.call('work_start', {'title': '修断线', 'instruction': '修复断线', 'engine': 'codex', 'folder': 'Endfield'}),
                             {'error': {'code': 'run_cancelled'}})
        self.assertEqual((self.controller.jobs.store.list(limit=None), self.server.broker.pending()), ([], []))

    def manage(self, action, said='', **args):
        return self.tool('work_manage', said, action=action, **args)

    def worker(self, ident):
        """The session that does the work, once it was sent it."""
        def begun():
            session = self.server.sessions.of_job(ident)
            return session and session.backend and session.backend.sent and session
        return until(self, begun, HANG)

    def source(self):
        enable_plugins(self, 'coding_sessions')
        self.server.share_agent_sessions = True
        self.server.coding.follow(True)
        self.enterContext(patch.dict(os.environ, CLAUDE_CONFIG_DIR=str(self.root)))
        path = self.root / 'projects' / 'demo' / 'a.jsonl'
        path.parent.mkdir(parents=True)
        body = {'hook_event_name': 'UserPromptSubmit', 'cwd': str(self.project), 'session_id': 'a', 'prompt': 'Find the leak'}
        self.server.observe_agent_event(normalize_claude(body), body)
        self.server.registry.set_title(('claude', 'a'), 'Upload review', named=True)
        end = stop('a')
        end['message']['content'][0]['text'] = 'Found it for a@example.com'
        many = 'pytest ' + ' '.join(f'test_case_{i}.py' for i in range(900))
        path.write_bytes(lines(claude('a', body['prompt']), claude('a', [
            tool('1', 'Edit', file_path='upload.py'), tool('2', 'Bash', command='pytest -q'),
            tool('more', 'Bash', command=many), tool('3', 'TaskCreate', subject='Fix the retry')], type='assistant'),
            claude('a', [result('1', 'Done'), result('2', '1 failed', True)]),
            claude('a', [result('3', 'Created')], toolUseResult={'task': {'id': '3'}}), end))
        self.server.registry.ingest(normalize_claude({**body, 'hook_event_name': 'Stop'}))
        return path

    def test_only_the_engine_gets_the_source_turn_and_only_on_its_first_turn(self):
        self.source()
        self.server.registry.ingest(normalize_claude({'hook_event_name': 'UserPromptSubmit', 'session_id': 'b', 'cwd': str(self.root)}))
        before = self.server.feed.seq
        work = self.start(from_session='claude:a', instruction='Continue the fix')
        self.assertEqual(work['state'], WAITING)
        ident = work['work_id']
        rows = fetch(self.server, 'GET', '/coding-sessions')[1]['sessions']
        self.assertEqual({row['id']: row['work_id'] for row in rows}, {'claude:a': ident, 'claude:b': None})
        with patch.dict(plugins.resolved, personal_agent=False):  # no page of hers is there to open it on
            [list_row] = [row for row in fetch(self.server, 'GET', '/coding-sessions')[1]['sessions'] if row['id'] == 'claude:a']
            self.assertEqual((list_row['work_id'], fetch(self.server, 'GET', '/coding-sessions/claude:a')[1]['session']['work_id']), (None, None))
        [card] = self.server.broker.pending()
        self.assertEqual(card['dispatch']['prompt'], 'Continue the fix')
        def notified(since):
            return ('external', 'claude:a') in [(e['data']['kind'], e['data']['session_id'])
                                                for e in self.server.feed.since(since) if e['event'] == 'session']
        self.assertTrue(notified(before))
        self.allow(mode='workspace_write')
        session = self.worker(ident)
        self.assertEqual((session.target, session.cwd), ('claude', str(self.project)))
        [prompt] = session.backend.sent
        self.assertLessEqual(len(prompt.removesuffix('Continue the fix')), 12000)
        parts = ['Claude Code', 'Upload review', 'Find the leak', 'Found it', 'upload.py', 'pytest -q', 'Fix the retry', 'Continue the fix']
        self.assertEqual(sorted(parts, key=prompt.index), parts)
        for words in ('git status', 'git diff', 'log', 'failed', 'unknown'):
            self.assertIn(words, prompt)
        self.assertNotIn('a@example.com', prompt)
        manager = self.server.sessions
        self.assertEqual([line['text'] for line in manager.lines(session.session_id, 0)[0]], ['Continue the fix'])
        payload = self.controller.jobs.store.get(ident, private=True)['payload']
        self.assertEqual(payload['from_session'], 'claude:a')
        hook = {'hook_event_name': 'UserPromptSubmit', 'session_id': session.native_id, 'prompt': prompt}
        self.server.observe_agent_event(normalize_claude(hook), hook)
        self.assertFalse(self.server.coding.has_prompt(('claude', session.native_id)))
        before_end = self.server.feed.seq
        manager.turn_ended(session, 'completed', 'done')
        self.assertTrue(notified(before_end))
        for words in ('Find the leak', 'Upload review', 'Fix the retry'):
            self.assertNotIn(words, str(payload))
            self.assertNotIn(words, str(self.server.feed.since(before)))
        self.server.share_agent_sessions = False
        self.manage('send', said='Run again', work_id=ident)
        until(self, lambda: len(session.backend.sent) == 2)
        self.assertEqual(session.backend.sent[1], 'Run again')

    def test_an_unknown_or_busy_session_starts_nothing_even_with_another_engine(self):
        self.source()
        with self.subTest('unknown'):
            self.assertEqual(self.start(from_session='claude:other'), {'error': {'code': 'unknown_session'}})
        for name in ('UserPromptSubmit', 'PermissionRequest'):
            with self.subTest(name):
                self.server.registry.ingest(normalize_claude({'hook_event_name': name, 'session_id': 'a'}))
                self.assertEqual(self.start(from_session='claude:a', engine='codex'), {'error': {'code': 'session_busy'}})
        self.assertEqual((len(self.controller.jobs.store.list()), len(self.server.broker.pending())), (0, 0))

    def test_approval_cannot_start_work_if_the_source_is_no_longer_available(self):
        path = self.source()
        for change in ('busy', 'excluded', 'unshared', 'missing'):
            with self.subTest(change=change):
                work = self.start(from_session='claude:a', engine='codex', folder=str(self.project))
                [card] = self.server.broker.pending()
                if change == 'busy':
                    self.server.registry.ingest(normalize_claude({'hook_event_name': 'UserPromptSubmit', 'session_id': 'a'}))
                elif change == 'excluded':
                    self.server.stored_blacklist().add('titles', 'Upload review')
                elif change == 'unshared':
                    self.server.share_agent_sessions = False
                else:
                    path.unlink()
                self.server.broker.decide(card['request_id'], card['generation'], 'allow')
                store = self.controller.jobs.store
                ident = work['work_id']
                until(self, lambda: store.get(ident)['state'] == 'failed' or self.server.sessions.of_job(ident))
                self.server.registry.ingest(normalize_claude({'hook_event_name': 'Stop', 'session_id': 'a'}))
                self.server.stored_blacklist().remove('titles', 'Upload review')
                self.server.share_agent_sessions = True
                self.assertIsNone(self.server.sessions.of_job(ident))
                self.assertEqual(store.get(ident)['result'], {'reason': 'source_unavailable', 'reply': '读不到那个会话了，没有开始'})

    def test_a_source_taken_back_while_the_engine_starts_does_not_reach_it(self):
        self.source()
        self.controller.workspace.allow_folder(str(self.project), 'workspace_write')
        opened, store, sent = FakeProcess.__init__, self.controller.jobs.store, []
        for change in ('unshared', 'forgotten'):
            with self.subTest(change=change):
                def starts(backend, manager, session):
                    opened(backend, manager, session)
                    if change == 'unshared':
                        self.server.share_agent_sessions = False
                    else:
                        self.server.coding.clear()
                with patch.object(FakeProcess, '__init__', starts), patch.object(FakeProcess, 'send', lambda _, text: sent.append(text)):
                    ident = self.start(from_session='claude:a', engine='codex')['work_id']
                    until(self, lambda: sent or store.get(ident)['state'] == 'failed')
                self.assertEqual(sent, [])
                self.assertEqual(store.get(ident)['result'], {'reason': 'source_unavailable', 'reply': '读不到那个会话了，没有开始'})
                self.server.share_agent_sessions = True

    def test_a_retry_before_the_engine_read_anything_reads_the_log_afresh(self):
        path = self.source()
        self.controller.workspace.allow_folder(str(self.project), 'workspace_write')
        with patch.object(FakeProcess, 'send', lambda backend, text: backend.sent.append(text)):
            work = self.start(from_session='claude:a', engine='codex')
            self.assertEqual(work['state'], 'running')
            session = self.worker(work['work_id'])
        self.assertIn('Find the leak', session.backend.sent[0])
        self.server.sessions.turn_ended(session, 'failed', 'offline')
        path.write_bytes(lines(claude('a', 'Review the patch'), stop('a')))
        self.controller.job_runner.resume_job(work['work_id'])
        until(self, lambda: len(session.backend.sent) == 2)
        self.assertIn('Review the patch', session.backend.sent[1])
        self.assertNotIn('Find the leak', session.backend.sent[1])

    def test_concurrent_requests_for_the_same_work_share_one_submission(self):
        turn = OrchestrationTurn(self.controller, '整理', self.controller.settings.snapshot(), self.server.character, None, 'chat-run')
        turn.open(lambda: True)
        args = {'title': '整理', 'instruction': '整理资料'}
        started, repeated = threading.Event(), threading.Event()
        submit = self.controller.submit_job
        def held(*args, **kwargs):
            if started.is_set():
                repeated.set()
            started.set()
            repeated.wait(.2)
            return submit(*args, **kwargs)
        with patch.object(self.controller.jobs, 'start'), patch.object(self.controller, 'submit_job', held), ThreadPoolExecutor(2) as pool:
            first = pool.submit(turn.call, 'work_start', args, 'one')
            self.assertTrue(started.wait(HANG))
            second = pool.submit(turn.call, 'work_start', args, 'two')
            self.assertEqual(first.result(), second.result())
        self.assertEqual([job['job_id'] for job in self.controller.jobs.store.list()], [first.result()['work_id']])

    def test_on_windows_a_folder_named_as_a_stream_or_with_a_trailing_dot_of_a_secret_one_is_rejected(self):
        from character_agent.services.work import WorkTurn
        from infra.platform import windows_name_alias
        from sessions import danger
        project = self.root / 'project'; project.mkdir()
        # On macOS folders of these names; on NTFS the first opens project, the second .ssh.
        aliases = [self.root / 'project::$INDEX_ALLOCATION', self.root / '.ssh.']
        for path in aliases:
            path.mkdir(exist_ok=True)
        with patch.object(danger, 'name_alias', windows_name_alias), \
                patch.dict(os.environ, {'HOME': str(self.root), 'USERPROFILE': str(self.root)}):
            for path in aliases:
                with self.subTest(path.name), self.assertRaisesRegex(ValueError, 'invalid_folder'):
                    WorkTurn._directory(str(path))
            self.assertEqual(WorkTurn._directory(str(project)), str(project))

    def test_a_folder_that_holds_secrets_the_whole_disk_or_nothing_is_refused(self):
        gcloud = self.root / '.config' / 'gcloud'
        for folder in (self.root / '.ssh', gcloud / 'configurations'):
            folder.mkdir(parents=True)
        for link, target in (('safe-link', '.ssh'), ('cloud-link', '.config/gcloud')):
            link_dir(self.root / link, self.root / target)
        (self.root / 'plain.txt').write_text('x', encoding='utf-8')
        names = ('.ssh', 'safe-link', 'plain.txt', 'missing', '.config/gcloud', '.config/gcloud/configurations',
                 '.CONFIG/GCloud', 'cloud-link')
        with patch.dict(os.environ, {'HOME': str(self.root), 'USERPROFILE': str(self.root)}):
            for folder in (self.root.anchor, str(self.root.parent), *(str(self.root / name) for name in names)):
                for engine in ({}, {'engine': 'codex'}):
                    with self.subTest(folder, **engine):
                        self.assertEqual(self.start(folder=folder, **engine), {'error': {'code': 'invalid_folder'}})
        self.assertEqual(self.server.broker.pending(), [])

    def test_work_in_the_home_folder_asks_each_time_and_its_yes_is_for_that_work_alone(self):
        with patch.dict(os.environ, {'HOME': str(self.root), 'USERPROFILE': str(self.root)}):
            for spelled in (str(self.root), str(self.root).swapcase()):
                if not Path(spelled).is_dir(): continue  # a disk that tells the case of names apart
                self.assertEqual(self.start(engine='codex', folder=spelled, changes_files=True)['state'], WAITING)
                self.assertEqual(self.allow(mode='workspace_write'), ('workspace_write', 'workspace_write'))
            with patch.object(self.controller.jobs, 'start'), patch.object(self.controller.approvals, 'ask', return_value=('allowed', None)) as card:
                jobs = [self.controller.jobs.store.get(self.start(folder=str(self.root))['work_id'], private=True) for _ in range(2)]
            self.assertEqual(card.call_count, 2)
            for job in jobs:
                self.assertEqual(self.controller.workspace.get_scope(job['payload']['scope_id'])['roots'], [{'path': str(self.root)}])
            # The yes to one piece of work opens neither the home folder nor a folder in it to the next.
            self.assertEqual(self.controller.workspace.folders(), [])
            self.assertEqual(self.start(engine='codex', folder=str(self.project))['state'], WAITING)

    def test_a_folder_asks_once_and_again_after_the_user_took_it_back(self):
        first = self.start(engine='codex', folder=str(self.project))
        self.assertEqual((first['state'], self.server.sessions.sessions), ('waiting for the user', {}))
        [card] = self.server.broker.pending()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow', mode='workspace_write')
        began = [self.worker(first['work_id'])]
        scope = self.controller.workspace.folder_scope(str(self.project))
        inside = self.project / 'web'; inside.mkdir()
        second = self.start(engine='claude', folder=str(inside), title='登录 密码：hunter22secret', instruction='用 密码：hunter22secret 登录')
        began.append(self.worker(second['work_id']))
        self.assertEqual(self.controller.jobs.store.get(second['work_id'])['title'], '登录 密码：[已遮蔽:密钥]')
        self.assertEqual(began[-1].backend.sent, ['用 密码：[已遮蔽:密钥] 登录'])
        self.assertEqual((second['state'], second['mode'], [session.mode for session in began]), ('running', 'workspace_write', ['workspace_write'] * 2))
        self.assertEqual(self.server.broker.pending(), [])
        self.controller.workspace.revoke_scope(scope['scope_id'])
        self.assertEqual(self.start(engine='codex', folder='Endfield')['state'], 'waiting for the user')

    def test_the_card_for_a_folder_closes_when_tasks_are_switched_off_and_nothing_starts(self):
        answers = []
        asking = threading.Thread(target=lambda: answers.append(self.start(folder=str(self.project))), daemon=True)
        asking.start()
        [card] = until(self, self.server.broker.pending)
        self.controller.take_jobs(False)
        asking.join(HANG)
        self.assertEqual((answers, self.server.broker.pending()), ([{'error': {'code': 'plugin_off'}}], []))
        self.assertEqual(self.start(engine='codex', folder=str(self.project)), {'error': {'code': 'plugin_off'}})
        self.assertEqual((self.server.broker.pending(), self.controller.workspace.folders()), ([], []))

    def allow(self, **mode):
        [card] = self.server.broker.pending()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow', **mode)
        return card['dispatch']['mode'], self.worker(card['request_id']).mode

    def test_a_yes_that_chose_no_mode_covers_that_work_alone_and_only_reads(self):
        self.start(engine='codex', folder=str(self.project), changes_files=True)
        self.assertEqual(self.allow(), ('workspace_write', 'read_only'))
        self.assertEqual(self.start(engine='codex', folder=str(self.project))['state'], WAITING)

    def test_work_that_must_change_files_asks_again_in_a_folder_the_user_lets_it_only_read(self):
        self.start(engine='codex', folder=str(self.project))
        self.assertEqual(self.allow(mode='read_only'), ('read_only', 'read_only'))
        self.assertEqual(self.start(engine='codex', folder=str(self.project))['mode'], 'read_only')
        self.assertEqual(self.start(engine='codex', folder=str(self.project), changes_files=True)['state'], WAITING)
        self.assertEqual(self.allow(mode='workspace_write'), ('workspace_write', 'workspace_write'))
        self.assertEqual(self.start(engine='codex', folder=str(self.project), changes_files=True)['mode'], 'workspace_write')

    def test_what_the_user_chose_for_a_folder_is_not_changed_by_a_later_choice_for_the_one_around_it(self):
        inside, workspace = self.project / 'web', self.controller.workspace
        inside.mkdir()
        workspace.allow_folder(str(inside), 'workspace_write')
        workspace.allow_folder(str(self.project), 'read_only')
        workspace.create_scope([str(inside)])  # attached to a chat since: it chose no mode
        self.assertEqual([self.start(engine='codex', folder=str(folder))['mode'] for folder in (inside, self.project)],
                         ['workspace_write', 'read_only'])

    def test_her_own_work_in_a_folder_asks_once_and_reads_that_folder(self):
        with patch.object(self.controller.jobs, 'start'), patch.object(self.controller.approvals, 'ask') as card:
            card.return_value = 'denied', '先别动它'
            self.assertEqual(self.start(folder=str(self.project))['error'], {'code': 'user_declined', 'retryable': False, 'user_said': '先别动它'})
            card.return_value = 'allowed', None
            ids = [self.start(folder=str(self.project), title=title)['work_id'] for title in ('整理', '汇总')]
        self.assertEqual(card.call_count, 2)
        jobs = [self.controller.jobs.store.get(ident, private=True) for ident in ids]
        for job in jobs:
            self.assertEqual(self.controller.workspace.get_scope(job['payload']['scope_id'])['roots'], [{'path': str(self.project)}])

    def test_a_folder_name_nobody_knows_or_two_folders_have_starts_nothing(self):
        other = self.root / 'copy' / 'Endfield'; other.mkdir(parents=True)
        self.controller.workspace.create_scope([str(self.project)])
        self.assertEqual(self.start(engine='codex', folder='Endfeild'), {'error': {'code': 'unknown_folder', 'known': ['Endfield']}})
        self.controller.workspace.create_scope([str(other)])
        self.assertEqual(self.start(engine='codex', folder='endfield')['error'],
                         {'code': 'which_folder', 'candidates': sorted([str(self.project), str(other)])})
        self.assertEqual(self.server.broker.pending(), [])

    def working(self, steers=True, **args):
        """Her job as it runs: each run waits for a release, then hands in what its request says last."""
        gate, begun = threading.Semaphore(0), threading.Semaphore(0)
        def script(session, prompt, options):
            session.steer = lambda text, **_: (session.steers.append(text), (steers, None if steers else 'x'))[1]
            begun.release()
            while not gate.acquire(timeout=.01) and not options['cancelled'](): pass
            if '蓝色' in prompt: yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
            yield {'type': 'result', 'success': not options['cancelled'](), 'text': prompt[-200:], 'usage': {}}
        self.script = script
        self.addCleanup(lambda: [gate.release() for _ in range(9)])
        ident = self.start(said='写周报', title='周报', instruction='写周报', **args)['work_id']
        self.assertTrue(begun.acquire(timeout=HANG))
        return ident, gate, begun

    def ended(self, ident, state='done'):
        until(self, lambda: self.manage('read', work_id=ident)['state'] == state, HANG)
        return self.manage('read', work_id=ident)

    def test_a_dispatched_job_uses_the_chosen_acp_agent_even_when_automatic_work_uses_pi(self):
        self.controller.settings.save({'backend': 'acp', 'runtime_source': 'local', 'acp_agent': 'goose', 'model': 'chosen'})
        self.assertEqual(self.controller.engine.config(background=True)['backend'], 'pi')
        job = self.controller.submit_job('整理', '整理资料', '整理资料')
        self.ended(job['job_id'])
        run = self.controller.store.get(job['run_id'])
        self.assertEqual((run['backend'], run['model']), ('acp', 'chosen'))
        with patch.object(self.controller.engine, 'route_error', return_value='pi_connection_missing'):
            self.assertEqual(self.controller.engine.public()['routes']['background']['error'], 'acp_agent_unlockable')
            self.assertTrue(collect(self.server)['personal_agent']['account']['ready'])
            self.controller.job_runner.resume_job(job['job_id'], text='继续')
            self.ended(job['job_id'])
        self.assertEqual(self.server.usage.today()['by_channel']['acp_existing_login']['input_tokens'], 4)

    def test_a_file_claude_finishes_after_its_reply_is_on_the_chat_line_and_in_work(self):
        self.server.say(Message('整理资料'))
        self.settled()
        session = self.sessions[-1]
        run = session.calls[0]['run_id']
        runner = claude_runner.ClaudeRunner({'native_tools': True, 'workspace_dir': str(self.project)}, {})
        runner.asker, runner.emit = run, session.on_own_turn
        report, table = self.project / 'report.md', self.project / 'table.csv'
        for file in (report, table): file.write_text('done', encoding='utf-8')
        runner.cli_message({'type': 'assistant', 'message': {'content': [
            {'type': 'tool_use', 'name': 'Write', 'id': 'write', 'input': {'file_path': report.name}},
            {'type': 'tool_use', 'name': 'Edit', 'id': 'failed', 'input': {'file_path': 'missing.md'}},
            {'type': 'tool_use', 'name': 'Bash', 'id': 'shell', 'input': {'command': 'make table.csv'}}]}})
        runner.cli_message({'type': 'user', 'message': {'content': [
            {'type': 'tool_result', 'tool_use_id': name, 'is_error': name == 'failed'} for name in ('write', 'failed', 'shell')]}})
        runner.cli_message({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': '写好了，还有 table.csv'}]}})
        runner.cli_message({'type': 'result', 'origin': {'kind': 'task-notification'}, 'num_turns': 1})
        with patch.object(self.server, '_must_wait', return_value=False):
            self.server._tell_own_turns(self.controller.runtime.own_turns)
        self.settled()
        topic = self.server.history.conversations.active
        turns = fetch(self.server, 'GET', f'/conversations/{topic}/turns')[1]['turns']
        self.assertEqual([[f['absolute_path'] for f in turn.get('files', [])] for turn in turns], [[str(report), str(table)]] * 2)
        [work] = fetch(self.server, 'GET', '/work')[1]['work']
        self.assertEqual([(f['run_id'], f['absolute_path']) for f in work['files']], [(run, str(report)), (run, str(table))])

    def test_a_word_joins_running_work_and_stays_in_it_when_it_goes_on(self):
        ident, gate, begun = self.working()
        sent = self.manage('send', said='标题改成蓝色', text='文档标题用蓝色')
        self.assertEqual((sent['work_id'], sent['state'], sent['message']), (ident, 'running', SENT['joined']))
        [steer] = self.sessions[-1].steers
        self.assertTrue(steer.endswith('标题改成蓝色\n文档标题用蓝色'))
        gate.release()
        self.ended(ident)
        self.assertEqual(len(self.sessions), 1)
        self.assertEqual(self.manage('send', said='再短一点')['message'], SENT['resumed'])
        self.assertTrue(begun.acquire(timeout=HANG)); gate.release()
        result = self.ended(ident)['result']
        self.assertLess(result.index('标题改成蓝色'), result.index('再短一点'))

    def test_read_marks_only_the_parts_of_a_work_result_it_left_out(self):
        files = [{'absolute_path': f'report-{i}.txt'} for i in range(15)]
        for size, count in ((4000, 12), (4001, 12), (4000, 13), (4001, 15)):
            with self.subTest(size=size, count=count):
                self.script = lambda *_: iter([{'type': 'result', 'success': True, 'text': 'a' * size}])
                ident = self.start()['work_id']
                self.ended(ident)
                with patch.object(self.controller.workspace, 'written', return_value={'run': files[:count]}):
                    result = self.manage('read', work_id=ident)
                self.assertEqual(result['result'], 'a' * 4000)
                self.assertEqual(result['files'], [file['absolute_path'] for file in files[:12]])
                self.assertIs(result.get('result_truncated'), True if size > 4000 else None)
                self.assertEqual(result.get('files_omitted'), count - 12 if count > 12 else None)

    def test_work_is_done_and_says_which_file_the_user_asked_for_by_name_was_not_found(self):
        written = []
        def script(session, prompt, options):
            for name in written: yield from session.use(options, 'artifact_write', {'path': name, 'content': 'x'})
            yield {'type': 'result', 'success': True, 'text': '写好了'}
        self.script = script
        named = {'title': '周报', 'instruction': '写周报', 'files': ['周报.md', '数据.csv']}
        whole = self.start(**{**named, 'files': []})['work_id']
        self.assertEqual(self.ended(whole)['result'], '写好了')
        written.append('周报.md')
        lacks = self.start(**named)['work_id']
        ended = self.ended(lacks)
        self.assertIn('数据.csv', ended['result']); self.assertNotIn('周报.md', ended['result'])
        self.assertEqual({row['id']: (row['state'], row['files_missing']) for row in fetch(self.server, 'GET', '/work')[1]['work']},
                         {whole: ('done', False), lacks: ('done', True)})
        self.assertEqual([work['state'] for work in self.server._ended_work() if work['job_id'] == lacks], ['succeeded'])
        written.append('数据.csv')
        self.assertEqual(self.ended(self.start(**named)['work_id'])['result'], '写好了')
        written.clear()
        for more, told in (({}, True), ({'files': ['周报.md']}, False)):
            generation = self.controller.jobs.store.get(lacks)['generation']
            self.manage('send', said='接着做', work_id=lacks, **more)
            until(self, lambda: self.controller.jobs.store.get(lacks)['generation'] > generation, HANG)
            self.assertEqual('数据.csv' in self.ended(lacks)['result'], told)

    def test_a_word_into_running_work_changes_the_files_it_is_asked_for_until_it_is_taken_back(self):
        jobs, store = self.controller.jobs.store, self.controller.store
        for taken_back in (False, True):
            with self.subTest(taken_back=taken_back):
                ident, gate, begun = self.working(files=['数据.csv'])
                store.begin(f'adds-{taken_back}', 'other', self.server.character, 0)
                self.manage('send', said='不要表格了', work_id=ident, files=[], run=f'adds-{taken_back}')
                if taken_back:
                    with store.lock, jobs.lock, jobs.db: jobs.take_back({f'adds-{taken_back}'}, store)
                gate.release()
                self.ended(ident)
                self.assertEqual((jobs.get(ident)['result']['validation'] or {}).get('missing'), ['数据.csv'] if taken_back else None)

    def test_a_word_running_work_cannot_take_makes_it_go_on_once_it_is_done(self):
        for dropped in (False, True):
            with self.subTest(dropped=dropped):
                ident, gate, begun = self.working(steers=dropped)
                sent = self.manage('send', said='标题改成蓝色', work_id=ident)
                self.assertEqual(sent['message'], SENT['joined' if dropped else 'later'])
                if dropped:
                    [(_, runtime)] = self.controller._background_runtimes.values()
                    runtime._steers_dropped(runtime.active, self.sessions[-1].steers)
                gate.release()
                self.assertTrue(begun.acquire(timeout=HANG), 'the work did not go on')
                gate.release()
                self.assertIn('标题改成蓝色', self.ended(ident)['result'])
                self.assertEqual(self.controller.jobs.store.get(ident)['generation'], 1)

    def test_taking_back_what_an_added_word_came_from_takes_that_word_alone_out_of_the_work(self):
        jobs, store = self.controller.jobs.store, self.controller.store
        def added(number, ident, said='标题改成蓝色'):
            fact, run = self.server.memory.add(f'喜欢蓝色 {number}', 'asserted_by_user'), f'adding-{number}'
            store.begin(run, self.server.history.conversations.active, self.server.character, 0)
            store.finish(run, 'completed', dependencies=[{'source': 'memory', 'id': fact, 'version': 1}])
            sent = self.manage('send', said=said, text='用她记得的蓝色', work_id=ident, run=run)['message']
            return sent, lambda: (self.server.memory.delete(fact), self.server._memories_changed([fact]))
        def kept(ident, state):
            self.assertEqual((jobs.get(ident)['state'], jobs.get(ident)['title']), (state, '周报'))
            rows = [store.db.execute('SELECT data FROM character_checkpoints'), self.server.memory.db.execute('SELECT title FROM tasks')]
            left = str([tuple(row) for found in rows for row in found]) + str(jobs.get(ident, private=True)['payload'])
            self.assertIn('写周报', left); self.assertNotIn('蓝色', left)

        def goes_on(ident, gate, begun):
            self.assertEqual(self.manage('send', said='接着做', work_id=ident)['message'], SENT['resumed'])
            self.assertTrue(begun.acquire(timeout=HANG)); gate.release(2)  # a stopped run may still take one
            self.ended(ident)
            prompt = self.sessions[-1].calls[-1]['prompt']
            self.assertIn('接着做', prompt); self.assertNotIn('蓝色', prompt)

        with self.subTest('the run under way has read it'):
            ident, gate, begun = self.working()
            sent, take_back = added(1, ident)
            self.assertEqual(sent, SENT['joined'])
            take_back()
            kept(ident, 'interrupted')
            goes_on(ident, gate, begun)
        with self.subTest('the run under way has not read it'):
            ident, gate, begun = self.working(steers=False)
            sent, take_back = added(2, ident)
            self.assertEqual(sent, SENT['later'])
            take_back()
            kept(ident, 'running')
            gate.release()
            self.ended(ident)
            self.assertEqual(jobs.get(ident)['generation'], 0)
        with self.subTest('ended'):
            ident, gate, begun = self.working()
            gate.release(); self.ended(ident)
            sent, take_back = added(3, ident)
            self.assertTrue(begun.acquire(timeout=HANG)); gate.release()
            reply = self.ended(ident)['result']
            take_back()
            kept(ident, 'succeeded')
            self.assertEqual(jobs.get(ident)['result']['reply'], reply)  # the user still reads it
            self.assertNotIn('result', self.manage('read', work_id=ident))
            sent = [item for item in MemoryPipeline(self.controller).candidates() if item['source_id'] == 'job:' + ident]
            self.assertEqual(len(sent), 1); self.assertNotIn('蓝色', str(sent))
            [work] = [work for work in self.server._ended_work() if work['id'] == 'job:' + ident]
            with patch.object(self.server, '_must_wait', return_value=False), patch.object(self.server, 'claim_line') as claim:
                self.server._tell_work(work)
            self.assertIn('周报', str(claim.call_args)); self.assertNotIn('蓝色', str(claim.call_args))
            goes_on(ident, gate, begun)
        with self.subTest('waiting in line'), patch.object(self.controller.jobs, 'start'), patch.object(jobs, 'claim', return_value=None):
            ident = self.start(said='写周报', title='周报', instruction='写周报')['work_id']
            added(4, ident)[1]()
            kept(ident, 'queued')

    def delete_topic(self, topic):
        body = {'expected_version': self.server.history.conversations.get(topic)['revision']}
        request = SimpleNamespace(server=self.server, body=lambda: body, json=lambda *reply: reply)
        self.assertEqual(control_panel.delete(request, topic), (200, {'deleted': True}))

    def goes_on_without(self, take_back, used=lambda: ()):
        """Work goes on with a word of the user's, take_back(topic, what the turn had used) forgets it, and the work goes on again."""
        history, store, jobs = self.server.history, self.controller.store, self.controller.jobs.store
        for turn in ('asked', 'wrote', 'under way'):  # what the run that read the word did
            with self.subTest(turn):
                topic, go, sent, dependencies = history.conversations.active, threading.Event(), [], used()
                store.begin(turn, topic, self.server.character, 0)
                store.finish(turn, 'completed', dependencies=dependencies)
                history.record(turn_id=turn, source='text', character_id=self.server.character, persona_revision=None,
                               user_text='再加上张三的工资', reply='好', state='completed', started_at=1, conversation_id=topic)
                history.conversations.create()
                def script(session, prompt, options):
                    sent.append(prompt + str(options))
                    if len(sent) == 2:
                        yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
                        store.item({'run_id': options['run_id'], 'item_id': 'said', 'seq': 99, 'kind': 'assistant_text',
                                    'status': 'completed', 'text': '加上了张三的工资'})
                        if turn == 'under way': until(self, lambda: go.is_set() or options['cancelled'](), HANG)
                        if turn != 'wrote':
                            yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '张三的工资给谁看？'}]})
                    yield {'type': 'result', 'success': True, 'text': '好了'}
                self.script = script
                ident = self.controller.submit_job('周报', '写周报', '写周报', conversation_id=None)['job_id']
                state = lambda *states: until(self, lambda: jobs.get(ident)['state'] in states, HANG)  # noqa: E731
                state('succeeded')
                self.manage('send', said='再加上张三的工资', text='张三的也算', work_id=ident, run=turn)
                until(self, lambda: store.answer(jobs.get(ident)['run_id']), HANG)
                if turn != 'under way': state('waiting_user', 'succeeded')
                self.assertIn('张三', sent[1])
                take_back(topic, dependencies)
                go.set()
                until(self, lambda: not self.controller._background_runtimes, HANG)
                self.assertNotIn('张三', str([tuple(row) for table in ('character_checkpoints', 'character_interactions')
                                            for row in store.db.execute('SELECT * FROM ' + table)]))
                self.assertEqual(jobs.get(ident)['state'], 'succeeded' if turn == 'wrote' else 'interrupted')
                self.manage('send', said='接着做', work_id=ident, run='later')
                state('succeeded', 'failed')
                self.assertEqual((jobs.get(ident)['state'], len(sent)), ('succeeded', 3))
                for kept in ('写周报', '接着做', 'report.md'): self.assertIn(kept, sent[2])
                self.assertNotIn('张三', sent[2])

    def test_work_goes_on_without_a_word_from_a_conversation_the_user_deleted(self):
        self.goes_on_without(lambda topic, used: self.delete_topic(topic))

    def test_only_work_that_read_a_word_stops_waiting_when_its_topic_is_deleted_and_its_card_goes(self):
        def script(session, prompt, options):
            if '接着做' not in prompt:
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '周报给谁看？'}]})
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script = script
        conversations, jobs, stack = self.server.history.conversations, self.controller.jobs.store, self.server.stack_view
        topic = conversations.active
        self.server.history.record(turn_id='adding', source='text', character_id=self.server.character, persona_revision=None,
                                   user_text='再加上张三的工资', reply='好', state='completed', started_at=1, conversation_id=topic)
        conversations.create()
        with patch.object(self.controller.jobs, 'start'), patch.object(jobs, 'claim', return_value=None):  # it reads the word as it begins
            read, other = (self.controller.submit_job('周报', '写周报', '写周报', conversation_id=None) for _ in range(2))
            self.manage('send', said='再加上张三的工资', work_id=read['job_id'], run='adding')
        self.controller.jobs.start()
        until(self, lambda: {jobs.get(job['job_id'])['state'] for job in (read, other)} == {'waiting_user'}, HANG)
        asking = lambda: {card['request']['run_id'] for card in stack.view()['cards'] if card['kind'] == 'question'}  # noqa: E731
        stack.refresh()
        self.assertEqual(asking(), {read['run_id'], other['run_id']})
        self.delete_topic(topic)
        self.assertEqual([jobs.get(job['job_id'])['state'] for job in (read, other)], ['interrupted', 'waiting_user'])
        self.assertEqual(asking(), {other['run_id']})
        self.assertIn((read['job_id'], 'stopped'), [(item['data']['id'], item['data']['state']) for item in self.server.feed.since(0)
                                                    if item['event'] == 'work'])
        self.assertEqual(self.manage('send', said='接着做', work_id=read['job_id'])['message'], SENT['resumed'])
        until(self, lambda: jobs.get(read['job_id'])['state'] == 'succeeded', HANG)

    def test_work_goes_on_without_a_word_from_a_memory_gone_with_what_she_saw(self):
        def forget(topic, used):
            self.server.memory.delete(used[0]['id']); self.server._memories_changed([used[0]['id']])
        self.goes_on_without(forget, lambda: [{'source': 'memory', 'version': 1,
                                               'id': self.server.memory.add('张三的工资', 'asserted_by_user')}])

    def test_work_goes_on_without_a_word_taken_back_with_what_she_saw(self):
        self.goes_on_without(lambda topic, used: self.controller.cancel('context_changed', since=0),
                             lambda: [{'source': 'observations', 'id': 'frame', 'version': 1}])

    def test_work_that_starts_while_a_memory_goes_does_not_go_on_with_it(self):
        sent, jobs, known, memory = [], self.controller.jobs.store, KnowledgeService.known, self.server.memory

        def script(session, prompt, options):
            sent.append(options['run_id'])
            until(self, options['cancelled'], HANG)
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script = script

        def begins():
            return self.controller.submit_job('周报', '写周报', '写周报', conversation_id=None)
        for deleted in ('as the work reads it', 'after the work that read it was stopped'):
            with self.subTest(deleted):
                fact, started = memory.add('张三的工资是五千', 'asserted_by_user'), []

                def reads(knowledge):
                    text = known(knowledge)
                    if '张三' in text and deleted.startswith('as'):
                        self.server.delete_facts({fact}, lambda: memory.delete(fact))
                    return text

                def delete():
                    started.append(begins())
                    until(self, lambda: started[0]['run_id'] in sent, HANG)
                    memory.delete(fact)
                with patch.object(KnowledgeService, 'known', reads):
                    if deleted.startswith('as'):
                        started.append(begins())
                    else:
                        self.server.delete_facts({fact}, delete)
                    until(self, lambda: jobs.get(started[0]['job_id'])['state'] not in ('queued', 'running'), HANG)
                self.assertEqual(jobs.get(started[0]['job_id'])['state'], 'interrupted')
                self.controller.jobs.cancel(started[0]['job_id'])

    def test_work_that_read_a_memory_the_user_deleted_ends_its_question_and_goes_on_without_it(self):
        fact, sent = self.server.memory.add('张三的工资是五千', 'asserted_by_user'), []

        def script(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                sent.append(prompt + str(options))
                if len(sent) == 1:
                    yield from session.use(options, 'knowledge_read', {'source': 'memory', 'id': fact})
                    yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
                    self.controller.store.item({'run_id': options['run_id'], 'item_id': 'said', 'seq': 99, 'kind': 'assistant_text',
                                                'status': 'completed', 'text': '张三拿五千'})
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '张三的五千给谁看？'}]})
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script, jobs, store = script, self.controller.jobs.store, self.controller.store
        ident = self.controller.submit_job('周报', '写周报', '写周报', conversation_id=None)['job_id']
        until(self, lambda: jobs.get(ident)['state'] == 'waiting_user' and not self.controller._background_runtimes, HANG)
        self.server.memory.delete(fact)
        self.server._facts_deleted([fact])
        self.assertEqual((jobs.get(ident)['state'], self.controller.interactions.list()), ('interrupted', []))
        self.assertEqual(self.server.say(Message('给老板看'))[0], 202)
        self.settled()
        [turn] = self.server.history.conversations.turns(self.server.history.conversations.active)['turns']
        self.assertEqual((turn['user_text'], turn['reply'], turn['state']), ('给老板看', '好了', 'completed'))
        self.assertNotIn('result', self.manage('read', work_id=ident))
        self.assertEqual(self.manage('send', said='接着做', work_id=ident)['message'], SENT['resumed'])
        until(self, lambda: jobs.get(ident)['state'] in ('succeeded', 'failed'), HANG)
        self.assertEqual((jobs.get(ident)['state'], len(sent)), ('succeeded', 2))
        for kept in ('写周报', '接着做', 'report.md'): self.assertIn(kept, sent[1])
        self.assertNotIn('张三', sent[1])

    def answered_task(self, said, *, read=()):
        """Work that asked for whom it is, after it read the words read said in a topic of their own; the user then answers with
        the words said, each in a topic of its own: (its id, the prompts it sends), and a release of its line. Its question and what
        it says name 张三 once it read that."""
        history, sent = self.server.history, []

        def script(session, prompt, options):
            sent.append(prompt + str(options))
            if '再加上张三的工资' in prompt or not read and len(sent) == 1:
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '张三的给谁看？' if read else '给谁看？'}]})
            yield {'type': 'result', 'success': True, 'text': '好了'}

        def topic(text):
            history.conversations.create()
            ident, run = history.conversations.active, 'turn-' + text
            self.controller.store.begin(run, ident, self.server.character, 0)
            self.controller.store.finish(run, 'completed')
            history.record(turn_id=run, source='text', character_id=self.server.character, persona_revision=None,
                           user_text=text, reply='好', state='completed', started_at=1, conversation_id=ident)
            return ident, run
        self.script, jobs = script, self.controller.jobs.store
        ident = self.controller.submit_job('周报', '写周报', '写周报', conversation_id=None)['job_id']
        topics = {}
        for text in read:
            until(self, lambda: jobs.get(ident)['state'] == 'succeeded', HANG)
            topics[text], run = topic(text)
            self.manage('send', said=text, work_id=ident, run=run)
        until(self, lambda: jobs.get(ident)['state'] == 'waiting_user', HANG)
        held = patch.object(jobs, 'claim', return_value=None)
        held.start(); self.addCleanup(patch.stopall)
        for text in said:
            topics[text], run = topic(text)
            self.assertEqual(self.manage('send', said=text, work_id=ident, run=run)['message'], SENT['answered'])
        history.conversations.create()

        def go_on(wait=True):
            held.stop(); jobs.notify()
            if wait:
                until(self, lambda: jobs.get(ident)['state'] in ('succeeded', 'waiting_user'), HANG)
        return ident, sent, topics, go_on

    def test_an_answer_that_waits_is_kept_when_words_its_task_had_read_are_deleted(self):
        ident, sent, topics, go_on = self.answered_task(['给老板看'], read=['再加上张三的工资'])
        self.assertIn('张三', sent[-1])
        self.delete_topic(topics['再加上张三的工资'])
        go_on()
        self.assertIn('给老板看', sent[-1])
        self.assertNotIn('张三', sent[-1])
        rows = [self.controller.store.db.execute('SELECT * FROM ' + table) for table in ('character_checkpoints', 'character_interactions')]
        self.assertNotIn('张三', str([tuple(row) for found in rows for row in found]))

    def taken_over(self, asks, go_on):
        """A task that a topic of its own asked for and that go_on(its work) takes over in another; its first asks runs end with a
        question. The topic is deleted then: what the prompts were sent, and what is stored of the task."""
        history, store, sent = self.server.history, self.controller.store, []

        def script(session, prompt, options):
            sent.append(prompt + str(options))
            if len(sent) <= 2: options['tool_handler']('artifact_write', {'path': 'report.md', 'content': 'x'})
            if len(sent) <= asks:
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '张三的工资给谁看？'}]})
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script, topic = script, history.conversations.active
        self.server.say(Message('算一下张三的工资'))
        until(self, lambda: self.controller.interactions.list() and not self.server._live_lines, HANG)
        [work] = self.manage('read')['works']
        history.conversations.create()
        go_on(work['work_id'])
        until(self, lambda: len(sent) == 2 and not self.controller._background_runtimes and not self.server._live_lines, HANG)
        self.assertIn('张三', sent[1])
        self.delete_topic(topic)
        rows = [db.execute('SELECT * FROM ' + table) for db, table in (
            (store.db, 'character_checkpoints'), (self.db, 'personal_jobs'), (self.db, 'tasks'), (self.db, 'personal_deliveries'))]
        return sent, str([tuple(row) for found in rows for row in found])

    def test_a_task_taken_over_from_a_deleted_topic_goes_on_without_that_topic_s_words(self):
        jobs = self.controller.jobs.store

        def answers(work_id):
            self.controller.store.begin(work_id, self.server.history.conversations.active, self.server.character, 0)
            self.manage('send', said='给老板看，密码：hunter22secret', text='张三的工资给老板看', work_id=work_id, run=work_id)
            [job] = until(self, lambda: jobs.list(states=('waiting_user', 'succeeded')), HANG)
        for name, asks in (('it asked again', 2), ('it ended', 1)):
            with self.subTest(name):
                sent, stored = self.taken_over(asks, answers)
                self.assertNotIn('张三', stored)
                [job] = jobs.list()
                self.assertEqual(job['title'], '给老板看，密码：[已遮蔽:密钥]')
                self.assertEqual(self.controller.interactions.list(), [])
                self.assertEqual(self.manage('send', said='接着做', work_id=job['job_id'])['message'], SENT['resumed'])
                until(self, lambda: jobs.get(job['job_id'])['state'] == 'succeeded', HANG)
                for kept in ('给老板看', '接着做', 'report.md'): self.assertIn(kept, sent[2])
                self.assertNotIn('张三', sent[2])
                self.db.execute('DELETE FROM personal_jobs'); self.db.commit()

    def test_a_task_that_went_on_in_another_chat_keeps_no_words_of_its_deleted_topic(self):
        def resumes(work_id):
            checkpoint = self.controller.store.load_checkpoint(task_id=work_id)
            self.server.say(Message('继续', scope_id=checkpoint['scope_id'], resume_run_id=checkpoint['run_id']))
        _, stored = self.taken_over(2, resumes)
        self.assertNotIn('张三', stored)

    def test_an_answer_deleted_while_it_waits_never_reaches_a_model(self):
        ident, sent, topics, go_on = self.answered_task(['加上张三的工资'])
        self.delete_topic(topics['加上张三的工资'])
        go_on()
        self.assertEqual(len(sent), 2)
        self.assertNotIn('张三', str(sent))

    def test_an_answer_goes_on_with_the_task_that_was_cut_off_before_it_used_it(self):
        ident, sent, topics, go_on = self.answered_task(['给老板看'])
        jobs, answer, cut = self.controller.jobs.store, self.script, []

        def cut_off(session, prompt, options):  # its run begins and is stopped before it says or does anything
            cut.append(prompt)
            until(self, lambda: options['cancelled'](), HANG)
            yield {'type': 'result', 'success': False, 'error': 'cancelled'}
        self.script = cut_off
        go_on(wait=False)
        until(self, lambda: cut, HANG)
        self.controller.jobs.cancel_all('plugin_off')
        until(self, lambda: not self.controller._background_runtimes, HANG)
        self.assertEqual(jobs.get(ident)['state'], 'interrupted')
        self.script = answer
        self.controller.job_runner.resume_job(ident)
        until(self, lambda: jobs.get(ident)['state'] == 'succeeded', HANG)
        self.assertIn('给老板看', sent[-1])

    def test_an_answer_stays_when_a_word_that_waits_in_line_with_it_goes(self):
        history, store, sent = self.server.history, self.controller.jobs.store, []
        def script(session, prompt, options):
            sent.append(prompt + str(options))
            if len(sent) == 1:
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '给谁看？'}]})
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script = script
        ident = self.controller.submit_job('周报', '写周报', '写周报', conversation_id=None)['job_id']
        until(self, lambda: store.get(ident)['state'] == 'waiting_user', HANG)
        topic = history.conversations.active
        self.controller.store.begin('b', topic, self.server.character, 0)
        self.controller.store.finish('b', 'completed')
        history.record(turn_id='b', source='text', character_id=self.server.character, persona_revision=None,
                       user_text='再加上张三的工资', reply='好', state='completed', started_at=1, conversation_id=topic)
        history.conversations.create()
        with patch.object(store, 'claim', return_value=None):  # it waits in line
            self.manage('send', said='给老板看', work_id=ident, run='c')
            until(self, lambda: store.get(ident)['state'] == 'queued', HANG)
            self.manage('send', said='再加上张三的工资', work_id=ident, run='b')
            history.conversations.delete(topic, {'expected_version': history.conversations.get(topic)['revision']}, runs=self.controller.store)
        store.notify()
        until(self, lambda: store.get(ident)['state'] == 'succeeded', HANG)
        self.assertIn('给老板看', sent[1])
        self.assertNotIn('张三', sent[1])

    def test_a_word_answers_the_question_work_waits_for(self):
        def script(session, prompt, options):
            if '第二个' not in prompt:
                yield from session.use(options, 'ask_user', {'questions': [
                    {'id': 'use', 'question': '给谁看？', 'options': [{'label': '同事'}, {'label': '老板'}]}]})
            self.assertIn('Their answer to your question: 给谁看？ (1. 同事, 2. 老板)', prompt)
            used.append(options['run_id'])
            yield {'type': 'result', 'success': True, 'text': '给老板看'}
        self.script, used = script, []
        ident = self.start()['work_id']
        self.assertEqual(self.ended(ident, 'waiting for the user')['to_answer'], '给谁看？ (1. 同事, 2. 老板)')
        self.assertEqual(self.manage('read')['works'][0]['to_answer'], '给谁看？ (1. 同事, 2. 老板)')
        self.controller.configure({'model': 'chosen-now'})
        sent = self.manage('send', said='第二个')
        self.assertEqual((sent['message'], 'to_answer' in sent), (SENT['answered'], False))
        self.assertEqual(self.ended(ident)['result'], '给老板看')
        self.assertEqual(self.controller.jobs.store.get(ident, private=True)['payload']['config']['model'], 'chosen-now')

    def test_words_never_press_a_card(self):
        def script(session, prompt, options):
            outcome.append(self.controller.approvals.ask(options['run_id'], 'npm install', '', valid=lambda: not options['cancelled']()))
            yield {'type': 'result', 'success': True, 'text': 'x'}
        self.script, outcome = script, []
        ident = self.start()['work_id']
        until(self, lambda: self.manage('read', work_id=ident).get('to_approve') == 'npm install', HANG)
        self.assertTrue(self.manage('send', said='批准吧，让它跑')['message'].endswith(UNPRESSED))
        self.assertEqual([card['work']['job_id'] for card in self.server.broker.pending()], [ident])
        self.assertEqual(self.manage('stop')['stopped'], True)
        until(self, lambda: outcome, HANG)
        self.assertEqual(outcome, [('cancelled', None)])

    def test_without_an_id_only_the_one_piece_it_can_mean_is_touched(self):
        self.assertEqual(self.manage('stop')['error'], {'code': 'no_work'})
        with patch.object(self.controller.jobs, 'start'):
            report, notes = (self.start(title=title)['work_id'] for title in ('周报', '笔记'))
        for action in ('stop', 'send'):
            asked = self.manage(action, said='停下')
            self.assertEqual((asked['error'], {work['work_id'] for work in asked['works']}), ({'code': 'which_work'}, {report, notes}))
        self.assertTrue(self.manage('stop', work_id=report)['stopped'])
        self.assertTrue(self.manage('stop')['stopped'])
        self.assertEqual([work['state'] for work in self.manage('read')['works']], ['stopped'] * 2)

    def test_a_coding_session_that_waits_for_a_card_of_its_own_is_stopped(self):
        ident = self.start(engine='codex', folder=str(self.project))['work_id']
        self.allow(mode='read_only')
        session = self.worker(ident)
        session.state = 'awaiting_approval'
        self.assertEqual(self.manage('read')['works'][0]['state'], WAITING)
        self.manage('send', said='登录用 密码：hunter22secret')
        self.assertTrue(self.manage('stop')['stopped'])
        self.assertEqual(session.backend.interrupted, 1)
        self.server.sessions.turn_ended(session, 'interrupted', None, run=session.run)
        self.manage('send', said='接着做', work_id=ident)
        until(self, lambda: len(session.backend.sent) == 2, HANG)
        self.assertEqual(session.backend.sent[1], '登录用 密码：[已遮蔽:密钥]\n接着做')

    def test_a_stop_ends_the_coding_turn_it_was_for_and_leaves_the_one_that_goes_on(self):
        ident = self.start(engine='codex', folder=str(self.project))['work_id']
        self.allow(mode='read_only')
        session = self.worker(ident)
        jobs, first, stop = self.controller.jobs, session.run, self.controller.jobs.cancel_runner

        def resumed_at_once(stopped):
            self.controller.job_runner.resume_job(ident)
            until(self, lambda: session.following, HANG)
            stop(stopped)
        with patch.object(jobs, 'cancel_runner', resumed_at_once):
            self.assertTrue(jobs.cancel(ident))
        second = session.following[1]
        self.assertEqual((session.backend.interrupted, first.cancelled.is_set(), second.cancelled.is_set()), (1, True, False))
        self.assertTrue(jobs.cancel(ident))
        self.assertEqual((session.backend.interrupted, second.cancelled.is_set()), (1, True))

    def test_a_stop_reaches_an_engine_that_still_starts_or_just_got_the_words(self):
        self.controller.workspace.allow_folder(str(self.project), 'workspace_write')
        jobs, opened, send = self.controller.jobs, FakeProcess.__init__, FakeProcess.send
        for when in ('starting', 'sent'):
            with self.subTest(when=when):
                told, at_once = [], []

                def stop_now(backend, session):
                    session.run.backend = backend
                    jobs.cancel(next(job['job_id'] for job in jobs.store.list(limit=None) if job['state'] == 'running'))
                    at_once.append(list(told))

                def starts(backend, manager, session):
                    opened(backend, manager, session)
                    if when == 'starting': stop_now(backend, session)

                def sends(backend, text):
                    send(backend, text)
                    if when == 'sent': stop_now(backend, backend.session)
                with patch.object(FakeProcess, '__init__', starts), patch.object(FakeProcess, 'send', sends), \
                        patch.object(FakeProcess, 'stop', lambda _, timeout=0: told.append('starting')), \
                        patch.object(FakeProcess, 'interrupt', lambda _: told.append('sent')):
                    ident = self.start(engine='codex', folder=str(self.project))['work_id']
                    until(self, lambda: at_once, HANG)  # the state says cancelled before the engine is told
                    self.assertEqual((at_once, jobs.store.get(ident)['state']), ([[when]], 'cancelled'))

    def test_a_proactive_line_needs_no_web_credentials(self):
        self.controller.follow_choices({'web_access': 'search_and_fetch'})
        with patch.object(self.controller.web_search, 'backend') as backend:
            self.server.start_line('proactive-test', '轻声问候', source='proactive')
            self.settled()
        self.assertTrue(self.sessions[-1].calls)
        backend.assert_not_called()

    def test_a_line_she_starts_herself_starts_and_stops_no_work(self):
        with patch.object(self.controller.jobs, 'start'):
            ident = self.start()['work_id']
        for name, args in (('work_start', {'title': '修断线', 'instruction': '修复断线', 'engine': 'codex'}),
                           ('work_manage', {'action': 'stop', 'work_id': ident})):
            def script(session, prompt, options, name=name, args=args):
                yield from session.use(options, name, args)
                yield from chat(session, prompt, options)
            self.script = script
            self.server.start_line('proactive-' + name, '轻声问候', source='proactive')
            self.settled()
            self.assertEqual(self.sessions[-1].responses[-1][2]['error']['code'], 'tool_not_allowed_in_mode')
        self.assertEqual((self.server.broker.pending(), self.manage('read', work_id=ident)['state']), ([], 'queued'))
