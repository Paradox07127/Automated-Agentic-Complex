"""What she hands over, a word into it and its end, through the two tools a chat has for them."""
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
from character_agent.services.work import SENT, UNPRESSED, WAITING
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from daemon.agentd_server import AgentdServer
from support import enable_plugins, give_stores, HANG, dev_character, link_dir, model_services, until
from test_character_agent_runtime import FakeSession
from test_character_agent_runtime import chat
from test_dispatch import FakeSessions


class WorkToolTests(unittest.TestCase):
    def setUp(self):
        enable_plugins(self, "personal_agent")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        with patch('socketserver.TCPServer.server_bind'), patch('socketserver.TCPServer.server_activate'):
            self.server = AgentdServer(('127.0.0.1', 48810), 'hook', 'ui')
        self.addCleanup(self.server.server_close)
        self.server._stopped.set(); self.server._ticker.join(2)  # it would tell ended work in a run that takes a test's release
        self.root / 'blacklist.json'  # lists that can be read and hide no session
        self.db = give_stores(self, self.server, self.root)
        self.server.egress = EgressPolicy()
        model_services(self.server, self.root, self.db)
        self.server.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root, session_factory=self.factory)
        self.addCleanup(self.controller.workspace.close)
        self.addCleanup(self.controller.store.close)
        self.addCleanup(self.controller.close)
        self.controller.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.server.dispatcher.tasks = self.server.tasks
        self.workers = FakeSessions()
        self.server.dispatcher.sessions = self.workers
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

    def start(self, said='修一下这个项目的断线问题', **args):
        return self.tool('work_start', said, **{'title': '修断线', 'instruction': '修复断线，运行测试并汇报结果', **args})

    def manage(self, action, said='', **args):
        return self.tool('work_manage', said, action=action, **args)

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

    def test_a_folder_that_holds_secrets_the_whole_home_or_nothing_is_refused(self):
        gcloud = self.root / '.config' / 'gcloud'
        for folder in (self.root / '.ssh', gcloud / 'configurations'):
            folder.mkdir(parents=True)
        for link, target in (('safe-link', '.ssh'), ('cloud-link', '.config/gcloud')):
            link_dir(self.root / link, self.root / target)
        (self.root / 'plain.txt').write_text('x', encoding='utf-8')
        names = ('', '.ssh', 'safe-link', 'plain.txt', 'missing', '.config/gcloud', '.config/gcloud/configurations',
                 '.CONFIG/GCloud', 'cloud-link')
        with patch.dict(os.environ, {'HOME': str(self.root), 'USERPROFILE': str(self.root)}):
            for folder in (self.root.anchor, str(self.root.parent), str(self.root).swapcase(), *(str(self.root / name) for name in names)):
                for engine in ({}, {'engine': 'codex'}):
                    with self.subTest(folder, **engine):
                        self.assertEqual(self.start(folder=folder, **engine), {'error': {'code': 'invalid_folder'}})
        self.assertEqual(self.server.broker.pending(), [])

    def test_a_folder_asks_once_and_again_after_the_user_took_it_back(self):
        first = self.start(engine='codex', folder=str(self.project))
        self.assertEqual((first['state'], self.workers.created), ('waiting for the user', []))
        [card] = self.server.broker.pending()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow', mode='workspace_write')
        self.assertTrue(self.workers.done.wait(HANG))
        scope = until(self, lambda: self.controller.workspace.folder_scope(str(self.project)))
        self.workers.done.clear()
        inside = self.project / 'web'; inside.mkdir()
        second = self.start(engine='claude', folder=str(inside))
        self.assertTrue(self.workers.done.wait(HANG))
        self.assertEqual((second['state'], second['mode'], self.workers.modes), ('running', 'workspace_write', ['workspace_write'] * 2))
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
        self.workers.done.clear()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow', **mode)
        self.assertTrue(self.workers.done.wait(HANG))
        return card['dispatch']['mode']

    def test_a_yes_that_chose_no_mode_covers_that_work_alone_and_only_reads(self):
        self.start(engine='codex', folder=str(self.project), changes_files=True)
        self.allow()
        self.assertEqual(self.workers.modes, ['read_only'])
        self.assertEqual(self.start(engine='codex', folder=str(self.project))['state'], WAITING)

    def test_work_that_must_change_files_asks_again_in_a_folder_the_user_lets_it_only_read(self):
        self.start(engine='codex', folder=str(self.project))
        self.assertEqual(self.allow(mode='read_only'), 'read_only')
        self.assertEqual(self.start(engine='codex', folder=str(self.project))['mode'], 'read_only')
        self.assertEqual(self.start(engine='codex', folder=str(self.project), changes_files=True)['state'], WAITING)
        self.assertEqual(self.allow(mode='workspace_write'), 'workspace_write')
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

    def working(self, steers=True):
        """Her job as it runs: each run waits for a release, then hands in what its request says last."""
        gate, begun = threading.Semaphore(0), threading.Semaphore(0)
        def script(session, prompt, options):
            session.steer = lambda text, *, run_id: (session.steers.append(text), (steers, None if steers else 'x'))[1]
            begun.release()
            while not gate.acquire(timeout=.01) and not options['cancelled'](): pass
            if '蓝色' in prompt: yield from session.use(options, 'artifact_write', {'path': 'report.md', 'content': '周报'})
            yield {'type': 'result', 'success': not options['cancelled'](), 'text': prompt[-200:], 'usage': {}}
        self.script = script
        self.addCleanup(lambda: [gate.release() for _ in range(9)])
        ident = self.start(said='写周报', title='周报', instruction='写周报')['work_id']
        self.assertTrue(begun.acquire(timeout=HANG))
        return ident, gate, begun

    def ended(self, ident, state='done'):
        until(self, lambda: self.manage('read', work_id=ident)['state'] == state, HANG)
        return self.manage('read', work_id=ident)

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

    def test_a_word_running_work_cannot_take_makes_it_go_on_once_it_is_done(self):
        for dropped in (False, True):
            with self.subTest(dropped=dropped):
                ident, gate, begun = self.working(steers=dropped)
                sent = self.manage('send', said='标题改成蓝色', work_id=ident)
                self.assertEqual(sent['message'], SENT['joined' if dropped else 'later'])
                if dropped:
                    [(_, runtime)] = self.controller._background_runtimes.values()
                    runtime._steers_dropped(runtime._active, self.sessions[-1].steers)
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
            self.assertEqual(self.manage('read', work_id=ident)['result'], reply)
            goes_on(ident, gate, begun)
        with self.subTest('waiting in line'), patch.object(self.controller.jobs, 'start'), patch.object(jobs, 'claim', return_value=None):
            ident = self.start(said='写周报', title='周报', instruction='写周报')['work_id']
            added(4, ident)[1]()
            kept(ident, 'queued')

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

    def test_work_still_waiting_for_its_card_is_stopped_with_the_card(self):
        ident = self.start(engine='codex', folder=str(self.project))['work_id']
        self.assertTrue(self.manage('stop')['stopped'])
        self.assertEqual(self.server.broker.pending(), [])
        until(self, lambda: self.server.tasks.get(ident)['state'] == 'cancelled', HANG)
        self.assertEqual(self.workers.created, [])

    def test_a_coding_session_that_waits_for_a_card_of_its_own_is_stopped(self):
        ident = self.start(engine='codex', folder=str(self.project))['work_id']
        self.server.tasks.transition(ident, 'approved')
        self.server.tasks.transition(ident, 'running', session_id='own:1')
        stopped = []
        self.server.sessions = SimpleNamespace(sessions={'own:1': SimpleNamespace(state='awaiting_approval', last_line=None)},
                                               interrupt=lambda ident: stopped.append(ident) or 'interrupted')
        self.addCleanup(setattr, self.server, 'sessions', None)
        self.assertEqual(self.manage('read')['works'][0]['state'], WAITING)
        self.assertTrue(self.manage('stop')['stopped'])
        self.assertEqual(stopped, ['own:1'])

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


if __name__ == '__main__':
    unittest.main()
