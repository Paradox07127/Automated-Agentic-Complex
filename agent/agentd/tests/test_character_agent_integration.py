"""Product HTTP, role delivery and harness switching, using isolated domain state."""
import json
from pathlib import Path
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from support import until, HANG, dev_character  # noqa: E402
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import RuntimeSettings
from infra import plugins
from infra.secrets import MemorySecrets
from models.model_backends import ModelSettings
from personal.history import PAGE_MAX, History
from personal.memory import Memory
from infra.store import open_store
from sessions.tasks import TaskLedger
import test_server
from test_character_agent_runtime import FakeSession, chat


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, stored=True)[0][::-1]


class IntegrationFixture(test_server.FeedServerCase):
    request = test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.root = Path(self.tmp.name) / 'personal'; self.root.mkdir()
        self.db = open_store(self.root / 'domain.sqlite')
        s = self.server
        domain_lock = threading.RLock()
        s.history, s.memory, s.tasks = History(self.db, lock=domain_lock, character_id=s.character), Memory(self.db, lock=domain_lock), TaskLedger(self.db, lock=domain_lock)
        s.egress = EgressPolicy()
        s.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []; self.definitions = []
        self.controller = s.character_agent = CharacterAgentController(s, self.root, session_factory=self.factory)
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.inputs = self.root / 'inputs'; self.inputs.mkdir(); (self.inputs / 'info.md').write_text('A quiet place.', encoding='utf-8')

    def tearDown(self):
        super().tearDown()
        self.db.close()

    def factory(self, definitions):
        self.definitions.append(definitions)
        # A kept session runs the script current at each run: a tap or a report turn reuses the typing turn's session.
        result = FakeSession(lambda session, prompt, options: self.script(session, prompt, options))
        self.sessions.append(result); return result

    def line(self, text='你好，请帮我整理资料', **kwargs):
        conn, response = self.open_feed()
        status, body = self.request('POST', '/say', {'text': text, **kwargs})
        self.assertEqual(status, 202, body)
        events = self.lines_until_final(response); conn.close()
        self.assertFalse(events[-1].get('error'), events)
        return body, events

    def scope_id(self):
        return self.controller.workspace.create_scope([str(self.inputs)], str(self.root / 'outputs'))['scope_id']

    def calling(self, *names):
        """Runs from now on call names first; returns their results by name."""
        script, results = self.script, {}
        def calls(session, prompt, options):
            for name in names: results[name] = options['tool_handler'](name, {})
            yield from script(session, prompt, options)
        self.script = calls
        return results


class IntegrationTests(IntegrationFixture):
    def test_startup_discards_the_codex_log_database_an_unclean_exit_left(self):
        logs = self.root / 'character-agent' / 'runner' / 'codex' / 'logs'; logs.mkdir(parents=True)
        (logs / 'logs_2.sqlite').write_text('tool result', encoding='utf-8')
        other = CharacterAgentController(self.server, self.root, session_factory=self.factory)
        other.close()
        self.assertEqual(list(logs.iterdir()), [])

    def test_role_main_session_uses_the_current_characters_binding(self):
        from brain.persona import MOTION_RULE, SOUND_RULES
        from character.binding import Bindings
        from character_agent.turn_context import MOTION_ASKED_NOTE, MOTION_BUSY_NOTE, MOTION_RISE_NOTE
        (self.root / 'character-bindings.json').write_text(json.dumps({
            'revision': 1,
            'characters': {self.server.character: {'motion': {'driver': 'generated'},
                'persona': {'overrides': {'identity': '她是一位刚到岗的测试员。', 'post_history_instructions': '回答控制在两句以内。'}}}},
        }), encoding='utf-8')
        self.server.bindings = Bindings(self.root, self.server.characters, lambda: 'game')
        self.server.motion = SimpleNamespace(service_url='http://127.0.0.1:48830', library_prompts=lambda: [], recent_prompts=lambda: [],
                                             warm=lambda driver: None)
        self.server.speech = test_server.FakeRelay()
        self.server.speech.engine = SimpleNamespace(provider='breeze_api', wire_provider='breeze-api')
        self.server.privacy_config = str(self.root / 'config.json')
        Path(self.server.privacy_config).write_text(json.dumps({'voice_inline_sounds': True}), encoding='utf-8')
        self.line()
        system = self.sessions[0].calls[0]['system_prompt']
        self.assertIn(SOUND_RULES['zh-Hans'], system)
        self.assertIn('<identity>\n她是一位刚到岗的测试员。\n</identity>', system)
        self.assertNotIn('回答控制在两句以内。', system)
        self.assertIn('<reply_style>\n回答控制在两句以内。\n</reply_style>', self.sessions[0].calls[0]['prompt'])
        self.assertIn(MOTION_RULE, system)
        self.assertNotIn('Motions you have done', self.sessions[0].calls[0]['prompt'])
        # Further from the user's words, the model answers a request to act something out with a listed act.
        self.assertIn('</reply_style>\n' + MOTION_ASKED_NOTE, self.sessions[0].calls[0]['prompt'])
        # Seated: only a user's turn may have her stand up for a motion, and only from a seat she can leave.
        for source, can_rise, note in (('text', True, MOTION_RISE_NOTE), ('text', False, MOTION_BUSY_NOTE), ('gift', True, MOTION_BUSY_NOTE)):
            with self.subTest(source=source, can_rise=can_rise), patch.object(self.server.spatial, 'holds_posture', lambda asked: True), \
                    patch.object(self.server.spatial, 'can_rise', lambda: can_rise, create=True):
                asked = f'坐着的一轮 {source} {can_rise}'
                self.controller.prepare(asked, asked, threading.Event(), self.server.turn_generation, source,
                                        {'remember': True, 'reset': None, 'history': None})
                prompt = next(call['prompt'] for session in self.sessions for call in session.calls if asked in call['prompt'])
                self.assertEqual([n for n in (MOTION_RISE_NOTE, MOTION_BUSY_NOTE) if n in prompt], [note])
                self.assertNotIn(MOTION_ASKED_NOTE, prompt)

    def desktop_bridge(self):
        """Route desktop tools to a fake native client; returns (session_id, method, client) per call."""
        self.server.computer_control = object()
        self.server.sessions = Mock(sessions={}, store=None)
        calls = []
        def make(config, session_id, **kwargs):
            client = SimpleNamespace(config=config, session_id=session_id)
            client.call = lambda name, args: calls.append((session_id, name, client)) or {'ready': True}
            return client
        patcher = patch('tool_gateway.desktop.ComputerControlClient', side_effect=make)
        patcher.start(); self.addCleanup(patcher.stop)
        # desktop_task's readiness probe uses its own session, not a run's lease.
        patcher = patch('tool_gateway.computer_toolset.available', return_value=())
        patcher.start(); self.addCleanup(patcher.stop)
        return calls

    def desktop_script(self, session, prompt, options):
        yield from session.use(options, 'desktop_status', {})
        yield from chat(session, prompt, options)

    def test_run_that_raises_still_releases_its_desktop_grant(self):
        patcher = patch('tool_gateway.desktop.IDLE_RELEASE', .05)
        patcher.start(); self.addCleanup(patcher.stop)
        calls = self.desktop_bridge()
        self.script = self.desktop_script
        runtime = self.controller._ensure_runtime()
        original = runtime.run
        def run(**kwargs):
            original(**kwargs)
            raise RuntimeError('synthetic_run_failure')
        conn, response = self.open_feed(); self.addCleanup(conn.close)
        with patch.object(runtime, 'run', run):
            status, body = self.request('POST', '/say', {'text': '查一下这个窗口'})
            self.assertEqual(status, 202, body)
            events = self.lines_until_final(response)
        self.assertTrue(events[-1].get('error'), events)
        session = 'character:' + self.server.history.conversations.active
        self.assertIn((session, 'desktop_status'), [c[:2] for c in calls])
        until(self, lambda: (session, 'desktop_release') in [c[:2] for c in calls], timeout=3)
        self.assertEqual(self.controller.tools.desktop._held, {})

    def test_control_panel_switch_preserves_role_and_goals_but_isolates_native_context(self):
        first = self.server.history.conversations.list()[0]
        goal = self.request('POST', '/agent/goals', {'title': '持续目标', 'objective': '核对资料'})[1]
        one, _ = self.line('first native conversation')
        self.assertEqual(self.controller.store.get(one['run_id'])['conversation_id'], first['id'])
        code, second = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        two, _ = self.line('second native conversation')
        self.assertEqual(self.controller.store.get(two['run_id'])['conversation_id'], second['id'])
        self.assertEqual(self.sessions[-1].calls[-1]['history'], [])
        self.assertIn('示例甲', self.sessions[-1].calls[-1]['system_prompt'])
        self.assertEqual(self.request('GET', '/agent/goals')[1]['goals'][0]['goal_id'], goal['goal_id'])
        first = self.server.history.conversations.get(first['id'])
        code, _ = self.request('POST', '/conversations/' + first['id'] + '/activate', {'expected_version': first['revision']})
        self.assertEqual(code, 200)
        self.line('continue first')
        history = self.sessions[-1].calls[-1]['history']
        self.assertEqual(history[0][0]['content'], 'first native conversation')
        self.assertFalse(any('second native conversation' in str(row) for row in history))

    def test_with_only_the_default_plugins_forgetting_a_memory_shows_a_card_the_desktop_can_allow(self):
        ident = self.server.memory.add('报告先给结论', 'asserted_by_user', kind='preference')
        outcome = {}

        def script(session, prompt, options):
            outcome.update(options['tool_handler']('memory_propose', {'operation': 'forget', 'fact_id': ident, 'expected_version': 1}))
            yield from chat(session, prompt, options)
        self.script = script
        with patch.dict(plugins.resolved, plugins.DEFAULTS):
            self.assertEqual(self.request('POST', '/say', {'text': '忘掉报告那条'})[0], 202)
            stack = self.server.stack_view

            def cards():
                stack.refresh()
                return [c for c in stack.view()['cards'] if c['kind'] == 'question']
            until(self, cards, timeout=3)
            [card] = cards()
            self.assertEqual(card['item']['interaction_kind'], 'approval')
            self.assertEqual((card['item']['title'], json.loads(card['item']['preview_text'])['raw_input']),
                             ('忘记记忆', {'内容': '报告先给结论'}))
            status, body = self.request('POST', f"/agent/interactions/{card['id']}/answer",
                                        {'expected_version': card['item']['revision'], 'answers': {'decision': ['allow']}})
            self.assertEqual(status, 200, body)
            until(self, lambda: outcome, timeout=3)
        self.assertEqual(outcome.get('outcome'), 'forgotten', outcome)
        self.assertEqual(self.server.memory.active(), [])

    def test_generation_endpoints_are_private(self):
        for path in ('/memory/runs', '/memory/runs/one'):
            self.assertEqual(self.request('GET', path, token='hook-token')[0], 401)
        self.assertEqual(self.request('GET', '/memory/runs?limit=0')[0], 400)
        self.assertEqual(self.request('GET', '/memory/runs/missing')[0], 404)

    def test_memory_runs_of_one_kind_reach_past_newer_runs_of_others(self):
        journal = self.controller.memory_journal
        for ident, purpose in [('extract', 'memory_extract'), *((f'chat-{i}', 'conversation') for i in range(11))]:
            turn = journal.turn(ident, '', 'pi', 'native', 'aster', {}, purpose=purpose)
            turn.open(lambda: True); turn.finish('completed')
        self.assertNotIn('extract', [r['run_id'] for r in self.request('GET', '/memory/runs?limit=10')[1]['runs']])
        status, body = self.request('GET', '/memory/runs?kinds=memory_extract&limit=1')
        self.assertEqual(status, 200, body)
        self.assertEqual([r['run_id'] for r in body['runs']], ['extract'])

    def test_history_clear_removes_generation_inputs_and_reset_classifies_tables(self):
        self.line('查一下资料，生成记录只在授权范围内保留')
        self.assertEqual(len(self.request('GET', '/memory/runs')[1]['runs']), 1)
        self.server.clear_history()
        self.assertEqual(self.request('GET', '/memory/runs')[1]['runs'], [])

    def test_history_clear_takes_what_was_said_out_of_a_memory_extraction_s_detail_and_keeps_the_run(self):
        detail = {'user_input': '', 'request': json.dumps({'evidence': {'turns': ['我住在杭州']}}, ensure_ascii=False),
                  'request_truncated': False, 'proposals': [], 'context_refs': [], 'output': '{"facts": []}'}
        with self.server.memory.lock:
            self.server.memory.db.execute("INSERT INTO memory_agent_runs VALUES(?,?,?,?,?,?,'committed',?,?,?,NULL)",
                ('extract', 'pi', 'native', 'aster', time.time(), time.time(), 'memory_extract-v2', 'sha',
                 json.dumps(detail, ensure_ascii=False)))
            self.server.memory.db.commit()
        self.assertIn('我住在杭州', json.dumps(self.request('GET', '/memory/runs/extract')[1], ensure_ascii=False))
        self.server.clear_history()
        status, run = self.request('GET', '/memory/runs/extract')
        self.assertEqual((status, run['detail'], run['redacted_reason'], run['state']), (200, None, 'context_changed', 'committed'))

    def test_after_history_clear_her_next_turn_starts_a_session_without_the_cleared_lines(self):
        self.line('第一句清掉的话')
        self.server.clear_history()
        with self.server._mouth_lock:  # a line of hers that added nothing to the emptied window, as a scripted one
            self.controller.delivered(self.server.mouth.history, 'her-line')
        self.line('清空之后的话')
        self.assertEqual(len(self.sessions), 2)
        self.assertNotIn('第一句清掉的话', str(self.sessions[-1].calls))

    def test_chat_backend_switch_and_targeted_cancel_do_not_abort_other_background_work(self):
        started = {'后台甲': threading.Event(), '后台乙': threading.Event()}
        release = threading.Event()
        def work(session, prompt, options):
            marker = next((m for m in started if m in prompt), None)
            if marker:
                started[marker].set()
                while not release.wait(.01) and not options['cancelled'](): pass
                yield {'type': 'result', 'success': not options['cancelled'](), 'final_text': '后台资料核查结束', 'usage': {}}
            else: yield from chat(session, prompt, options)
        self.script = work
        one = self.controller.submit_job('甲', '后台甲', '核查甲', self.scope_id())
        two = self.controller.submit_job('乙', '后台乙', '核查乙', self.scope_id())
        try:
            self.assertTrue(started['后台甲'].wait(3)); self.assertTrue(started['后台乙'].wait(3))
            self.controller.configure({'backend': 'codex', 'runtime_source': 'local'})
            self.line('继续聊一下今天的安排')
            self.assertEqual([self.controller.jobs.store.get(j['job_id'])['state'] for j in (one, two)], ['running', 'running'])
            self.assertTrue(self.controller.jobs.cancel(one['job_id']))
            self.assertEqual(self.controller.jobs.store.get(two['job_id'])['state'], 'running')
            release.set()
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and self.controller.jobs.store.get(two['job_id'])['state'] == 'running': time.sleep(.01)
            self.assertEqual(self.controller.jobs.store.get(two['job_id'])['state'], 'needs_review')
            self.assertEqual(self.controller.jobs.store.get(one['job_id'])['state'], 'cancelled')
        finally:
            release.set(); self.controller.jobs.close()

    def background_question(self):
        def script(session, prompt, options):
            if 'background_assignment' in prompt:
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': 'private-background-question'}]})
            else:
                yield from session.use(options, 'background_start', {'title': '核查', 'instruction': '先询问用途'})
            yield from chat(session, prompt, options)
        self.script = script
        submitted, _ = self.line('在后台查一下资料，先询问用途')
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            rows = self.request('GET', '/agent/interactions')[1]['requests']
            if rows: return submitted, self.request('GET', '/agent/jobs')[1]['jobs'][0], rows[0]
            time.sleep(.01)
        self.fail('background question not reached')

    def test_delete_conversation_removes_owned_background_text_and_preserves_other_jobs(self):
        conversation = self.server.history.conversations.get(self.server.history.conversations.active)
        submitted, job, interaction = self.background_question()
        self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
        other = self.controller.jobs.store.submit('保留', {'user_request': 'other-private-text'})
        conversation = self.server.history.conversations.get(conversation['id'])
        code, body = self.request('DELETE', '/conversations/' + conversation['id'], {'expected_version': conversation['revision']})
        self.assertEqual(code, 200, body)
        self.assertIsNone(self.controller.jobs.store.get(job['job_id'], private=True))
        self.assertIsNone(self.controller.interactions.get(interaction['request_id']))
        self.assertIsNone(self.controller.store.get(job['run_id']))
        self.assertIsNone(self.controller.store.get(submitted['run_id']))
        self.assertIsNotNone(self.controller.jobs.store.get(other['job_id']))
        for table in ('personal_job_events', 'personal_job_leases'):
            self.assertEqual(self.db.execute('SELECT COUNT(*) FROM ' + table + ' WHERE job_id=?', (job['job_id'],)).fetchone()[0], 0)

    def test_expired_worker_lease_is_reconciled_before_explicit_continuation(self):
        payload = {'user_request': '核查资料', 'instruction': '只核查已授权内容', 'scope_id': None,
            'config': self.controller.settings.snapshot(), 'character_id': self.server.character, 'consent_epoch': 0}
        job = self.controller.jobs.store.submit('未完成任务', payload)
        self.controller.jobs.store.claim('crashed-owner')
        self.controller._recover_jobs()
        self.assertEqual(self.controller.jobs.store.get(job['job_id'])['state'], 'running')
        with self.server.memory.lock:
            self.db.execute('UPDATE personal_job_leases SET expires_at=0'); self.db.commit()
        self.controller._recover_jobs()
        self.assertEqual(self.controller.jobs.store.get(job['job_id'])['state'], 'interrupted')
        resumed = self.controller.resume_job(job['job_id'])
        try:
            self.assertEqual(resumed['job_id'], job['job_id'])
            self.assertNotEqual(resumed['run_id'], job['run_id'])
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline and self.controller.jobs.store.get(job['job_id'])['state'] in ('running', 'queued'): time.sleep(.01)
            self.assertEqual(self.controller.jobs.store.get(job['job_id'])['state'], 'needs_review')
        finally:
            self.controller.jobs.close()

    def test_job_still_leased_at_restart_ends_interrupted_with_its_task_once_the_lease_expires(self):
        job = self.controller.jobs.store.submit('未完成任务', {'user_request': '核查资料'})
        self.controller.jobs.store.claim('crashed-owner')
        self.controller.store.begin(job['run_id'], 'c' * 32, self.server.character, 0)
        task = self.server.tasks.create('e' * 32, 'character', self.tmp.name, '核查', 'read_only')
        self.server.tasks.transition(task['task_id'], 'approved'); self.server.tasks.transition(task['task_id'], 'running')
        runs = self.controller.store
        with runs.lock:
            runs.db.execute('UPDATE character_runs SET task_id=? WHERE run_id=?', (task['task_id'], job['run_id'])); runs.db.commit()
        try:
            self.controller._recover_jobs()
            self.assertEqual(self.controller.jobs.store.get(job['job_id'])['state'], 'running')
            with self.server.memory.lock:
                self.db.execute('UPDATE personal_job_leases SET expires_at=0'); self.db.commit()
            until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'interrupted', timeout=8)
            self.assertEqual(self.server.tasks.get(task['task_id'])['state'], 'interrupted')
        finally:
            self.controller.jobs.close()

    def test_memory_change_revokes_retained_generation_details(self):
        self.line('查一下生成记录中已授权的来源')
        ident = self.controller.memory_journal.list()[0]['run_id']
        self.controller.cancel('context_changed')
        self.assertIsNone(self.controller.memory_journal.get(ident)['detail'])

    def test_context_change_redacts_a_run_that_read_observations_without_deliveries(self):
        self.controller.deliveries = None
        store = self.controller.store
        store.begin('observed-run', 'c' * 32, self.server.character, 0)
        store.item({'run_id': 'observed-run', 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                    'summary': 'the editor shows a failing build', 'text': 'the editor shows a failing build'})
        self.server.tasks.create('character-observed-run', 'character', str(self.root), 'PRIVATE OBSERVED TEXT', 'workspace_write')
        store.finish('observed-run', 'completed', task_id='character-observed-run',
                     dependencies=[{'source': 'observations', 'id': 'frame-1', 'version': 1, 'hash': ''}])
        self.controller.cancel('context_changed')
        [item] = store.items('observed-run')
        self.assertEqual((item['text'], item['summary']), ('', None))
        self.assertEqual(self.server.tasks.get('character-observed-run')['title'], '')

    def test_taken_back_words_leave_no_task_or_job_title_in_any_reader(self):
        from api.stack import ServerSources
        from observation.desktop_presence import snapshot
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        used = [{'source': 'memory', 'id': fact, 'version': self.server.memory.versions(fact)[-1]['version']}]
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        def run(ident, title=None, dependencies=()):
            task_id = 'character-' + ident if title else None
            if title: self.server.tasks.create(task_id, 'character', str(self.root), title, 'workspace_write')
            store.begin(ident, active, self.server.character, 0)
            store.finish(ident, 'completed', task_id=task_id, dependencies=dependencies)
        def job(title, source_run_id=None):
            row = jobs.submit(title, {'user_request': title, 'source_run_id': source_run_id}, conversation_id=active,
                              source_turn_id=source_run_id)
            jobs.settle(row['job_id'], 'needs_review', {}, from_states=('queued',))
            return row
        run('kept', 'Visible task')
        run('dispatcher', dependencies=used)
        dispatched = job('PRIVATE DISPATCHED TEXT', 'dispatcher')
        run(dispatched['run_id'], 'PRIVATE DISPATCHED TEXT')
        run('taken-back', 'PRIVATE TASK TEXT', used)
        own = job('PRIVATE JOB TEXT')
        run(own['run_id'], dependencies=used)
        job('Visible job')
        # Her work-memory card of each task, as _role_worklog writes it when a run of it ends.
        work = self.server.stored_worklog()
        for task_id, title in (('character-kept', 'Visible task'), ('character-taken-back', 'PRIVATE TASK TEXT'),
                               ('character-' + dispatched['run_id'], 'PRIVATE DISPATCHED TEXT')):
            work.upsert_task({'id': 'task-role-' + task_id, 'project': '', 'title': title, 'goal': '', 'goal_authority': '',
                              'status': 'done', 'status_authority': 'tool_verified', 'progress': 'Answered: ' + title,
                              'next_step': '', 'blockers': [], 'first_at': 1., 'last_at': 2., 'requires': []})
        seq = self.server.feed.seq
        self.server.memory.correct(fact, '更正资料')
        self.server._memories_changed([fact])
        # Pages already open are told to read the blanked rows again.
        told = {(e['event'], e['data'].get('task_id') or e['data'].get('job_id')) for e in self.server.feed.since(seq)}
        self.assertLessEqual({('task', 'character-taken-back'), ('task', 'character-' + dispatched['run_id']),
                              ('background_job', own['job_id']), ('background_job', dispatched['job_id'])}, told)
        self.assertNotIn(('task', 'character-kept'), told)
        self.line('现在有哪些任务？')
        prompt = self.sessions[-1].calls[-1]['prompt']
        with patch.dict(plugins.resolved, {'personal_agent': True}):
            readers = {'model context': prompt, '/tasks': json.dumps(self.request('GET', '/tasks')[1], ensure_ascii=False),
                       'coding': json.dumps(ServerSources(self.server).coding(), ensure_ascii=False),
                       'desktop presence': json.dumps(snapshot(self.server)['pending']['tasks'], ensure_ascii=False),
                       'work memory': json.dumps(work.tasks(), ensure_ascii=False)}
        self.assertIn('Recent tasks:', prompt)
        self.assertIn('Background jobs:', prompt)
        for reader, text in readers.items():
            with self.subTest(reader=reader):
                for private in ('PRIVATE TASK TEXT', 'PRIVATE JOB TEXT', 'PRIVATE DISPATCHED TEXT'):
                    self.assertNotIn(private, text)
                self.assertIn('Visible job' if reader == 'desktop presence' else 'Visible task', text)
        # Both model readers: the daemon's recent tasks and the turn's own task list name the kept task.
        self.assertIn('"Visible task" awaiting approval', prompt)
        self.assertIn('- Visible task (proposed)', prompt)
        self.assertIn('- Visible job (needs_review)', prompt)

    def test_taken_back_words_keep_a_work_card_title_the_user_wrote(self):
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        used = [{'source': 'memory', 'id': fact, 'version': self.server.memory.versions(fact)[-1]['version']}]
        store, active, work = self.controller.store, self.server.history.conversations.active, self.server.stored_worklog()
        for ident in ('retitled', 'untouched', 'goal only'):
            task_id = 'character-' + ident
            self.server.tasks.create(task_id, 'character', str(self.root), 'PRIVATE ' + ident, 'workspace_write')
            store.begin(ident, active, self.server.character, 0)
            store.finish(ident, 'completed', task_id=task_id, dependencies=used)
            card = work.upsert_task({'id': 'task-role-' + task_id, 'project': '', 'title': 'PRIVATE ' + ident, 'goal': '',
                                     'goal_authority': '', 'status': 'done', 'status_authority': 'tool_verified',
                                     'progress': 'Answered: PRIVATE', 'next_step': '', 'blockers': [], 'first_at': 1.,
                                     'last_at': 2., 'requires': []})
            edit = {'retitled': {'title': '我自己起的名字'}, 'goal only': {'goal': '我的目标'}}.get(ident)
            if edit: work.edit_task(card, work.task(card)['revision'], **edit)
        self.server.memory.correct(fact, '更正资料')
        self.server._memories_changed([fact])
        cards = {ident: (work.task('task-role-character-' + ident)['title'], work.task('task-role-character-' + ident)['progress'])
                 for ident in ('retitled', 'untouched', 'goal only')}
        self.assertEqual(cards, {'retitled': ('我自己起的名字', ''), 'untouched': ('', ''), 'goal only': ('', '')})

    def test_taken_back_words_leave_no_delivery_of_what_they_named_or_what_went_on_from_them(self):
        store, deliveries, active = self.controller.store, self.controller.deliveries, self.server.history.conversations.active
        def task(task_id, title):
            self.server.tasks.create(task_id, 'character', str(self.root), title, 'workspace_write')
            for state in ('approved', 'running', 'returned', 'verifying', 'needs_review'): self.server.tasks.transition(task_id, state)
        def run(ident, task_id, dependencies=(), source=None):
            store.begin(ident, active, self.server.character, 0, delivery_eligible=True)
            store.item({'run_id': ident, 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                        'summary': 'SAID ' + ident, 'text': 'SAID ' + ident})
            if source: store.checkpoint(ident, task_id, {'source_run_id': source})
            store.finish(ident, 'completed', task_id=task_id, dependencies=dependencies)
            return deliveries.produce(ident, summary='SUMMARY ' + ident)
        def job(prefix, parent):
            row = self.controller.jobs.store.submit('JOB TITLE ' + prefix, {'user_request': 'ASK', 'instruction': 'ORDER',
                'source_run_id': parent, 'character_id': self.server.character}, conversation_id=active, source_turn_id=parent)
            self.controller.jobs.store.claim()
            task(prefix + '-job-task', 'JOB TITLE ' + prefix)
            store.begin(row['run_id'], active, self.server.character, row['generation'], delivery_eligible=True)
            store.finish(row['run_id'], 'completed', task_id=prefix + '-job-task')
            self.controller.jobs.store.settle(row['job_id'], 'needs_review', {'task_id': prefix + '-job-task', 'reply': 'REPLY'},
                                              expected_run_id=row['run_id'])
            return deliveries.produce(row['run_id'])
        def take_back(prefix, used, revoke):
            made = {}
            task(prefix + '-continued', 'PRIVATE CONTINUED ' + prefix)
            made['first'] = run(prefix + '-a-first', prefix + '-continued', used)
            made['went on'] = run(prefix + '-b-went-on', prefix + '-continued', source=prefix + '-a-first')
            task(prefix + '-fresh', 'PRIVATE FRESH ' + prefix)
            run(prefix + '-a-read', prefix + '-fresh', used)
            made['fresh'] = run(prefix + '-b-fresh', prefix + '-fresh')
            store.begin(prefix + '-dispatcher', active, self.server.character, 0)
            store.finish(prefix + '-dispatcher', 'completed', dependencies=used)
            made['dispatched'] = job(prefix, prefix + '-dispatcher')
            task(prefix + '-kept', 'Visible ' + prefix)
            made['kept'] = run(prefix + '-kept-run', prefix + '-kept')
            revoke()
            got = {name: deliveries.get(row['delivery_id']) for name, row in made.items()}
            return {name: (row['title'], row['summary'], row['redacted']) for name, row in got.items()}, \
                {row['delivery_id'] for row in deliveries.pending()}, got
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        def correct():
            self.server.memory.correct(fact, '更正资料')
            self.server._memories_changed([fact])
        for prefix, used, revoke in (
                ('fact', [{'source': 'memory', 'id': fact, 'version': self.server.memory.versions(fact)[-1]['version']}], correct),
                ('seen', [{'source': 'observations'}], lambda: self.controller.cancel('context_changed'))):
            with self.subTest(prefix):
                rows, pending, got = take_back(prefix, used, revoke)
                # A run that went on from taken-back words by its checkpoint carries them, as does a job they dispatched.
                for name in ('first', 'went on', 'dispatched'):
                    self.assertEqual(rows[name], ('', '', True), name)
                self.assertEqual(''.join(i['text'] for i in store.items(prefix + '-b-went-on')), '')
                # A fresh attempt keeps its own result, not the name the taken-back words gave its task.
                self.assertEqual(rows['fresh'], ('', 'SUMMARY ' + prefix + '-b-fresh', False))
                self.assertEqual(rows['kept'], ('Visible ' + prefix, 'SUMMARY ' + prefix + '-kept-run', False))
                self.assertEqual(pending & {row['delivery_id'] for row in got.values()},
                                 {got['fresh']['delivery_id'], got['kept']['delivery_id']})

    def test_each_taken_back_run_follows_its_continuation_however_many_there_are(self):
        store, active, character = self.controller.store, self.server.history.conversations.active, self.server.character
        roots = ['root-%02d' % n for n in range(70)]
        for ident in roots + ['went-on']:
            store.begin(ident, active, character, 0)
            store.finish(ident, 'completed')
        store.begin('linked', active, character, 0)
        store.finish('linked', 'completed', result={'continuation': {'conversation_id': active, 'character_id': character,
                                                                     'run_id': 'went-on', 'generation': 0}})
        # The receipt is read last, after more roots than one chain may take.
        self.assertEqual(self.controller._continued_runs(['linked'] + roots), {'went-on': 0})

    def test_turning_tools_off_stops_a_job_started_while_the_change_waited_for_the_turn(self):
        self.controller.configure({'interactive_tools': True})
        cancel, started = self.controller.cancel, []
        def waited(reason, **kwargs):
            if reason == 'runtime_changed' and not started:
                started.append(self.controller.submit_job('整理', '整理本周提交', '整理本周提交',
                                                          config=self.controller.settings.snapshot()))
            return cancel(reason, **kwargs)
        with patch.object(self.controller, 'cancel', waited), patch.object(self.controller.jobs, 'start'):
            self.controller.configure({'interactive_tools': False})
        job = self.controller.jobs.store.get(started[0]['job_id'], private=True)
        self.assertTrue(job['payload']['config']['interactive_tools'])
        self.assertEqual(job['state'], 'cancelled')

    def dispatched_jobs(self, used=None):
        """A run that read a fact (or used) and one that did not, each dispatching a queued job and a finished one that
        said something; returns (the fact, the jobs by name)."""
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        used = used or [{'source': 'memory', 'id': fact, 'version': self.server.memory.versions(fact)[-1]['version']}]
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        made = {}
        for parent, dependencies in (('dispatcher', used), ('other', [])):
            store.begin(parent, active, self.server.character, 0)
            store.finish(parent, 'completed', dependencies=dependencies)
            for state in ('queued', 'needs_review'):
                name = parent + ' ' + state
                payload = {'user_request': 'ASK ' + name, 'instruction': 'ORDER ' + name, 'source_run_id': parent}
                row = made[name] = jobs.submit('TITLE ' + name, payload, conversation_id=active, source_turn_id=parent)
                if state == 'queued': continue
                jobs.settle(row['job_id'], state, {'reply': 'REPLY ' + name}, from_states=('queued',))
                store.begin(row['run_id'], active, self.server.character, 0)
                store.item({'run_id': row['run_id'], 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                            'summary': 'SAID ' + name, 'text': 'SAID ' + name})
                store.finish(row['run_id'], 'completed')
        return fact, made

    def job_words(self, made):
        """job name -> (state, title, reply, instruction, request, its run's words)"""
        rows = {name: self.controller.jobs.store.get(row['job_id'], private=True) for name, row in made.items()}
        return {name: (row['state'], row['title'], (row['result'] or {}).get('reply'), row['payload']['instruction'],
                       row['payload']['user_request'], ''.join(i['text'] for i in self.controller.store.items(row['run_id'])))
                for name, row in rows.items()}

    def test_taken_back_words_stop_the_jobs_they_dispatched_and_leave_none_of_their_words(self):
        fact, made = self.dispatched_jobs()
        self.server.memory.correct(fact, '更正资料')
        self.server._memories_changed([fact])
        words = self.job_words(made)
        self.assertEqual(words.pop('dispatcher queued'), ('interrupted', '', '', '', '', ''))
        self.assertEqual(words.pop('dispatcher needs_review'), ('needs_review', '', '', '', '', ''))
        # What another run dispatched is not the taken-back words'.
        self.assertEqual(words, {'other queued': ('queued', 'TITLE other queued', None, 'ORDER other queued', 'ASK other queued', ''),
                                 'other needs_review': ('needs_review', 'TITLE other needs_review', 'REPLY other needs_review',
                                                        'ORDER other needs_review', 'ASK other needs_review', 'SAID other needs_review')})

    def assert_off_take_back_settled(self, made, state, reason):
        """The taken-back words' queued job is settled as the personal agent on would settle it, the other jobs keep
        every word, and back on the worker takes up only the other queued job."""
        words = self.job_words(made)
        self.assertEqual(words.pop('dispatcher queued'), (state, '', '', '', '', ''))
        self.assertEqual(words.pop('dispatcher needs_review'), ('needs_review', '', '', '', '', ''))
        self.assertEqual(words, {'other queued': ('queued', 'TITLE other queued', None, 'ORDER other queued', 'ASK other queued', ''),
                                 'other needs_review': ('needs_review', 'TITLE other needs_review', 'REPLY other needs_review',
                                                        'ORDER other needs_review', 'ASK other needs_review', 'SAID other needs_review')})
        store = self.controller.jobs.store
        self.assertEqual(store.get(made['dispatcher queued']['job_id'])['result']['reason'], reason)
        claimed = []
        while (job := store.claim()) is not None: claimed.append(job['job_id'])
        self.assertEqual(claimed, [made['other queued']['job_id']])

    def test_taken_back_words_blank_what_they_named_while_the_personal_agent_is_off(self):
        fact, made = self.dispatched_jobs()
        for ident in ('dispatcher', 'other'):
            self.server.tasks.create('task-' + ident, 'character', str(self.root), 'TASK ' + ident, 'workspace_write')
            with self.controller.store.lock:
                self.controller.store.db.execute('UPDATE character_runs SET task_id=? WHERE run_id=?', ('task-' + ident, ident))
                self.controller.store.db.commit()
        tasks, jobs = self.server.tasks, self.controller.jobs
        self.controller.jobs = self.controller.deliveries = self.server.tasks = None
        try:
            self.server.memory.correct(fact, '更正资料')
            self.server._memories_changed([fact])
        finally:
            self.controller.jobs, self.server.tasks = jobs, tasks
        self.assertEqual((tasks.get('task-dispatcher')['title'], tasks.get('task-other')['title']), ('', 'TASK other'))
        self.assert_off_take_back_settled(made, 'interrupted', 'memory_changed')

    def test_revoked_observation_cancels_the_queued_job_its_words_dispatched_while_the_personal_agent_is_off(self):
        _, made = self.dispatched_jobs(used=[{'source': 'observations'}])
        jobs = self.controller.jobs
        self.controller.jobs = self.controller.deliveries = None
        try:
            self.controller.cancel('context_changed')
        finally:
            self.controller.jobs = jobs
        self.assert_off_take_back_settled(made, 'cancelled', 'context_changed')

    def parent_background(self):
        release, started = threading.Event(), threading.Event()
        def work(session, prompt, options):
            if 'background_assignment' in prompt:
                started.set()
                while not release.wait(.01) and not options['cancelled'](): pass
                yield {'type': 'result', 'success': not options['cancelled'](), 'final_text': '资料检查已返回', 'usage': {}}
            else:
                yield from session.use(options, 'task_plan', {'title': '后台资料整理', 'outputs': ['report.md']})
                yield from session.use(options, 'background_start', {'title': '核查资料', 'instruction': '只读核查已授权资料'})
                yield {'type': 'result', 'success': True, 'final_text': '已启动后台任务，可以继续聊天。', 'usage': {}}
        self.script = work
        body, events = self.line('在后台整理资料，先告诉我已经启动', scope_id=self.scope_id())
        self.assertTrue(started.wait(3))
        self.assertIn('已启动后台任务', ''.join(e['text_delta'] for e in events))
        run = self.controller.store.get(body['run_id'])
        self.assertEqual(self.server.tasks.get(run['task_id'])['state'], 'running')
        return run, release

    def test_cancelling_parent_task_targets_its_background_children(self):
        run, release = self.parent_background()
        try:
            self.assertTrue(self.controller.cancel_task(run['task_id']))
            self.assertEqual(self.server.tasks.get(run['task_id'])['state'], 'cancelled')
            self.assertEqual(self.controller.jobs.store.list()[0]['state'], 'cancelled')
        finally:
            release.set(); self.controller.jobs.close()

    def test_task_continue_resumes_a_foreground_task_in_the_background(self):
        seen, release = {}, threading.Event()
        def work(session, prompt, options):
            if 'background_assignment' in prompt:
                seen['background'] = prompt
                while not release.wait(.01) and not options['cancelled'](): pass
            elif '整理' in prompt:
                yield from session.use(options, 'task_plan', {'title': '报销汇总', 'outputs': []})
            elif '接着' in prompt:
                for key in ('first', 'again'):
                    seen[key] = yield from session.use(options, 'task_continue', {'task_id': seen['task_id']})
            yield {'type': 'result', 'success': True, 'final_text': '好', 'usage': {}}
        self.script = work
        scope = self.scope_id()
        approve = patch.object(self.controller.interactions, 'approve', return_value={'request_id': 'card', 'input_sha256': 'x'})
        self.addCleanup(approve.stop); approve.start()
        try:
            body, _ = self.line('整理报销汇总', scope_id=scope)
            first_run = body['run_id']
            seen['task_id'] = self.controller.store.get(first_run)['task_id']
            self.line('接着刚才那个继续', scope_id=scope)
            self.assertNotIn('error', seen['first'], seen['first'])
            job_id = seen['first']['job_id']
            release.set(); deadline = time.monotonic() + 3
            while time.monotonic() < deadline and self.controller.jobs.store.get(job_id)['state'] in ('queued', 'running'): time.sleep(.01)
            job = self.controller.jobs.store.get(job_id, private=True)
            resumed = self.controller.store.get(job['run_id'])
        finally:
            release.set(); self.controller.jobs.close()
        self.assertEqual(job['payload']['resume_run_id'], first_run)
        self.assertEqual(job['payload']['scope_id'], scope)
        self.assertEqual(job['title'], '报销汇总')
        self.assertIn('background', seen)
        self.assertEqual(resumed['task_id'], seen['task_id'])
        # The second call in the same turn finds the queued job by the run it resumes; it opens no second job.
        self.assertEqual(seen['again'].get('error', {}).get('code'), 'job_not_resumable')
        self.assertEqual(len(self.controller.jobs.store.list(limit=None)), 1)

    def settled(self, job):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and self.controller.jobs.store.get(job['job_id'])['state'] in ('queued', 'running'):
            time.sleep(.01)
        return self.controller.jobs.store.get(job['job_id'])

    def test_a_job_given_no_folder_writes_its_files_to_the_apps_own_folder_without_a_card(self):
        systems = []
        def script(session, prompt, options):
            systems.append(options['system_prompt'])
            yield from session.use(options, 'task_plan', {'title': '纪要', 'outputs': ['notes.md']})
            yield from session.use(options, 'artifact_write', {'path': 'notes.md', 'content': '# 纪要\n已整理'})
            yield from session.use(options, 'artifact_verify', {'path': 'notes.md'})
            yield {'type': 'result', 'success': True, 'final_text': '纪要已写好', 'usage': {}}
        self.script = script
        row = self.settled(self.controller.submit_job('纪要', '整理成一页纪要文件', '整理成一页纪要文件',
                                                      expected_outputs={'artifacts': [{'path': 'notes.md'}]}))
        self.assertEqual(row['state'], 'succeeded', row)
        [artifact] = self.controller.workspace.run_artifacts(row['run_id'])
        written = Path(artifact['absolute_path'])
        self.assertTrue(written.is_relative_to(self.controller.workspace.directory.resolve()), written)
        self.assertEqual(written.read_text(encoding='utf-8'), '# 纪要\n已整理')
        self.assertIn(str(written.parent), systems[0])
        self.assertEqual(self.controller.interactions.list(), [])
        # The app's own folder is no grant of the user's.
        self.assertEqual(self.request('GET', '/agent/scopes')[1]['scopes'], [])

    def test_a_job_given_no_folder_makes_its_output_folder_only_when_it_writes(self):
        workspace = self.controller.workspace
        scopes = lambda: workspace.db.execute('SELECT COUNT(*) FROM scopes').fetchone()[0]
        with patch.object(self.controller.jobs.store, 'submit', side_effect=ValueError('background_queue_full')):
            with self.assertRaisesRegex(ValueError, 'background_queue_full'):
                self.controller.submit_job('答复', '回答一个问题', '回答一个问题')
        self.assertEqual(scopes(), 0)
        self.script = chat
        row = self.settled(self.controller.submit_job('答复', '回答一个问题', '回答一个问题'))
        self.assertEqual(row['state'], 'needs_review', row)
        scope_id = self.controller.jobs.store.get(row['job_id'], private=True)['payload']['scope_id']
        self.assertFalse(Path(workspace.get_scope(scope_id)['output']['path']).exists())

    def test_a_job_stopped_by_turning_its_feature_off_says_so(self):
        release = threading.Event(); self.addCleanup(release.set)
        def work(session, prompt, options):
            while not release.wait(.01) and not options['cancelled'](): pass
            yield from chat(session, prompt, options)
        self.script = work
        jobs = self.controller.jobs
        job = jobs.store.get(self.controller.submit_job('核对', '核对资料', '核对资料', self.scope_id())['job_id'])
        until(self, lambda: jobs.store.get(job['job_id'])['state'] == 'running', timeout=3)
        jobs.close()  # the restart that applies the switch
        self.assertEqual(jobs.store.get(job['job_id'])['result']['reason'], 'shutdown')
        reason = lambda ident: (jobs.store.get(ident)['state'], jobs.store.get(ident)['result']['reason'])
        def start_off(switched):
            with patch.dict(plugins.switches, {'personal_agent': switched}), patch.dict(plugins.resolved, {'personal_agent': False}):
                CharacterAgentController(self.server, self.root, session_factory=self.factory).close()
        # Off only for want of another plug-in, the restart stopped it as any restart does.
        start_off(True)
        self.assertEqual(reason(job['job_id']), ('interrupted', 'shutdown'))
        start_off(False)
        self.assertEqual(reason(job['job_id']), ('interrupted', 'plugin_off'))
        # One an earlier exit stopped, with the feature on since then until a restart that stopped no job turned it off.
        earlier = jobs.store.submit('更早', {'user_request': '核查'})
        jobs.store.settle(earlier['job_id'], 'interrupted', {'reason': 'shutdown'}, from_states=('queued',))
        CharacterAgentController(self.server, self.root, session_factory=self.factory).close()
        start_off(False)
        self.assertEqual(reason(earlier['job_id']), ('interrupted', 'shutdown'))
        # One the restart could not settle is still running when the app comes back without the feature; one still
        # leased waits for its owner.
        lost = jobs.store.submit('另一件', {'user_request': '核查'}); jobs.store.claim('crashed-owner')
        held = jobs.store.submit('还在跑', {'user_request': '核查'}); jobs.store.claim('live-owner')
        with jobs.store.lock, jobs.store.db:
            jobs.store.db.execute('UPDATE personal_job_leases SET expires_at=0 WHERE job_id=?', (lost['job_id'],))
        start_off(False)
        self.assertEqual(reason(lost['job_id']), ('interrupted', 'plugin_off'))
        self.assertEqual(jobs.store.get(held['job_id'])['state'], 'running')
        with jobs.store.lock, jobs.store.db:
            jobs.store.db.execute('UPDATE personal_job_leases SET expires_at=0')
        start_off(True)
        self.assertEqual(reason(held['job_id']), ('interrupted', 'process_restarted'))

    def test_a_job_whose_run_never_began_settles_failed_with_its_error(self):
        from character_agent.runtime import AgentReply
        with patch('character_agent.integration.PersonalAgentRuntime.run', return_value=AgentReply(error='scope_changed')):
            row = self.settled(self.controller.submit_job('核对', '核对资料', '核对资料'))
        self.assertEqual((row['state'], row['result']['error']), ('failed', 'scope_changed'))

    def test_goal_tool_updates_state_with_version_check(self):
        from character_agent.services.orchestration import OrchestrationTurn
        goal=self.controller.jobs.store.create_goal('事项维护','整理证据')
        turn=OrchestrationTurn(self.controller,'处理目标',self.controller.settings.snapshot(),'aster',None,'tool-test')
        turn.open(lambda:True)
        approve=patch.object(self.controller.interactions,'approve',return_value={'request_id':'card','input_sha256':'x'})
        self.addCleanup(approve.stop); approve.start()
        self.assertEqual(turn.call('goal_update',{'goal_id':goal['goal_id'],'expected_version':2,'state':'paused'})['error']['code'],'goal_version_changed')
        self.assertEqual(turn.call('goal_update',{'goal_id':goal['goal_id'],'expected_version':1,'state':'paused'})['state'],'paused')
        self.assertEqual(turn.call('goal_update',{'goal_id':goal['goal_id'],'expected_version':2,'state':'cancelled'})['state'],'cancelled')

    def test_background_assignment_and_bridged_paths_pass_egress(self):
        seen = []
        def script(session, prompt, options):
            seen.append(prompt + options['system_prompt'])
            yield {'type': 'result', 'success': True, 'final_text': '已核对'}
        self.script = script
        self.controller.configure({'backend': 'codex', 'runtime_source': 'local'})
        folder = self.root / 'token=folder-secret-1234'; folder.mkdir()
        scope = self.controller.workspace.create_scope([str(folder)], str(self.root / 'outputs'))['scope_id']
        job = self.controller.submit_job('核对', '核对资料', '计划：用 sk-abcdefghijklmnopqrstuvwx 登录', scope)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and self.controller.jobs.store.get(job['job_id'])['state'] in ('running', 'queued'):
            time.sleep(.01)
        self.assertTrue(seen)
        self.assertIn('计划：用 [已遮蔽:密钥] 登录', seen[0])
        self.assertNotIn('sk-abcdefghijklmnopqrstuvwx', seen[0]); self.assertNotIn('folder-secret-1234', seen[0])

    def test_background_job_reads_its_conversations_last_six_turns_through_egress(self):
        seen = []
        def script(session, prompt, options):
            seen.append((prompt, options['system_prompt']))
            yield {'type': 'result', 'success': True, 'final_text': '已核对'}
        self.script = script
        for n in range(8):
            self.server.history.record(turn_id=f'turn-{n}', source='text', character_id='aster', persona_revision='v1',
                user_text=f'第{n}问 mail-{n}@example.com sk-abcdefghijklmnopqrstu{n}', reply=f'第{n}答 reply-{n}@example.com',
                state='completed', started_at=time.time())
        job = self.controller.submit_job('核对', '核对资料，回电 13812345678', '核对资料', self.scope_id())
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and self.controller.jobs.store.get(job['job_id'])['state'] in ('running', 'queued'): time.sleep(.01)
        prompt, system = seen[0]
        self.assertIn('recent_conversation', prompt)
        self.assertNotIn('第1问', prompt)
        for n in range(2, 8):
            self.assertIn(f'第{n}问 mail-{n}@example.com [已遮蔽:密钥]', prompt); self.assertIn(f'第{n}答 [已遮蔽:邮箱]', prompt)
        self.assertIn('核对资料，回电 13812345678', prompt)
        self.assertNotIn('reply-7@example.com', prompt); self.assertNotIn('sk-abcdefghijklmnopqrstu', prompt)
        self.assertNotIn('第7问', system)

    def test_background_job_reads_only_the_heard_part_of_an_interrupted_reply(self):
        seen = []
        def script(session, prompt, options):
            seen.append(prompt)
            yield {'type': 'result', 'success': True, 'final_text': '已核对'}
        self.script = script
        self.server.history.record(turn_id='cut', source='text', character_id='aster', persona_revision='v1',
            user_text='读书会定在哪', reply='青禾更近，松间更安静', state='interrupted', started_at=time.time(),
            raw_reply='青禾更近')
        job = self.controller.submit_job('核对', '核对资料', '核对资料', self.scope_id())
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and self.controller.jobs.store.get(job['job_id'])['state'] in ('running', 'queued'): time.sleep(.01)
        self.assertIn('青禾更近', seen[0]); self.assertNotIn('松间更安静', seen[0])

    def test_the_users_own_words_keep_contacts_but_not_keys(self):
        from datetime import datetime, timedelta, timezone
        from personal.commitments import Commitments
        self.server.commitments = Commitments(self.db, lock=self.server.memory.lock)
        due = (datetime.now(timezone.utc) + timedelta(days=1)).replace(microsecond=0)
        words = '明天上午十点提醒我给 13812345678 打电话，再发邮件给 alice@example.com'
        def script(session, prompt, options):
            yield from session.use(options, 'reminder_create', {'text': '给 13812345678 打电话', 'due_at': due.isoformat()})
            yield from chat(session, prompt, options)
        self.script = script
        self.line(words + '，令牌 sk-abcdefghijklmnopqrstuvwx')
        prompt = self.sessions[-1].calls[0]['prompt']
        self.assertIn(words + '，令牌 [已遮蔽:密钥]', prompt)
        self.assertNotIn('sk-abcdefghijklmnopqrstuvwx', prompt)
        self.assertEqual([i['text'] for i in self.server.commitments.list()], ['给 13812345678 打电话'], self.sessions[-1].responses)

    def test_generation_api_only_exposes_current_harness_journal_and_redacts(self):
        journal = self.controller.memory_journal
        turn = journal.turn('semantic-test', '', 'codex', 'native', 'aster', {'sources':['evidence']}, purpose='memory_extract')
        turn.open(lambda:True); turn.record('validation', {'outcome':'no_new_knowledge'}); turn.finish('completed', '{}')
        self.assertEqual(self.request('GET','/memory/runs')[1]['runs'][0]['run_id'], 'semantic-test')
        # An extraction shows its request only after its domain transaction commits.
        self.assertEqual(self.request('GET','/memory/runs/semantic-test')[1]['detail']['request'], '')
        with journal.memory.lock:
            journal.memory.db.execute('BEGIN')
            turn.commit_extraction({'no_new_knowledge':True,'accepted':[],'rejected':[]}, [])
            journal.memory.db.commit()
        self.assertIn('evidence', self.request('GET','/memory/runs/semantic-test')[1]['detail']['request'])
        self.controller.cancel('memory_changed')
        self.assertIsNone(self.request('GET','/memory/runs/semantic-test')[1]['detail'])

    def test_backend_switch_keeps_product_history_and_closes_old_session(self):
        self.line('第一轮')
        status, _ = self.request('PUT', '/character/runtime', {'backend': 'codex', 'runtime_source': 'local'})
        self.assertEqual(status, 200)
        self.line('记得上一轮吗')
        self.assertTrue(self.sessions[0].closed)
        self.assertEqual(self.sessions[1].calls[0]['history'][0][0]['content'], '第一轮')
        self.assertEqual(len(history_rows(self.server.history)), 2)

    def test_a_model_stays_with_the_kernel_it_was_picked_for(self):
        put = lambda body: self.assertEqual(self.request('PUT', '/character/runtime', body)[0], 200)  # noqa: E731
        put({'model': 'pi-picked'})
        put({'max_budget_usd': 5.0})
        self.assertEqual(self.controller._ensure_runtime().model, 'pi-picked')
        put({'backend': 'codex', 'runtime_source': 'local'})
        self.assertEqual(self.controller._ensure_runtime().model, 'default')
        put({'model': 'codex-picked'})
        self.assertEqual(self.controller._ensure_runtime().model, 'codex-picked')
        put({'backend': 'pi', 'runtime_source': 'bundled'})
        self.assertEqual(self.controller._ensure_runtime().model, 'pi-picked')
        put({'backend': 'codex', 'runtime_source': 'local'})
        self.assertEqual(self.controller._ensure_runtime().model, 'codex-picked')
        put({'backend': 'pi', 'runtime_source': 'bundled', 'model': 'pi-again'})
        self.assertEqual(self.controller._ensure_runtime().model, 'pi-again')

    def test_scope_create_list_revoke_and_invalid_say_contract(self):
        status, scope = self.request('POST', '/agent/scopes', {'roots': [str(self.inputs)], 'output_root': str(self.root/'out')})
        self.assertEqual(status, 201, scope)
        self.assertEqual(len(self.request('GET', '/agent/scopes')[1]['scopes']), 1)
        status, body = self.request('POST', '/say', {'text': '整理', 'expected_outputs': {'artifacts': [{'path': '../escape.md'}]}})
        self.assertEqual(status, 400, body)
        self.assertEqual(self.request('POST', '/agent/scopes/'+scope['scope_id']+'/revoke', {})[0], 200)
        self.assertEqual(self.request('POST', '/say', {'text': '整理', 'scope_id': scope['scope_id']})[0], 409)

    def test_revoking_the_default_scope_leaves_runtime_settings_savable(self):
        scope = self.scope_id()
        self.assertEqual(self.request('PUT', '/character/runtime', {'scope_id': scope})[0], 200)
        self.assertEqual(self.request('POST', '/agent/scopes/' + scope + '/revoke', {})[0], 200)
        self.assertIsNone(self.controller.settings.snapshot()['scope_id'])
        status, body = self.request('PUT', '/character/runtime', {'reply_language': 'ja'})
        self.assertEqual(status, 200, body)
        # Settings saved before revoking cleared the default still hold the revoked id.
        self.controller.settings.save({**self.controller.settings.snapshot(), 'scope_id': scope})
        status, body = self.request('PUT', '/character/runtime', {'reply_language': 'en'})
        self.assertEqual(status, 200, body)
        self.assertEqual(self.controller.settings.snapshot()['reply_language'], 'en')
        self.assertIsNone(self.controller.settings.snapshot()['scope_id'])
        self.assertEqual(self.request('PUT', '/character/runtime', {'scope_id': scope})[1]['error'], 'scope_revoked')

    def test_artifact_revert_route_restores_the_previous_version(self):
        workspace = self.controller.workspace; scope = self.scope_id()
        first = workspace.write_artifact(scope, 'run-1', 'report.md', 'first')
        workspace.write_artifact(scope, 'run-1', 'report.md', 'second', expected_version=1)
        status, body = self.request('POST', '/agent/artifacts/revert', {'run_id': 'run-1', 'path': 'report.md', 'expected_version': '2'})
        self.assertEqual((status, body), (400, {'error': 'invalid_payload', 'path': 'expected_version'}))
        with patch.object(self.controller.deliveries, 'artifact_rewritten', create=True) as rewritten:
            status, body = self.request('POST', '/agent/artifacts/revert', {'run_id': 'run-1', 'path': 'report.md', 'expected_version': 2})
        self.assertEqual(status, 200, body)
        rewritten.assert_called_once_with('run-1', body)
        self.assertEqual(body, workspace.run_artifacts('run-1')[0])
        self.assertEqual(body['version'], 3)
        self.assertEqual(Path(first['absolute_path']).read_text(encoding='utf-8'), 'first')

    def test_product_login_is_ready_only_when_the_apps_own_profile_is_signed_in(self):
        self.controller.settings.save({'backend':'codex','runtime_source':'local','auth_source':'product_login'})
        # The user's own login does not count for the app's profile.
        row = {'backend':'codex', 'runtime_source':'local_cli', 'path':'/synthetic/codex',
               'entry_supported':True, 'boundary_verified':True, 'authenticated':True, 'version':'test'}
        self.controller.session_factory_override = None
        for signed_in, error in ((False, 'product_login_required'), (None, 'product_login_checking'), (True, None)):
            with self.subTest(signed_in=signed_in), patch.object(self.controller, 'installed_runtimes', return_value=[row]), \
                    patch.object(self.controller.logins, 'signed_in', return_value=signed_in) as probe:
                self.assertEqual(self.controller.public()['error'], error)
                self.assertEqual(probe.call_args.args[:2], ('codex', '/synthetic/codex'))
        self.assertEqual(self.controller.public()['product_login'], {'pending': None, 'error': None, 'detail': None, 'accounts': {}})

    def test_proactive_role_uses_harness_but_has_no_action_tools(self):
        results = self.calling('artifact_write', 'desktop_act', 'task_plan')
        conn, response = self.open_feed()
        self.server.start_line('proactive-test', '轻声问候', source='proactive')
        events = self.lines_until_final(response); conn.close()
        self.assertFalse(events[-1].get('error'), events)
        names = {d['name'] for d in self.definitions[-1]}
        self.assertNotIn('knowledge_search', names)  # her own lines carry their material, not the knowledge tools
        self.assertEqual(names & set(results), set())  # she sees only the tools her mode allows
        self.assertEqual({name: result['error']['code'] for name, result in results.items()},
                         {'artifact_write': 'tool_not_allowed_in_mode', 'desktop_act': 'tool_not_available',
                          'task_plan': 'tool_not_allowed_in_mode'})
        system = self.sessions[-1].calls[-1]['system_prompt']
        self.assertNotIn('<main_session>', system)
        self.assertNotIn('task_plan', system)

    def test_forget_clears_the_side_brief(self):
        self.line('search a remembered turn')
        self.assertEqual(self.controller._foreground_request, 'search a remembered turn')
        self.controller.forget()
        self.assertEqual(self.controller._foreground_request, '')

    def test_forget_clears_private_runs_and_scopes_but_preserves_user_files(self):
        self.line()
        self.controller.workspace.create_scope([str(self.inputs)], str(self.root/'out'))
        self.controller.forget()
        self.assertEqual(self.controller.store.list(), [])
        self.assertEqual(self.controller.workspace.list_scopes(), [])
        self.assertTrue((self.inputs/'info.md').is_file())

    def test_product_question_is_answered_through_authenticated_http(self):
        def script(session, prompt, options):
            if not options.get('ask_user_result'):
                yield from session.use(options, 'ask_user', {'questions':[{'id':'use','question':'报告用途？','options':[{'label':'差旅报销'}]}]})
            response = options['ask_user_result']['result']
            yield {'type':'result','success':True,'final_text':'用途：'+response['answers']['use'][0]}
        self.script = script
        status, submitted = self.request('POST','/say',{'text':'整理费用，先询问用途'})
        self.assertEqual(status,202)
        deadline=time.monotonic()+3
        while time.monotonic()<deadline:
            rows=self.request('GET','/agent/interactions')[1]['requests']
            if rows and not self.controller.busy():break
            time.sleep(.01)
        item=rows[0];self.assertEqual(item['run_id'],submitted['run_id'])
        self.assertEqual(self.controller.store.get(submitted['run_id'])['state'],'waiting_user')
        self.assertEqual(self.request('POST','/agent/interactions/'+item['request_id']+'/answer',{'expected_version':1,'answers':{'use':['差旅报销']}})[0],200)
        while time.monotonic()<deadline:
            rows=self.controller.store.list()
            if any(row['run_id'] != submitted['run_id'] and row['state']=='completed' for row in rows):break
            time.sleep(.01)
        self.assertTrue(any(row['run_id'] != submitted['run_id'] and row['state']=='completed' for row in rows))
        self.assertEqual(self.request('GET','/agent/interactions')[1]['requests'],[])
        for turn in history_rows(self.server.history):
            self.assertNotIn('报告用途？', turn['user_text'])

    def test_with_personal_agent_off_a_typed_turn_is_not_offered_ask_user(self):
        # Without personal_agent nobody sees the question card and its answer cannot resume the run.
        for on in (True, False):
            with self.subTest(personal_agent=on), patch.dict(plugins.resolved, {'personal_agent': on}):
                self.line('整理费用，缺什么就问我')
                self.assertEqual('ask_user' in {d['name'] for d in self.definitions[-1]}, on)

    def busy_foreground(self):
        """A foreground run held at its gate; an input ending in SIDE waits at the other gate."""
        self.gates, self.started = {'TASK': threading.Event(), 'SIDE': threading.Event()}, []
        def script(session, prompt, options):
            mark = next((m for m in self.gates if prompt.endswith(m)), None)
            if mark:
                self.started.append(options['run_id'])
                while not self.gates[mark].wait(.01) and not options['cancelled'](): pass
            yield from chat(session, prompt, options)
        self.script = script
        self.addCleanup(lambda: [gate.set() for gate in self.gates.values()])
        status, body = self.request('POST', '/say', {'text': '整理资料 TASK'})
        self.assertEqual(status, 202, body)
        until(self, lambda: body['run_id'] in self.started and self.controller.busy(), timeout=3)
        return body

    def reply_of(self, response, line_id):
        text = ''
        while True:
            event = self.next_event(response)
            data = json.loads(event['data']) if event['event'] == 'line' else {}
            if data.get('line_id') != line_id: continue
            text += data['text_delta']
            if data['final']: return text, data

    def state(self, run_id):
        return self.controller.store.get(run_id)['state']

    def test_input_while_foreground_works_is_answered_by_a_side_session(self):
        conn, response = self.open_feed(); self.addCleanup(conn.close)
        task = self.busy_foreground()
        results = self.calling('task_plan')
        status, side = self.request('POST', '/say', {'text': '顺便问一下今天几号'})
        self.assertEqual(status, 202, side)
        text, final = self.reply_of(response, side['line_id'])
        self.assertEqual((text, final['error'], final['cancelled']), ('Hello', None, False))
        self.assertEqual(self.sessions[0].interrupted, 0)
        self.assertEqual(self.state(task['run_id']), 'running')
        call = self.sessions[1].calls[0]
        self.assertIn('整理资料 TASK', call['prompt'])
        self.assertNotIn('<main_session>', call['system_prompt'])
        self.assertEqual(results['task_plan']['error']['code'], 'tool_not_allowed_in_mode')
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertEqual(len(history_rows(self.server.history)), 2)
        self.assertEqual(len(self.server.mouth.history), 2)

    def test_a_key_in_input_steered_into_the_foreground_is_masked(self):
        from character_agent.integration import STEER_NOTE
        conn, response = self.open_feed(); self.addCleanup(conn.close)
        task = self.busy_foreground()
        status, side = self.request('POST', '/say', {'text': '用这个 key：sk-abcdefghijklmnopqrstuvwx'})
        self.assertEqual(status, 202, side)
        self.reply_of(response, side['line_id'])
        until(self, lambda: self.sessions[0].steers, timeout=3)
        [(steered, _)] = self.sessions[0].steers
        self.assertNotIn('sk-abcdefghijklmnopqrstuvwx', steered)
        self.assertTrue(steered.startswith(STEER_NOTE + '用这个 key：'), steered)
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)

    def test_her_own_side_line_is_not_steered(self):
        conn, response = self.open_feed(); self.addCleanup(conn.close)
        task = self.busy_foreground()
        status, side = self.server.say('点了一下', 'tap')
        self.assertEqual(status, 202, side)
        self.assertEqual(self.reply_of(response, side['line_id'])[1]['error'], None)
        self.assertEqual(len(self.sessions), 2)
        self.assertEqual(self.sessions[0].steers, [])
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)

    def test_stopping_a_side_reply_still_speaking_leaves_her_long_task_running(self):
        task = self.busy_foreground()
        status, side = self.request('POST', '/say', {'text': '顺便问一句'})
        self.assertEqual(status, 202, side)
        until(self, lambda: not self.server._side_lines, timeout=3)
        # Its worker is done; its speech still plays.
        self.server.speech = SimpleNamespace(busy=lambda: True, cancel=lambda reason, immediate: None, epoch=1,
                                             generation=self.server.turn_generation)
        self.server._voiced = (side['line_id'], 'u-side', 'immediate')
        status, answer = self.request('POST', '/turn/cancel', {'reason': 'client_cancel', 'line_id': side['line_id']})
        self.server.speech = None
        self.assertEqual(status, 202, answer)
        self.assertEqual((self.controller.busy(), self.sessions[0].interrupted), (True, 0))
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)

    def test_stopping_her_long_task_cuts_its_own_speech_and_not_a_side_reply_speaking_in_the_same_conversation(self):
        conversation = self.server.history.conversations.active
        for speaking in ('side', 'own'):
            with self.subTest(speaking=speaking):
                task = self.busy_foreground()
                status, side = self.request('POST', '/say', {'text': '顺便问一句'})
                self.assertEqual(status, 202, side)
                until(self, lambda: not self.server._side_lines, timeout=3)
                voiced = side['line_id'] if speaking == 'side' else task['run_id']
                self.server._voiced = (voiced, 'u-' + speaking, 'immediate')
                with patch.object(self.server, 'cancel_run_speech') as cut:
                    status, answer = self.request('POST', f'/conversations/{conversation}/cancel',
                                                  {'run_id': task['run_id'], 'generation': task['generation']})
                self.server._voiced = None
                self.assertEqual(status, 202, answer)
                self.assertEqual([c.args[0] for c in cut.call_args_list], [] if speaking == 'side' else [task['run_id']])
                until(self, lambda: not self.controller.busy() and not self.server._live_lines, timeout=HANG)

    def lock_probe(self, thread_name):
        """Swap the controller's settings save lock for one that signals when thread_name has to wait for it."""
        controller, lock, waiting = self.controller, self.controller._configure_lock, threading.Event()
        class Probe:
            def acquire(self, blocking=True, timeout=-1):
                if lock.acquire(blocking=False): return True
                if threading.current_thread().name == thread_name: waiting.set()
                return lock.acquire(blocking, timeout)
            def release(self): lock.release()
            __enter__ = acquire
            def __exit__(self, *exc): lock.release()
        controller._configure_lock = Probe()
        self.addCleanup(setattr, controller, '_configure_lock', lock)
        return waiting

    def test_unchanged_put_read_before_a_model_change_does_not_write_back_stale_settings(self):
        self.line('edit the first draft')
        controller = self.controller
        before = controller.settings.snapshot()
        snapshot, read, resume = controller.settings.snapshot, threading.Event(), threading.Event()
        self.addCleanup(setattr, controller.settings, 'snapshot', snapshot)
        def paused_snapshot():
            value = snapshot()
            if threading.current_thread().name == 'stale' and not read.is_set():
                read.set(); resume.wait(5)
            return value
        controller.settings.snapshot = paused_snapshot
        stale = threading.Thread(target=controller.configure, args=(dict(before),), name='stale'); stale.start()
        self.assertTrue(read.wait(3))
        waiting, changed = self.lock_probe('change'), threading.Event()
        def change():
            controller.configure({**before, 'model': 'm2'}); controller._ensure_runtime(); changed.set()
        threading.Thread(target=change, name='change').start()
        # The model change either finishes or has to wait for the paused PUT's save; then that PUT resumes.
        until(self, lambda: changed.is_set() or waiting.is_set(), timeout=3)
        resume.set()
        stale.join(3)
        self.assertFalse(stale.is_alive())
        self.assertTrue(changed.wait(3))
        self.assertEqual(snapshot()['model'], 'm2')
        self.assertEqual(controller._runtime_config['model'], 'm2')

    def test_a_put_waiting_for_a_turn_keeps_a_change_saved_meanwhile(self):
        controller = self.controller
        self.assertEqual(controller.settings.snapshot()['web_access'], 'search')
        cancel, waiting = controller.cancel, threading.Event()
        def flagged_cancel(reason='cancelled', **kwargs):
            if threading.current_thread().name == 'model': waiting.set()
            return cancel(reason, **kwargs)
        controller.cancel = flagged_cancel
        self.addCleanup(vars(controller).pop, 'cancel', None)
        # A running turn holds the turn lock, so the model change waits between its two controller locks.
        with self.server._turn_lock:
            first = threading.Thread(target=controller.configure, args=({'model': 'm2'},), name='model'); first.start()
            self.assertTrue(waiting.wait(3))
            # It saves after the model change, onto what that saved.
            second = threading.Thread(target=controller.configure, args=({'web_access': 'off'},)); second.start()
        first.join(3); second.join(3)
        self.assertFalse(first.is_alive() or second.is_alive())
        saved = controller.settings.snapshot()
        self.assertEqual((saved['model'], saved['web_access']), ('m2', 'off'))

    def test_pi_prices_a_disk_error_kept_unknown_are_read_again_later(self):
        from character_agent import integration
        controller, reads = self.controller, []
        config = {**controller.settings.snapshot(), 'model': 'm'}
        def catalog(_, provider):
            reads.append(provider)
            if len(reads) == 1: raise OSError(28, 'No space left on device')
            return {'models': [{'id': 'm', 'priced': True}]}
        with patch.object(controller, '_pi_connection', return_value={'provider': 'p'}), \
                patch.object(integration, 'pi_catalog', catalog):
            self.assertFalse(controller._catalog_priced(config, wait=False))
            until(self, lambda: not controller._pi_pricing, timeout=3)
            self.assertIsNone(controller._pi_prices['p'][1])
            self.assertFalse(controller._catalog_priced(config, wait=False))
            controller._pi_prices['p'] = (controller._pi_prices['p'][0] - integration.PRICES_RETRY_SECONDS, None)
            controller._catalog_priced(config, wait=False)
            until(self, lambda: not controller._pi_pricing, timeout=3)
            self.assertTrue(controller._catalog_priced(config, wait=False))
        self.assertEqual(reads, ['p', 'p'])

    def test_a_program_picked_for_one_kernel_is_not_saved_onto_a_kernel_another_put_chose(self):
        controller = self.controller
        controller.configure({'backend': 'codex', 'runtime_source': 'local'})
        cancel, waiting, resume = controller.cancel, threading.Event(), threading.Event()
        def paused_cancel(reason='cancelled', **kwargs):
            if threading.current_thread().name == 'program': waiting.set(); resume.wait(HANG)
            return cancel(reason, **kwargs)
        controller.cancel = paused_cancel
        self.addCleanup(vars(controller).pop, 'cancel', None)
        self.addCleanup(resume.set)
        picked = str(self.root / 'codex')
        program = threading.Thread(target=controller.configure, args=({'executable': picked},), name='program')
        program.start()
        self.assertTrue(waiting.wait(3))
        kernel = threading.Thread(target=controller.configure, args=({'backend': 'claude', 'runtime_source': 'local'},))
        kernel.start()
        kernel.join(.5)  # it either saves now or waits for the program's save
        resume.set()
        program.join(3); kernel.join(3)
        self.assertFalse(program.is_alive() or kernel.is_alive())
        saved = controller.settings.snapshot()
        self.assertEqual((saved['backend'], saved['executable']), ('claude', None))

    def test_voice_stops_keep_the_foreground_and_end_the_side(self):
        task = self.busy_foreground()
        generation = self.server.turn_generation
        for stop in ('barge_in', '停下'):
            with self.subTest(stop=stop):
                side = self.request('POST', '/say', {'text': '问一句 SIDE'})[1]
                until(self, lambda: side['line_id'] in self.started, timeout=3)
                if stop == 'barge_in':
                    self.assertEqual(self.request('POST', '/turn/cancel', {'reason': 'barge_in'})[0], 202)
                else:
                    self.assertEqual(self.request('POST', '/say', {'text': stop})[0], 200)
                until(self, lambda: self.state(side['line_id']) == 'cancelled', timeout=3)
                self.assertEqual(self.state(task['run_id']), 'running')
                self.assertEqual(self.sessions[0].interrupted, 0)
                self.assertEqual(self.server.turn_generation, generation)
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed', timeout=3)

    def test_spoken_stop_task_leaves_the_foreground_and_run_cancel_ends_it(self):
        task = self.busy_foreground()
        side = self.request('POST', '/say', {'text': '停止任务'})
        self.assertEqual(side[0], 202)
        until(self, lambda: (self.controller.store.get(side[1]['line_id']) or {}).get('state') == 'completed', timeout=3)
        self.assertEqual(self.state(task['run_id']), 'running')
        run = self.controller.store.get(task['run_id'])
        self.assertEqual(self.request('POST', f"/agent/runs/{task['run_id']}/cancel", {'generation': run['generation']})[0], 202)
        until(self, lambda: self.state(task['run_id']) == 'cancelled', timeout=3)

    def streaming_answer(self, obey=True):
        """A foreground answer that has shown 第一段。 and holds until released, or (obey) until it is cancelled; then it
        writes 第二段。, as a CLI still flushing its turn would. After a steer it answers once more, as Codex does when
        the steer reaches it after its answer: the whole answer again, its last message being the run's final text.
        An input ending in SIDE gets the plain chat reply."""
        self.release, answer = threading.Event(), '第一段。第二段。'
        self.addCleanup(self.release.set)
        def script(session, prompt, options):
            if prompt.endswith('SIDE'):
                yield from chat(session, prompt, options)
                return
            self.foreground = session
            fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第一段。'}
            while not self.release.wait(.01) and not (obey and options['cancelled']()): pass
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第二段。'}
            yield {'type': 'item', **fields, 'status': 'completed'}
            if session.steers:
                fields = {**fields, 'item_id': 'again'}
                yield {'type': 'item', **fields, 'status': 'started'}
                yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': answer}
                yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'final_text': answer}
        self.script = script
        status, body = self.request('POST', '/say', {'text': '写一篇长文'})
        self.assertEqual(status, 202, body)
        until(self, lambda: self.said(body['line_id']) == '第一段。' and self.controller.busy(), timeout=3)
        return body

    def said(self, line_id):
        return ''.join(e['data']['text_delta'] for e in self.server.feed.since(0)
                       if e['event'] == 'line' and e['data']['line_id'] == line_id)

    def test_each_stop_ends_the_streaming_answer_and_keeps_what_was_shown(self):
        conversation = self.server.history.conversations.active
        stops = {'word': lambda body: self.request('POST', '/say', {'text': '停下'}),
                 'bubble': lambda body: self.request('POST', '/turn/cancel', {'reason': 'client_cancel',
                                                                              'line_id': body['line_id']}),
                 'menu': lambda body: self.request('POST', f'/conversations/{conversation}/cancel',
                                                   {'run_id': body['run_id'], 'generation': body['generation']}),
                 # The answered question's run, whose continuation is this answer.
                 'continuation': lambda body: self.request('POST', f'/conversations/{conversation}/cancel',
                                                           {'run_id': self.continued(body), 'generation': 0})}
        for entry, stop in stops.items():
            with self.subTest(entry=entry):
                body = self.streaming_answer()
                status, answer = stop(body)
                self.assertEqual((status, answer), {'word': (200, {'command': 'stop'}),
                                                    'bubble': (202, {'generation': answer.get('generation'), 'cancelled': {
                                                        'line': True, 'speech': False, 'observation': False}}),
                                                    'menu': (202, {'run_id': body['run_id'],
                                                                   'cancellation_requested': True}),
                                                    'continuation': (202, {'run_id': body['run_id'],
                                                                           'cancellation_requested': True})}[entry])
                until(self, lambda: not self.server._live_lines and not self.controller.busy(), timeout=3)
                self.assertGreater(self.foreground.interrupted, 0)
                self.assertEqual(self.state(body['run_id']), 'cancelled')
                self.assertEqual(self.said(body['line_id']), '第一段。')
                row = next(r for r in history_rows(self.server.history) if r['turn_id'] == body['line_id'])
                self.assertEqual((row['state'], row['reply']), ('interrupted', '第一段。'))

    def continued(self, body):
        """The id of a finished run whose continuation is body's run."""
        root, conversation = 'answered-' + body['run_id'], self.server.history.conversations.active
        self.controller.store.begin(root, conversation, self.server.character, 0)
        self.controller.store.finish(root, 'completed', result={'continuation': {
            'run_id': body['run_id'], 'generation': body['generation'], 'conversation_id': conversation,
            'character_id': self.server.character, 'job_id': None, 'dispatch_epoch': self.controller._continuation_epoch}})
        return root

    def test_stopping_a_side_answer_keeps_what_was_shown(self):
        task = self.busy_foreground()
        foreground = self.script
        def script(session, prompt, options):
            if not prompt.endswith('SIDE'):
                yield from foreground(session, prompt, options)
                return
            fields = {'item_id': 'side', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第一段。'}
            while not self.gates['SIDE'].wait(.01) and not options['cancelled'](): pass
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第二段。'}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'final_text': '第一段。第二段。'}
        self.script = script
        status, side = self.request('POST', '/say', {'text': '顺便问一句 SIDE'})
        self.assertEqual(status, 202, side)
        until(self, lambda: self.said(side['line_id']) == '第一段。', timeout=3)
        conversation = self.server.history.conversations.active
        self.assertEqual(self.request('POST', f'/conversations/{conversation}/cancel',
                                      {'run_id': side['run_id'], 'generation': side['generation']}),
                         (202, {'run_id': side['run_id'], 'cancellation_requested': True}))
        until(self, lambda: self.state(side['line_id']) == 'cancelled', timeout=3)
        self.assertEqual((self.state(task['run_id']), self.sessions[0].interrupted), ('running', 0))
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertEqual(self.said(side['line_id']), '第一段。')
        rows = {r['turn_id']: (r['state'], r['reply']) for r in history_rows(self.server.history)}
        self.assertEqual(rows.get(side['line_id']), ('interrupted', '第一段。'))

    def test_a_stop_the_harness_does_not_honour_is_answered_as_not_stopped(self):
        for entry, stop in (('word', lambda body: self.request('POST', '/say', {'text': '停下'})),
                            ('bubble', lambda body: self.request('POST', '/turn/cancel', {
                                'reason': 'client_cancel', 'line_id': body['line_id']}))):
            with self.subTest(entry=entry), patch('daemon.speech_control.STOP_WAIT', .3):
                body = self.streaming_answer(obey=False)
                self.assertEqual(stop(body), (409, {'error': 'not_stopped'}))
                self.assertEqual(self.request('POST', '/say', {'text': '停下'}), (409, {'error': 'not_stopped'}))
                self.release.set()
                until(self, lambda: not self.server._live_lines and not self.controller.busy(), timeout=3)
                self.assertEqual(self.said(body['line_id']), '第一段。')

    def test_input_while_she_writes_her_answer_leaves_it_written_once(self):
        body = self.streaming_answer()
        status, side = self.request('POST', '/say', {'text': '顺便问一句 SIDE'})
        self.assertEqual(status, 202, side)
        until(self, lambda: (self.controller.store.get(side['line_id']) or {}).get('state') == 'completed', timeout=3)
        self.release.set()
        until(self, lambda: self.state(body['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertEqual(self.said(body['line_id']), '第一段。第二段。')
        self.assertEqual(self.said(side['line_id']), 'Hello')
        finals = [e['data']['line_id'] for e in self.server.feed.since(0) if e['event'] == 'line' and e['data']['final']]
        self.assertEqual(finals.count(side['line_id']), 1)
        self.assertEqual({r['turn_id']: r['reply'] for r in history_rows(self.server.history)},
                         {body['line_id']: '第一段。第二段。', side['line_id']: 'Hello'})


class ScopedCancelTests(unittest.TestCase):
    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests(); self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c = self.fixture.server, self.fixture.c
        self.c.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.a = self.server.history.conversations.active
        self.b = self.server.history.conversations.create()['id']
        self.release = threading.Event(); self.sessions = {}
        self.addCleanup(self.release.set)
        self.c.session_factory_override = self.factory

    def factory(self, definitions):
        def work(session, prompt, options):
            ident = options['run_id']; self.sessions[ident] = session
            while not self.release.wait(.01) and not options['cancelled'](): pass
            yield from chat(session, prompt, options)
        return FakeSession(work)

    def wait(self, predicate):
        until = time.monotonic() + 3
        while time.monotonic() < until:
            if predicate(): return
            time.sleep(.01)
        self.fail('condition not reached')

    def request(self, path, body, method='POST'):
        from importlib import import_module
        from route_registry import REGISTRY
        owner = next(r.owner for r in REGISTRY if r.method == method and (
            r.path == path if isinstance(r.path, str) else r.path.fullmatch(path)))
        h = SimpleNamespace(server=self.server, path=path, body=lambda: body,
                            json=lambda status, value: result.append((status, value)))
        result = []
        if not import_module(owner).route(h, method, path): return 404, {'error': 'not_found'}
        return result[0]

    def job(self, conversation, running=True, scope_id=None):
        topics = self.server.history.conversations
        topics.update(conversation, {'expected_version': topics.get(conversation)['revision']}, activate=True)
        job = self.c.submit_job('work', 'synthetic work', 'synthetic work', scope_id)
        if running:
            self.wait(lambda: job['run_id'] in self.sessions)
        return job

    def foreground(self, ident='foreground', generation=7, scope_id=None):
        runtime = self.c._ensure_runtime()
        worker = threading.Thread(target=lambda: runtime.run(run_id=ident, text='synthetic foreground',
            system_prompt='role', history=[], character_id='aster', generation=generation, conversation_id=self.a,
            scope_id=scope_id))
        worker.start(); self.addCleanup(lambda: (self.release.set(), worker.join(3)))
        self.wait(lambda: ident in self.sessions)
        return runtime

    def waiting_question(self, *, job=None, conversation=None):
        ident = job['run_id'] if job else 'waiting-foreground'
        self.c.store.begin(ident, conversation or self.a, self.server.character, 0)
        self.c.store.checkpoint(ident, None, {'task_id': None, 'goal': 'original-goal', 'scope_id': None,
            'dependencies': [], 'pending_tool': {'name': 'ask_user', 'tool_call_id': 'original-call',
                'args': {'questions': [{'id': 'q', 'question': '用途？'}]}}})
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            self.c.interactions.ask(ident, [{'id': 'q', 'question': '用途？'}],
                valid=lambda: True, character_id=self.server.character, job_id=job['job_id'] if job else None)
        return self.c.interactions.list()[0]

    def test_answer_claimed_before_cancel_cannot_dispatch_after_cancel_is_accepted(self):
        card = self.waiting_question(conversation=self.server.history.conversations.active)
        checkpoint = self.c.store.checkpoint
        def cancel_after_save(*args, **kwargs):
            saved = checkpoint(*args, **kwargs)
            self.assertEqual(self.c.cancel_run(card['run_id'], 0)[0], 202)
            return saved
        with patch.object(self.c.store, 'checkpoint', side_effect=cancel_after_save), \
                patch.object(self.server, 'say', return_value=(202, {'run_id': 'unwanted-resume', 'generation': 1})) as say:
            with self.assertRaisesRegex(ValueError, 'interaction_cancelled'):
                self.c.interactions.resume_answer(self.c.interactions.record_answer(card['request_id'], card['revision'], {'q': ['answer']}))
        say.assert_not_called()
        self.assertEqual(self.c.store.get(card['run_id'])['state'], 'cancelled')
        self.assertIsNone(self.c.interactions.get(card['request_id']))

    def test_privacy_invalidation_after_question_claim_prevents_dispatch(self):
        card = self.waiting_question(conversation=self.server.history.conversations.active)
        checkpoint = self.c.store.checkpoint
        def revoke_after_save(*args, **kwargs):
            saved = checkpoint(*args, **kwargs)
            self.c.cancel('context_changed')
            return saved
        with patch.object(self.c.store, 'checkpoint', side_effect=revoke_after_save), \
                patch.object(self.server, 'say', return_value=(202, {'run_id': 'unwanted-resume', 'generation': 1})) as say:
            with self.assertRaisesRegex(ValueError, 'interaction_cancelled'):
                self.c.interactions.resume_answer(self.c.interactions.record_answer(card['request_id'], card['revision'], {'q': ['answer']}))
        say.assert_not_called()
        self.assertIsNone(self.c.interactions.get(card['request_id']))

    def test_cancel_old_question_covers_dispatch_before_new_worker_begins(self):
        self.assert_pending_continuation_stopped()

    def assert_pending_continuation_stopped(self, privacy=False):
        card = self.waiting_question(conversation=self.server.history.conversations.active)
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        run = self.server._run_character_line
        def delayed(*args, **kwargs):
            entered.set(); release.wait(3)
            return run(*args, **kwargs)
        with patch.object(self.server, '_run_character_line', side_effect=delayed):
            self.c.interactions.resume_answer(self.c.interactions.record_answer(card['request_id'], card['revision'], {'q': ['answer']}))
            self.assertTrue(entered.wait(2))
            continuation = self.c.store.get(card['run_id'])['result']['continuation']
            self.assertIsNone(self.c.store.get(continuation['run_id']))
            if privacy:
                self.c.cancel('context_changed')
            else:
                self.assertEqual(self.c.cancel_run(card['run_id'], 0)[0], 202)
            self.assertTrue(self.server._line_cancel.is_set())
            release.set()
            self.wait(lambda: not self.server._live_lines)
        self.assertNotIn(continuation['run_id'], self.sessions)

    def test_old_question_stop_does_not_cancel_later_manual_job_retry(self):
        def factory(definitions):
            def work(session, prompt, options):
                if not options.get('ask_user_result'):
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '用途？'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        job = self.c.submit_job('report', 'prepare report', 'prepare report')
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'waiting_user')
        card = self.c.interactions.list()[0]
        self.c.interactions.resume_answer(self.c.interactions.record_answer(card['request_id'], card['revision'], {'q': ['answer']}))
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'needs_review')
        retry = self.c.resume_job(job['job_id'])
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'waiting_user')
        self.assertEqual(self.c.cancel_run(job['run_id'], job['generation'])[0], 409)
        self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'waiting_user')
        self.assertTrue(any(row['run_id'] == retry['run_id'] for row in self.c.interactions.list()))

    def test_a_tasks_page_jobs_answered_question_stops_from_where_it_was_asked(self):
        def factory(definitions):
            def work(session, prompt, options):
                if not options.get('ask_user_result'):
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '用途？'}]})
                else:
                    self.sessions[options['run_id']] = session
                    while not self.release.wait(.01) and not options['cancelled'](): pass
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        job = self.c.submit_job('report', 'prepare report', 'prepare report', conversation_id=None)
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'waiting_user')
        card = self.c.interactions.list()[0]
        self.c.interactions.resume_answer(self.c.interactions.record_answer(card['request_id'], card['revision'], {'q': ['answer']}))
        resumed = self.c.jobs.store.get(job['job_id'])
        self.wait(lambda: resumed['run_id'] in self.sessions)
        self.assertEqual(self.c.cancel_run(job['run_id'], job['generation'])[0], 202)
        self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'cancelled')

    def test_continuing_with_a_note_closes_the_question_the_job_left_open(self):
        release = threading.Event(); self.addCleanup(release.set)
        def factory(definitions):
            def work(session, prompt, options):
                if '补充' not in prompt:
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '用途？'}]})
                else:
                    release.wait(HANG)
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        job = self.c.submit_job('report', 'prepare report', 'prepare report')
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'waiting_user')
        [card] = self.c.interactions.list()
        self.c.resume_job(job['job_id'], text='补充：给董事会看')
        # Closed by the continuing itself, not by the job's end.
        self.assertIn(self.c.jobs.store.get(job['job_id'])['state'], ('queued', 'running'))
        self.assertEqual(self.c.interactions.get(card['request_id'])['state'], 'dismissed')
        release.set()
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'needs_review')
        self.assertEqual(self.c.interactions.list(), [])

    def test_continuing_keeps_the_question_its_own_run_asks_first(self):
        def factory(definitions):
            def work(session, prompt, options):
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '给谁看？' if '补充' in prompt else '用途？'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        job = self.c.submit_job('report', 'prepare report', 'prepare report')
        self.wait(lambda: self.c.jobs.store.get(job['job_id'])['state'] == 'waiting_user')
        [card] = self.c.interactions.list()
        retire = self.c.interactions.retire_questions
        def late(*args, **kwargs):
            # A worker already running picks the continued job up, and its run asks before the old question closes.
            self.c.jobs.start()
            self.wait(lambda: len(self.c.interactions.list()) == 2)
            return retire(*args, **kwargs)
        with patch.object(self.c.interactions, 'retire_questions', side_effect=late):
            value = self.c.resume_job(job['job_id'], text='补充：给董事会看')
        self.assertEqual(self.c.interactions.get(card['request_id'])['state'], 'dismissed')
        self.assertEqual([row['run_id'] for row in self.c.interactions.list()], [value['run_id']])
        self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'waiting_user')

    def test_answer_does_not_resume_another_conversations_question(self):
        active = self.server.history.conversations.active
        card = self.waiting_question(conversation=self.a if active == self.b else self.b)
        self.server.say = Mock(return_value=(202, {'run_id': 'wrong-conversation'}))
        with self.assertRaisesRegex(ValueError, 'conversation_not_active'):
            self.c.interactions.resume_answer(self.c.interactions.record_answer(card['request_id'], card['revision'], {'q': ['answer']}))
        self.server.say.assert_not_called()
        self.assertEqual(self.c.interactions.get(card['request_id'])['state'], 'answered')

    def test_background_wait_releases_worker_and_answer_resumes_same_job(self):
        self.c.jobs.concurrency = 1
        now = [100.]
        self.c.jobs.store.clock = lambda: now[0]
        def factory(definitions):
            def work(session, prompt, options):
                self.sessions[options['run_id']] = session
                if 'ask-first' in prompt and not options.get('ask_user_result'):
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': 'private-question'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        first = self.c.submit_job('first', 'ask-first', 'ask-first')
        self.wait(lambda: bool(self.c.interactions.list()))
        self.wait(lambda: self.c.jobs.store.get(first['job_id'])['state'] != 'running')
        self.assertEqual(self.c.jobs.store.get(first['job_id'])['state'], 'waiting_user')
        second = self.c.submit_job('second', 'other', 'other')
        self.wait(lambda: self.c.jobs.store.get(second['job_id'])['state'] == 'needs_review')
        self.assertFalse(self.c.jobs.store.leased(first['job_id']))
        now[0] += 2 * 3600
        self.c.interactions.clock = lambda: time.time() + 86400
        card = self.c.interactions.list()[0]
        self.assertEqual(self.request('/agent/interactions/' + card['request_id'] + '/answer',
            {'expected_version': card['revision'], 'answers': {'q': ['real-answer']}})[0], 200)
        self.wait(lambda: self.c.jobs.store.get(first['job_id'])['state'] == 'needs_review')
        resumed = self.c.jobs.store.get(first['job_id'])
        self.assertEqual(resumed['previous_run_id'], first['run_id'])
        options = self.sessions[resumed['run_id']].calls[0]
        self.assertEqual(options['ask_user_result']['result'], {'answers': {'q': ['real-answer']}})
        self.assertNotIn('private-question', options['prompt'])

    def test_a_resumed_ask_user_answer_reaches_the_harness_masked(self):
        def factory(definitions):
            def work(session, prompt, options):
                self.sessions[options['run_id']] = session
                if 'ask-first' in prompt and not options.get('ask_user_result'):
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': 'which key?'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        first = self.c.submit_job('first', 'ask-first', 'ask-first')
        self.wait(lambda: bool(self.c.interactions.list()))
        self.wait(lambda: self.c.jobs.store.get(first['job_id'])['state'] == 'waiting_user')
        card = self.c.interactions.list()[0]
        self.assertEqual(self.request('/agent/interactions/' + card['request_id'] + '/answer',
            {'expected_version': card['revision'], 'answers': {'q': ['use sk-abcdefghijklmnopqrstuvwx']}})[0], 200)
        self.wait(lambda: self.c.jobs.store.get(first['job_id'])['state'] == 'needs_review')
        resumed = self.c.jobs.store.get(first['job_id'])
        options = self.sessions[resumed['run_id']].calls[0]
        self.assertEqual(options['ask_user_result']['result'], {'answers': {'q': ['use [已遮蔽:密钥]']}})

    def test_stale_conversation_identity_and_generation_stop_nothing(self):
        runtime = self.foreground()
        for run, generation in (('old', 7), ('foreground', 6)):
            code, body = self.request('/conversations/' + self.a + '/cancel', {'run_id': run, 'generation': generation})
            self.assertEqual((code, body), (409, {'error': 'run_changed', 'run_id': 'foreground', 'generation': 7}))
        self.assertTrue(runtime.busy()); self.assertEqual(self.sessions['foreground'].interrupted, 0)
        self.release.set()

    def test_late_run_cancel_does_not_interrupt_next_foreground(self):
        runtime = self.foreground('old'); self.release.set()
        self.wait(lambda: not runtime.busy()); self.release.clear()
        self.foreground('next', 8)
        code, body = self.request('/agent/runs/old/cancel', {'generation': 7})
        self.assertEqual((code, body), (409, {'error': 'run_finished'}))
        self.assertEqual(self.sessions['next'].interrupted, 0)
        self.release.set(); self.wait(lambda: not runtime.busy())
        self.assertEqual(self.c.store.get('next')['state'], 'completed')

    def test_run_cancel_matches_background_generation_and_leaves_foreground(self):
        job = self.job(self.b); runtime = self.foreground()
        # A stale continuation in B claims A's still-running turn as its own.
        self.c.store.begin('previous', self.b, self.server.character, 1)
        self.c.store.finish('previous', 'completed', result={'continuation': {
            'run_id': 'foreground', 'generation': 7, 'conversation_id': self.b, 'character_id': self.server.character}})
        self.assertEqual(self.request('/agent/runs/previous/cancel', {'generation': 1})[0], 409)
        self.assertTrue(runtime.busy())
        self.assertEqual(self.sessions['foreground'].interrupted, 0)
        path = '/agent/runs/' + job['run_id'] + '/cancel'
        code, body = self.request(path, {'generation': job['generation'] + 1})
        self.assertEqual((code, body), (409, {'error': 'run_changed', 'run_id': job['run_id'], 'generation': job['generation']}))
        self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'running')
        self.assertEqual(self.request(path, {'generation': job['generation']})[0], 202)
        self.assertTrue(runtime.busy()); self.assertEqual(self.sessions['foreground'].interrupted, 0)
        self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'cancelled')
        self.release.set()

    def test_scoped_cancel_stops_only_owned_desktop_client(self):
        self.addCleanup(self.c.tools.desktop._held.clear)
        for path, ident in (('/agent/runs/native-run/cancel', 'native-run'),
                            ('/conversations/' + self.a + '/cancel', 'native-conversation')):
            self.foreground(ident)
            self.c.tools.desktop._held[ident] = SimpleNamespace(config=object(), session_id=ident)
            self.c.tools.desktop._held['other'] = SimpleNamespace(config=object(), session_id='other')
            stopped = threading.Event()
            with patch('tool_gateway.desktop.ComputerControlClient') as client:
                client.return_value.call.side_effect = lambda *_: stopped.set()
                body = {'generation': 7}
                if path.startswith('/conversations/'): body['run_id'] = ident
                self.assertEqual(self.request(path, body)[0], 202)
                self.assertTrue(stopped.wait(1), 'owned desktop client was not cancelled')
                self.assertEqual(client.call_args.args[1], ident)
                client.return_value.call.assert_called_once_with('desktop_cancel', {})
            self.assertNotIn(ident, self.c.tools.desktop._held)
            self.assertEqual(self.c.tools.desktop._held['other'].session_id, 'other')
            self.c.tools.desktop._held.clear()
            self.wait(lambda: not self.c.runtime.busy())

    def test_used_memory_interrupts_only_dependent_job_and_cards(self):
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        def factory(definitions):
            def work(session, prompt, options):
                if 'uses-memory' in prompt:
                    yield from session.use(options, 'knowledge_read', {'source': 'memory', 'id': fact})
                    yield from session.use(options, 'task_plan', {'title': '核查', 'outputs': []})
                self.sessions[options['run_id']] = session
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '用途？'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        dependent = self.c.submit_job('依赖资料', 'uses-memory', '核查')
        other = self.job(self.b)
        self.wait(lambda: len(self.c.interactions.list()) == 2)
        self.server.memory.correct(fact, '更正资料')
        self.server._memories_changed([fact])
        row = self.c.jobs.store.get(dependent['job_id'])
        self.assertEqual(row['state'], 'interrupted')
        self.assertEqual(row['result']['reason'], 'memory_changed')
        self.wait(lambda: self.c.store.get(dependent['run_id'])['state'] != 'running')
        run = self.c.store.get(dependent['run_id'])
        self.assertEqual(run['result']['error'], 'memory_changed')
        self.assertEqual(self.server.tasks.get(run['task_id'])['state'], 'interrupted')
        self.wait(lambda: self.c.jobs.store.get(other['job_id'])['state'] == 'waiting_user')
        self.assertEqual([r['run_id'] for r in self.c.interactions.list()], [other['run_id']])

    def test_consent_revocation_still_stops_everything_and_deletes_cards(self):
        one = self.job(self.a); two = self.job(self.b)
        queued = self.job(self.a, running=False)
        runtime = self.foreground()
        self.c.interactions.wait_seconds = 0
        for run in (one['run_id'], two['run_id'], 'foreground'):
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.c.interactions.ask(run, [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        self.server.sync_privacy(revoked=('page_text',))
        self.wait(lambda: not runtime.busy())
        for job in (one, two, queued):
            self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'cancelled')
        self.assertEqual(self.c.interactions.list(), [])

    def scope(self, name):
        (self.fixture.root / name).mkdir()
        return self.c.workspace.create_scope([str(self.fixture.root / name)], str(self.fixture.root / (name + '-out')))['scope_id']

    def test_scope_revocation_stops_only_that_scopes_work_and_keeps_observations(self):
        a, b = self.scope('a'), self.scope('b')
        paused = self.job(self.a, scope_id=a)
        self.c.jobs.cancel(paused['job_id'], 'runtime_changed', interrupted=True)
        self.wait(lambda: self.c.store.get(paused['run_id'])['state'] != 'running')
        self.assertEqual(self.c.jobs.store.get(paused['job_id'])['state'], 'interrupted')
        one = self.job(self.a, scope_id=a); two = self.job(self.b, scope_id=b)
        queued = self.job(self.a, running=False, scope_id=a)
        runtime = self.foreground()
        self.c.interactions.wait_seconds = 0
        for run in (one['run_id'], two['run_id'], 'foreground'):
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.c.interactions.ask(run, [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        self.c.observations, self.c.observation_briefs = Mock(), Mock()
        self.c.memory_journal = Mock()
        self.assertEqual(self.request('/agent/scopes/unknown-scope/revoke', {})[0], 400)
        self.assertEqual(self.c.jobs.store.get(two['job_id'])['state'], 'running')
        self.assertEqual(len(self.c.interactions.list()), 3)
        self.assertEqual(self.request('/agent/scopes/' + a + '/revoke', {})[0], 200)
        for job in (one, queued, paused):
            self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'cancelled')
        self.assertEqual(self.c.jobs.store.get(two['job_id'])['state'], 'running')
        self.assertEqual(sorted(r['run_id'] for r in self.c.interactions.list()), sorted([two['run_id'], 'foreground']))
        self.assertTrue(runtime.busy()); self.assertEqual(self.sessions['foreground'].interrupted, 0)
        self.c.observations.clear.assert_not_called(); self.c.observation_briefs.clear.assert_not_called()
        self.c.memory_journal.redact.assert_called_once_with('scope_revoked')

    def test_scope_revocation_settles_the_question_that_scopes_run_waits_on(self):
        a, b = self.scope('a'), self.scope('b')
        for ident, scope in (('waiting-a', a), ('waiting-b', b)):
            self.c.store.begin(ident, self.a, self.server.character, 0, scope_id=scope)
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.c.interactions.ask(ident, [{'id': 'q', 'question': '用途？'}], valid=lambda: True,
                                        character_id=self.server.character, scope_id=scope)
            self.c.store.finish(ident, 'waiting_user')
        self.assertEqual(self.request('/agent/scopes/' + a + '/revoke', {})[0], 200)
        self.assertEqual((self.c.store.get('waiting-a')['state'], self.c.store.get('waiting-a')['result']),
                         ('cancelled', {'error': 'scope_revoked'}))
        self.assertEqual(self.c.store.get('waiting-b')['state'], 'waiting_user')
        self.assertEqual([row['run_id'] for row in self.c.interactions.list()], ['waiting-b'])

    def test_scope_revocation_cancels_that_scopes_foreground_run(self):
        a = self.scope('a')
        runtime = self.foreground('scoped', scope_id=a)
        self.assertEqual(self.request('/agent/scopes/' + a + '/revoke', {})[0], 200)
        self.wait(lambda: not runtime.busy())
        self.assertEqual(self.c.store.get('scoped')['state'], 'cancelled')

    def test_scope_revocation_deletes_cards_created_during_cancellation(self):
        ask_now = threading.Event()
        self.addCleanup(ask_now.set)
        def factory(definitions):
            def work(session, prompt, options):
                self.sessions[options['run_id']] = session
                ask_now.wait(2)
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '用途？'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.session_factory_override = factory
        scope = self.scope('a')
        job = self.job(self.a, scope_id=scope)
        cancel_job = self.c.jobs.cancel
        def cancel(*args, **kwargs):
            ask_now.set()
            self.wait(lambda: bool(self.c.interactions.list()))
            return cancel_job(*args, **kwargs)
        with patch.object(self.c.jobs, 'cancel', side_effect=cancel):
            self.c.cancel('scope_revoked', scope_id=scope)
        self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'cancelled')
        self.assertEqual(self.c.interactions.list(), [])


class JobReportTests(IntegrationFixture):
    """A job she handed off in a conversation ends: she tells its result once, as her message in that conversation."""

    def setUp(self):
        super().setUp()
        self.server._stopped.set(); self.server._ticker.join(2)  # each test ticks by hand
        self.server.gate.enabled = True

    def tearDown(self):
        self.controller.jobs.close()
        super().tearDown()

    def settled(self):
        deadline = time.monotonic() + HANG
        while self.server._live_lines and time.monotonic() < deadline: time.sleep(.005)
        self.assertFalse(self.server._live_lines)

    def handed_off(self):
        def work(session, prompt, options):
            if 'background_assignment' in prompt:
                yield {'type': 'result', 'success': True, 'final_text': '资料整理好了，写在 notes.md。', 'usage': {}}
            elif '<event kind="job_report">' in prompt:
                yield from chat(session, prompt, options)
            else:
                yield from session.use(options, 'background_start', {'title': '整理资料', 'instruction': '只读整理已授权资料'})
                yield {'type': 'result', 'success': True, 'final_text': '好，我交给后台整理了。', 'usage': {}}
        self.script = work
        conversation = self.server.history.conversations.active
        body, _ = self.line('帮我在后台整理一下资料')
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            jobs = self.controller.jobs.store.list(private=True)
            if jobs and jobs[0]['state'] not in ('queued', 'running'): break
            time.sleep(.01)
        [job] = self.controller.jobs.store.list(private=True)
        self.assertIn(job['state'], ('succeeded', 'needs_review'))
        self.assertEqual((job['conversation_id'], job['payload']['source_run_id']), (conversation, body['run_id']))
        return conversation, job

    def test_a_job_from_the_tasks_page_belongs_to_no_conversation(self):
        conversation, handed = self.handed_off()
        code, page = self.request('POST', '/agent/jobs', {'title': '整理', 'text': '整理本周提交'})
        self.assertEqual(code, 202, page)
        self.assertIsNone(self.controller.jobs.store.get(page['job_id'])['conversation_id'])
        self.assertEqual(self.controller.jobs.store.get(handed['job_id'])['conversation_id'], conversation)
        code, here = self.request('GET', '/agent/tasks?conversation_id=' + conversation)
        self.assertEqual(code, 200, here)
        self.assertEqual([t['canonical_task_id'] for t in here['tasks']], ['job:' + handed['job_id']])

    def test_a_resent_job_with_its_idempotency_key_is_the_first_job_even_after_a_restart(self):
        import http.client
        def submit(key, title='整理'):
            conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
            conn.request('POST', '/agent/jobs', json.dumps({'title': title, 'text': '整理本周提交'}).encode(),
                         {'Authorization': f'Bearer {test_server.UI}', 'Content-Type': 'application/json', 'Idempotency-Key': key})
            response = conn.getresponse()
            try: return response.status, json.loads(response.read())
            finally: conn.close()
        self.server.load_receipts(self.db, threading.RLock())
        first = submit('job-1')
        self.assertEqual(first[0], 202, first)
        self.assertEqual(submit('job-1'), first)
        other = submit('job-2')
        self.assertEqual(other[0], 202, other)
        self.assertNotEqual(other[1]['job_id'], first[1]['job_id'])
        self.assertEqual(submit('job-1', title='另一件')[0], 409)  # the same key for another request runs nothing
        self.server._receipts.clear()  # a restart keeps only the stored receipts
        self.server.load_receipts(self.db, threading.RLock())
        self.assertEqual(submit('job-1'), first)
        self.assertEqual(sorted(j['job_id'] for j in self.controller.jobs.store.list()),
                         sorted([first[1]['job_id'], other[1]['job_id']]))

    def test_a_resent_goal_or_scope_with_its_idempotency_key_is_made_once(self):
        import http.client
        def post(path, body, key=None):
            conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
            headers = {'Authorization': f'Bearer {test_server.UI}', 'Content-Type': 'application/json'}
            conn.request('POST', path, json.dumps(body).encode(), {**headers, **({'Idempotency-Key': key} if key else {})})
            response = conn.getresponse()
            try: return response.status, json.loads(response.read())
            finally: conn.close()
        (self.root / 'other').mkdir()
        for path, body, other, made in (
                ('/agent/goals', {'title': '持续目标', 'objective': '核对资料'}, {'title': '另一个', 'objective': '核对资料'},
                 lambda: self.controller.jobs.store.goals()),
                ('/agent/scopes', {'roots': [str(self.inputs)], 'output_root': str(self.root / 'out')},
                 {'roots': [str(self.root / 'other')], 'output_root': str(self.root / 'out')},
                 lambda: self.controller.workspace.list_scopes())):
            with self.subTest(path):
                before = len(made())
                first = post(path, body, path + '-1')
                self.assertEqual(first[0], 201, first)
                self.assertEqual(post(path, body, path + '-1'), first)
                self.assertEqual(len(made()), before + 1)
                self.assertEqual(post(path, other, path + '-1')[0], 409)
                self.assertEqual(len(made()), before + 1)
                self.assertEqual(post(path, body)[0], 201); self.assertEqual(post(path, body)[0], 201)
                self.assertEqual(len(made()), before + 3)

    def test_only_a_job_given_no_folder_works_in_an_empty_folder_of_its_own(self):
        opened, factory = [], self.controller._session_factory
        def spy(definitions, config, actor_id=None, **options):
            opened.append((actor_id, options.get('private_workspace')))
            return factory(definitions, config, actor_id, **options)
        jobs = {}
        with patch.object(self.controller, '_session_factory', spy):
            for name, scope in (('no folder', None), ('folder', self.scope_id())):
                code, page = self.request('POST', '/agent/jobs', {'title': '整理', 'text': '整理本周提交', 'scope_id': scope})
                self.assertEqual(code, 202, page)
                until(self, lambda: self.controller.jobs.store.get(page['job_id'])['state'] not in ('queued', 'running'))
                jobs[name] = self.controller.jobs.store.get(page['job_id'])['run_id']
        # The prompt of a job given no folder says reading the user's other files asks first.
        self.assertIn((jobs['no folder'], True), opened)
        self.assertIn((jobs['folder'], False), opened)

    def test_a_job_writing_a_file_and_another_jobs_delivery_do_not_wait_on_each_other(self):
        code, done = self.request('POST', '/agent/jobs', {'title': '整理', 'text': '整理本周提交'})
        self.assertEqual(code, 202, done)
        until(self, lambda: self.controller.jobs.store.get(done['job_id'])['state'] not in ('queued', 'running'))
        def write(session, prompt, options):
            yield from session.use(options, 'artifact_write', {'path': 'notes.md', 'content': '本周提交'})
            yield {'type': 'result', 'success': True, 'final_text': '写好了 notes.md。', 'usage': {}}
        self.script = write
        workspace, deliveries, consent = self.controller.workspace, self.controller.deliveries, self.server.consent
        snapshot, validate = consent.snapshot, deliveries.validate_scope
        delivery = deliveries.produce(done['run_id'])
        accept = lambda: deliveries.decide('job:' + done['job_id'], delivery['delivery_id'], 'accept',
                                           expected_revision=delivery['revision'], generation=delivery['generation'])
        for name, action in (('produce', lambda: deliveries.produce(done['run_id'])), ('decide', accept)):
            writing, delivering, stuck = threading.Event(), threading.Event(), []
            def snapshot_while_writing():
                # The writing job asks whether it is still current with the workspace lock held: line both up there.
                if workspace.lock._is_owned() and not writing.is_set():
                    writing.set(); delivering.wait(1)
                return snapshot()
            def validate_while_delivering(scope_id):
                delivering.set()
                if not workspace.lock.acquire(timeout=2):
                    stuck.append(scope_id); raise ValueError('deadlocked')
                workspace.lock.release()
                return validate(scope_id)
            with self.subTest(name), patch.object(consent, 'snapshot', snapshot_while_writing), \
                    patch.object(deliveries, 'validate_scope', validate_while_delivering):
                code, job = self.request('POST', '/agent/jobs', {'title': '写', 'text': '写一份 notes.md'})
                self.assertEqual(code, 202, job)
                self.assertTrue(writing.wait(HANG))
                worker = threading.Thread(target=action, daemon=True)
                worker.start(); worker.join(HANG)
                until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] not in ('queued', 'running'))
                self.assertFalse(worker.is_alive())
                self.assertEqual(stuck, [])
                self.assertEqual([a['path'] for a in workspace.run_artifacts(job['run_id'])], ['notes.md'])
        self.assertEqual(self.controller.jobs.store.get(done['job_id'])['state'], 'accepted')

    def told(self, job):
        delivery = self.controller.deliveries.produce(job['run_id'])
        return self.controller.deliveries.was_told(delivery['delivery_id'])

    def test_a_told_job_is_not_told_again_after_a_restart(self):
        _, job = self.handed_off()
        self.server._schedules_due(None)
        self.settled()
        self.server._reported_tasks.clear()  # a new process: the same store, nothing in memory
        with patch.object(self.server, 'claim_line', return_value=True) as claim:
            self.server._schedules_due(None)
        claim.assert_not_called()

    def test_a_job_report_quotes_only_the_heard_part_of_a_cut_handoff(self):
        _, job = self.handed_off()
        history = self.server.history
        with history.lock:
            history.db.execute("UPDATE history_turns SET state='interrupted', raw_reply='好，我交' WHERE turn_id=?",
                               (job['payload']['source_run_id'],))
            history.db.commit()
        self.server._schedules_due(None)
        self.settled()
        [prompt] = [call['prompt'] for session in self.sessions for call in session.calls
                    if '<event kind="job_report">' in call['prompt']]
        self.assertIn('What you said at the handoff: 好，我交\n', prompt)
        self.assertNotIn('给后台整理了', prompt)

    def report_while(self, close):
        """A finished job's tick with the gate closed by close(): (its job, the TTS calls of its line, the /feed
        kinds and data published from the handoff on)."""
        published = []
        publish = self.server.feed.publish
        self.server.feed.publish = lambda kind, data: published.append((kind, data)) or publish(kind, data)
        _, job = self.handed_off()
        self.server.speech = test_server.FakeRelay()
        close()
        self.server._schedules_due(None)
        self.settled()
        spoken = [call for call in self.server.speech.calls if call[0] == 'speak' and call[1] == 'job-report-' + job['job_id']]
        return job, spoken, published

    def assert_shown_not_said(self, close):
        job, spoken, published = self.report_while(close)
        self.assertEqual(spoken, [])
        self.assertFalse([data for kind, data in published if kind == 'line' and data['line_id'] == 'job-report-' + job['job_id']])
        self.assertTrue([data for kind, data in published if kind == 'delivery' and data['run_id'] == job['run_id']])
        self.assertFalse(self.told(job))

    def test_a_finished_job_is_shown_not_said_with_proactive_speech_off(self):
        self.assert_shown_not_said(lambda: setattr(self.server.gate, 'enabled', False))

    def tick(self):
        marker = self.server._schedules_waiting()
        if marker is not None:
            self.server._schedules_due(marker)

    def test_a_report_held_while_she_is_hidden_is_tried_when_she_is_shown_not_on_a_timer(self):
        from daemon import announce
        self.handed_off()
        self.server.gate.stage = 'offstage'
        produced, start = [], time.monotonic()
        real = self.controller.deliveries.produce
        # The tick's tries only: the job's worker may still publish its end, which produces too.
        main = threading.current_thread()
        with patch.object(self.controller.deliveries, 'produce', side_effect=lambda *a, **k: (
                threading.current_thread() is main and produced.append(1)) or real(*a, **k)):
            self.tick()
            self.assertEqual(len(produced), 1)
            for step in range(1, 5):
                with patch.object(announce.time, 'monotonic', return_value=start + step * announce.RITUAL_EVERY):
                    self.tick()
            self.assertEqual(len(produced), 1)
            self.server.gate.stage = 'normal'
            with patch.object(announce.time, 'monotonic', return_value=start + 4 * announce.RITUAL_EVERY + 1):
                self.tick()
            self.assertEqual(len(produced), 2)


class RuntimeAutoSelectTests(test_server.FeedServerCase):
    def setUp(self):
        super().setUp()
        self.root = Path(self.tmp.name) / 'personal'; self.root.mkdir()
        self.db = open_store(self.root / 'domain.sqlite')
        s = self.server
        domain_lock = threading.RLock()
        s.history, s.memory, s.tasks = History(self.db, lock=domain_lock, character_id=s.character), Memory(self.db, lock=domain_lock), TaskLedger(self.db, lock=domain_lock)
        s.egress = EgressPolicy()
        s.mouth = Mouth(**dev_character())
        self.rows = []
        self.controller = s.character_agent = CharacterAgentController(s, self.root)
        self.controller.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': self.rows, 'scanned_at': 0})
        # Bundled pi is absent unless a test installs it: the checkout's own .local runtime must not decide.
        self.pi_node, self.pi_runtime = self.root / 'node', self.root / 'pi-runtime'
        pi = patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(str(self.pi_node), str(self.pi_runtime)))
        pi.start(); self.addCleanup(pi.stop)

    def tearDown(self):
        super().tearDown()
        self.db.close()

    @staticmethod
    def found(backend, source, authenticated):
        return {'backend': backend, 'runtime_source': source, 'path': '/synthetic/' + source + '/' + backend,
                'version': 'test', 'entry_supported': True, 'boundary_verified': True,
                'authenticated': authenticated}

    def test_saved_or_unreadable_configuration_is_never_replaced(self):
        self.rows = [self.found('codex', 'local_cli', True)]
        saved = self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'auth_source': 'api_key'})
        status = self.controller.public()
        # The reply's routes add readiness to the saved ones.
        self.assertEqual({k: status[k] for k in saved if k != 'routes'}, {k: v for k, v in saved.items() if k != 'routes'})
        self.assertIs(status['auto_selected'], False)
        (self.root / 'character-runtime.json').write_text('{broken', encoding='utf-8')
        self.controller.settings = RuntimeSettings(self.root)
        status = self.controller.public()
        self.assertEqual((status['backend'], status['runtime_source'], status['auto_selected']),
                         ('pi', 'bundled', False))

    def connect(self, provider, **backend):
        """Saves provider, with a fake key, as the 「pi 账号与凭据」 connection."""
        if self.server.models is None:
            self.server.models = ModelSettings(self.root / 'models', MemorySecrets())
        self.server.models.save({'provider': provider, **backend})
        self.server.models.save({'provider': provider, 'api_key': 'fake-' + provider + '-key'})

    def test_the_pi_model_list_follows_a_changed_connection(self):
        def listing(integration, config):
            saved = integration.server.models.snapshot()
            backend = saved['backends'][saved['provider']]
            return [saved['provider'] + ' ' + backend['base_url'] + ' ' + backend.get('pi_provider', '')]
        with patch('character_agent.harness.model_list.listing', listing):
            listed = []
            for provider, backend in (('deepseek', {'model': 'deepseek-chat'}), ('openai', {'model': 'gpt-5.5'}),
                                      ('openai', {'base_url': 'https://gateway.example/openai/v1'}),
                                      ('pi_catalog', {'pi_provider': 'groq'}), ('pi_catalog', {'pi_provider': 'mistral'})):
                self.connect(provider, **backend)
                listed.append(self.controller.kernel_models('pi')['models'])
        self.assertEqual(listed, [['deepseek https://api.deepseek.com '], ['openai https://api.openai.com/v1 '],
                                  ['openai https://gateway.example/openai/v1 '], ['pi_catalog  groq'], ['pi_catalog  mistral']])

    def pi_ready(self):
        self.pi_node.write_text('', encoding='utf-8')
        package = self.pi_runtime / 'node_modules/@earendil-works/pi-coding-agent'
        package.mkdir(parents=True); (package / 'package.json').write_text('{}', encoding='utf-8')
        self.connect('deepseek', model='deepseek-chat')
        self.server.runtime_notice = Mock()

    def test_the_runtime_snapshot_reads_pis_catalog_off_the_request_thread(self):
        self.pi_ready()
        readers = []
        def catalog(integration, provider):
            readers.append(threading.current_thread())
            return {'providers': [provider], 'models': [{'id': 'deepseek-chat', 'priced': True}]}
        with patch('character_agent.integration.pi_catalog', catalog):
            first = self.controller.runtime_snapshot()
            self.assertEqual((first['error'], first['capability_flags']['catalog_priced']), (None, False))
            until(self, lambda: self.server.runtime_notice.poke.called, message='no runtime notice after the catalog read')
            self.assertTrue(self.controller.runtime_snapshot()['capability_flags']['catalog_priced'])
        self.assertEqual(len(readers), 1)
        self.assertIsNot(readers[0], threading.current_thread())

    def test_a_failed_pi_catalog_read_is_kept_for_a_while(self):
        self.pi_ready()
        readers = []
        def catalog(integration, provider):
            readers.append(provider)
            raise ValueError('pi_runtime_unavailable')
        with patch('character_agent.integration.pi_catalog', catalog):
            self.controller.runtime_snapshot()
            until(self, lambda: readers and not any(t.name == 'pi-catalog-prices' for t in threading.enumerate()),
                  message='the catalog read never ended')
            for wait in (False, False, True):
                self.assertIs(self.controller.public(wait=wait)['capability_flags']['catalog_priced'], False)
        self.assertEqual(readers, ['deepseek'])

    def test_a_picked_executable_outside_discovery_is_ready(self):
        picked = str(self.root / 'picked' / 'codex')
        self.controller.discovery.inspect_runtime = lambda path, backend, refresh=False, *, wait=True: (
            {**self.found('codex', 'local_cli', True), 'path': path} if path == picked else None)
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'executable': picked})
        status = self.controller.public()
        self.assertEqual(next(row for row in status['available_backends'] if row['id'] == 'codex')['available'], True)
        self.assertEqual((status['error'], status['selected_runtime']['path']), (None, picked))

    def test_a_dispatched_session_starts_the_executable_picked_or_found_for_its_target(self):
        self.controller.settings.save({'backend': 'pi'})
        self.rows = [{**self.found('codex', 'local_cli', False), 'path': '/old/codex'},
                     {**self.found('codex', 'app_cli', True), 'path': '/store/codex'}]
        self.assertEqual((self.controller.program('codex'), self.controller.program('claude')), ('/store/codex', None))
        self.controller.discovery.inspect_runtime = lambda path, backend, refresh=False, *, wait=True: {'path': path}
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'executable': '/picked/codex'})
        self.assertEqual(self.controller.program('codex'), '/picked/codex')

    def test_a_windows_login_command_is_quoted_for_cmd(self):
        from infra.platform import windows_shell_quote
        self.rows = [{**self.found('codex', 'local_cli', False), 'path': path} for path in
                     (r'C:\Users\u\AppData\Roaming\npm\codex.cmd', r'C:\Program Files\Codex\codex.exe')]
        with patch('character_agent.integration.shell_quote', windows_shell_quote, create=True):
            commands = [row['login_command'] for row in self.controller.installed_runtimes()]
        self.assertEqual(commands, [r'C:\Users\u\AppData\Roaming\npm\codex.cmd login',
                                    r'"C:\Program Files\Codex\codex.exe" login'])


class IntegrationLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.fixture = IntegrationTests()
        self.fixture.setUp()

    def tearDown(self):
        self.fixture.tearDown()
        self.fixture.doCleanups()

    def _expired_default_scope(self):
        f = self.fixture
        scope = f.controller.workspace.create_scope([str(f.inputs)], str(f.root / 'out'), ttl=10)
        f.controller.settings.save({**f.controller.settings.snapshot(), 'scope_id': scope['scope_id']})
        f.controller.workspace.clock = lambda: scope['expires_at'] + 1
        return scope

    def test_expired_default_scope_does_not_block_conversation_or_extend_permission(self):
        f = self.fixture
        scope = self._expired_default_scope()
        body, _ = f.line('你好，今天想聊一会儿')
        self.assertEqual(body['scope_warning'], 'scope_expired')
        self.assertIsNone(f.controller.store.get(body['run_id'])['scope_id'])
        self.assertEqual(f.controller.workspace.get_scope(scope['scope_id'])['expires_at'], scope['expires_at'])
        with self.assertRaisesRegex(ValueError, 'scope_expired'):
            f.controller.workspace.validate_scope(scope['scope_id'])

    def test_explicit_expired_scope_is_refused_before_model_request(self):
        f = self.fixture
        scope = self._expired_default_scope()
        code, body = f.request('POST', '/say', {'text': '请整理这些资料', 'scope_id': scope['scope_id']})
        self.assertEqual(code, 409, body)
        self.assertEqual(body['error'], 'scope_expired')
        self.assertEqual(f.sessions, [])
        self.assertEqual(f.controller.store.list(), [])
