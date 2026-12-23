"""Model dispatch uses the existing confirmation card, never a direct session start."""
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

from character_agent.services.orchestration import OrchestrationTurn
from sessions.tasks import TaskLedger
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from daemon.agentd_server import AgentdServer
from infra.store import open_store
from personal.history import History
from support import deny_blacklist, enable_plugins, HANG, dev_character
from personal.memory import Memory
from test_character_agent_runtime import FakeSession
from test_character_agent_runtime import chat
from test_dispatch import FakeSessions


class DispatchToolTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "personal_agent")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.db = open_store(self.root / 'domain.sqlite')
        self.addCleanup(self.db.close)
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook', 'ui')
        self.addCleanup(self.server.server_close)
        self.server.state_dir = self.root; deny_blacklist(self.root / 'blacklist.json')  # lists that can be read and hide no session
        self.server.history, self.server.memory, self.server.tasks = History(self.db, character_id="birch"), Memory(self.db), TaskLedger(self.db)
        self.server.egress = EgressPolicy()
        self.server.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []; self.definitions = []
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.close)
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.server.dispatcher.tasks = self.server.tasks
        self.workers = FakeSessions()
        self.server.dispatcher.sessions = self.workers
        self.addCleanup(self.server.broker.cancel_all)
        self.project = self.root / 'Endfield'
        self.project.mkdir()

    def factory(self, definitions):
        self.definitions.append(definitions)
        session = FakeSession(lambda *args: self.script(*args)); self.sessions.append(session)
        return session

    def settled(self):
        deadline = time.monotonic() + HANG
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(0.005)
        self.assertFalse(self.server._live_lines)

    def line(self, text='查一下派发的任务', remember=True):
        status, body = self.server.say(text, remember=remember)
        self.assertEqual(status, 202, body)
        self.settled()
        final = [e['data'] for e in self.server.feed.since(0) if e['event'] == 'line' and e['data']['final']][-1]
        self.assertFalse(final.get('error'), final)
        return body, final

    def invoke(self, args, name='dispatch_session', text='修一下这个项目的断线问题'):
        def script(session, prompt, options):
            yield from session.use(options, name, args)
            yield from chat(session, prompt, options)
        self.script = script
        body, _ = self.line(text)
        return self.sessions[-1].responses[-1][2], body

    def dispatch(self, **args):
        return self.invoke({'backend': 'codex', 'prompt': '修复断线，运行测试并汇报结果', **args})[0]

    def known(self, paths, focus=None):
        snapshot = {'sessions': [{'cwd': str(p), 'source': 'codex', 'session_id': str(i), 'display_session': 'codex:' + str(i),
                                  'effective_state': 'idle'}
                                 for i, p in enumerate(paths)],
                    'focus': {'display_session': focus, 'state': 'idle'}, 'outcomes': []}
        patcher = patch.object(self.server.registry, 'snapshot', return_value=snapshot)
        patcher.start(); self.addCleanup(patcher.stop)

    def test_on_windows_a_folder_named_as_a_stream_or_with_a_trailing_dot_of_a_secret_one_is_rejected(self):
        from character_agent.services.dispatch_tool import DispatchTurn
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
                with self.subTest(path.name), self.assertRaisesRegex(ValueError, 'invalid_cwd'):
                    DispatchTurn._directory(str(path))
            self.assertEqual(DispatchTurn._directory(str(project)), str(project))

    def test_invalid_cwds_and_secret_symlinks_are_rejected(self):
        from sessions.danger import secret_path
        home = Path.home()
        self.assertEqual(self.dispatch(cwd=str(home)).get('error', {}).get('code'), 'invalid_cwd')
        proj_ssh = self.root / 'project' / '.ssh'; proj_ssh.mkdir(parents=True)
        self.assertFalse(secret_path(str(proj_ssh / 'known_hosts')))
        secret = self.root / '.ssh'; secret.mkdir()
        link = self.root / 'safe-link'; link.symlink_to(secret, target_is_directory=True)
        regular = self.root / 'plain.txt'; regular.write_text('x', encoding='utf-8')
        with unittest.mock.patch.dict(os.environ, {'HOME': str(self.root), 'USERPROFILE': str(self.root)}):
            for cwd in ('relative/path', '/', str(self.root), str(secret), str(link), str(regular), str(self.root / 'missing')):
                with self.subTest(cwd=cwd):
                    self.assertEqual(self.dispatch(cwd=cwd).get('error', {}).get('code'), 'invalid_cwd')
        self.assertEqual(self.server.broker.pending(), [])

    def test_a_multi_part_secret_directory_and_a_link_to_it_are_rejected(self):
        gcloud = self.root / '.config' / 'gcloud'; gcloud.mkdir(parents=True)
        inner = gcloud / 'configurations'; inner.mkdir()
        link = self.root / 'cloud-link'; link.symlink_to(gcloud, target_is_directory=True)
        with unittest.mock.patch.dict(os.environ, {'HOME': str(self.root), 'USERPROFILE': str(self.root)}):
            for cwd in (str(gcloud), str(inner), str(self.root / '.CONFIG' / 'GCloud'), str(link)):
                with self.subTest(cwd=cwd):
                    self.assertEqual(self.dispatch(cwd=cwd).get('error', {}).get('code'), 'invalid_cwd')

    def test_ambiguous_project_returns_paths_without_using_focus(self):
        other = self.root / 'other' / 'Endfield'; other.mkdir(parents=True)
        self.known([self.project, other], 'codex:0')
        error = self.dispatch(project='Endfield').get('error', {})
        self.assertEqual(error.get('code'), 'ambiguous_project')
        self.assertEqual(set(error['candidates']), {str(self.project), str(other)})
        self.assertEqual(self.server.broker.pending(), [])

    def test_concurrent_calls_cannot_exceed_conversation_limit(self):
        turn = OrchestrationTurn(self.controller, '修复', {}, self.server.character, None, 'parallel')
        turn.open(lambda: True)
        barrier = threading.Barrier(3)
        replies = []
        def call():
            barrier.wait()
            replies.append(turn.call('dispatch_session', {'backend': 'codex', 'cwd': str(self.project), 'prompt': '修复'}))
        threads = [threading.Thread(target=call) for _ in range(2)]
        for thread in threads: thread.start()
        barrier.wait()
        for thread in threads: thread.join(2)
        self.assertEqual(sum(r.get('state') == 'awaiting_confirmation' for r in replies), 1, replies)
        self.assertEqual(sum(r.get('error', {}).get('code') == 'too_many_pending' for r in replies), 1, replies)

    def test_resolving_the_project_does_not_hold_the_approval_lock_against_a_hook(self):
        # A PermissionRequest hook holds registry.cv and then takes broker.cv.
        turn = OrchestrationTurn(self.controller, '修复', {}, self.server.character, None, 'parallel')
        turn.open(lambda: True)
        self.server.tasks.create('known-task', 'codex', str(self.project), 'known', 'read_only')
        registry, broker = self.server.registry, self.server.broker
        snapshot, entered, locked = registry.snapshot, threading.Event(), threading.Event()
        def resolving():
            entered.set()
            return snapshot()
        replies, hook = [], []
        def hook_thread():
            with registry.cv:
                locked.set()
                entered.wait(2)
                got = broker.cv.acquire(timeout=1)
                if got:
                    broker.cv.release()
                hook.append(got)
        def tool_thread():
            locked.wait(2)
            replies.append(turn.call('dispatch_session', {'backend': 'codex', 'project': 'Endfield', 'prompt': '修复'}))
        with patch.object(registry, 'snapshot', side_effect=resolving):
            threads = [threading.Thread(target=hook_thread), threading.Thread(target=tool_thread)]
            for thread in threads: thread.start()
            for thread in threads: thread.join(4)
        self.assertFalse(any(thread.is_alive() for thread in threads))
        self.assertEqual(hook, [True])
        self.assertEqual([r.get('state') for r in replies], ['awaiting_confirmation'], replies)

    def test_side_and_temporary_turns_do_not_offer_dispatch_and_a_proactive_turn_cannot_dispatch(self):
        self.line()
        self.assertIn('dispatch_session', {d['name'] for d in self.definitions[-1]})
        with patch.object(self.controller, 'busy', return_value=True):
            self.line('顺便聊一句')
        self.assertFalse({'dispatch_session', 'dispatch_status'} & {d['name'] for d in self.definitions[-1]})
        self.line('临时查一下天气', remember=False)
        self.assertFalse({'dispatch_session', 'dispatch_status'} & {d['name'] for d in self.definitions[-1]})
        # A proactive line offers the typing turn's tools, and its mode refuses the dispatch.
        def script(session, prompt, options):
            yield from session.use(options, 'dispatch_session', {'backend': 'codex', 'prompt': '修复断线'})
            yield from chat(session, prompt, options)
        self.script = script
        self.server.start_line('dispatch-proactive', '轻声问候', source='proactive')
        self.settled()
        self.assertEqual(self.sessions[-1].responses[-1][2]['error']['code'], 'tool_not_allowed_in_mode')
        self.assertEqual(self.server.broker.pending(), [])
