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
from support import until, HANG, dev_character, model_services  # noqa: E402
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent.integration import CharacterAgentController
from character_agent.services.settings import RuntimeSettings
from infra import plugins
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
        model_services(s, self.root, self.db, domain_lock)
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

    def dispatched_jobs(self):
        """A run that read a fact and one that did not, each dispatching a queued job and a finished one that
        said something; returns (the fact, the jobs by name)."""
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        used = [{'source': 'memory', 'id': fact, 'version': self.server.memory.versions(fact)[-1]['version']}]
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

    def streaming_answer(self, obey=True):
        """A foreground answer that has shown 第一段。 and holds until released, or (obey) until it is cancelled; then it
        writes 第二段。, as a CLI still flushing its turn would."""
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        def script(session, prompt, options):
            self.foreground = session
            fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第一段。'}
            while not self.release.wait(.01) and not (obey and options['cancelled']()): pass
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第二段。'}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'final_text': '第一段。第二段。'}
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
            scope_id=scope_id, knowledge=self.c.knowledge()))
        worker.start(); self.addCleanup(lambda: (self.release.set(), worker.join(3)))
        self.wait(lambda: ident in self.sessions)
        return runtime

    def waiting_question(self):
        ident = 'waiting-foreground'
        self.c.store.begin(ident, self.server.history.conversations.active, self.server.character, 0)
        self.c.store.checkpoint(ident, None, {'task_id': None, 'goal': 'original-goal', 'scope_id': None,
            'dependencies': [], 'pending_tool': {'name': 'ask_user', 'tool_call_id': 'original-call',
                'args': {'questions': [{'id': 'q', 'question': '用途？'}]}}})
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            self.c.interactions.ask(ident, [{'id': 'q', 'question': '用途？'}],
                valid=lambda: True, character_id=self.server.character)
        return self.c.interactions.list()[0]

    def test_cancel_old_question_covers_dispatch_before_new_worker_begins(self):
        card = self.waiting_question()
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
            self.assertEqual(self.c.cancel_run(card['run_id'], 0)[0], 202)
            self.assertTrue(self.server._line_cancel.is_set())
            release.set()
            self.wait(lambda: not self.server._live_lines)
        self.assertNotIn(continuation['run_id'], self.sessions)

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

    def test_late_run_cancel_does_not_interrupt_next_foreground(self):
        runtime = self.foreground('old'); self.release.set()
        self.wait(lambda: not runtime.busy()); self.release.clear()
        self.foreground('next', 8)
        code, body = self.request('/agent/runs/old/cancel', {'generation': 7})
        self.assertEqual((code, body), (409, {'error': 'run_finished'}))
        self.assertEqual(self.sessions['next'].interrupted, 0)
        self.release.set(); self.wait(lambda: not runtime.busy())
        self.assertEqual(self.c.store.get('next')['state'], 'completed')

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

    def test_scope_revocation_cancels_that_scopes_foreground_run(self):
        a = self.scope('a')
        runtime = self.foreground('scoped', scope_id=a)
        self.assertEqual(self.request('/agent/scopes/' + a + '/revoke', {})[0], 200)
        self.wait(lambda: not runtime.busy())
        self.assertEqual(self.c.store.get('scoped')['state'], 'cancelled')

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

class RuntimeAutoSelectTests(test_server.FeedServerCase):
    def setUp(self):
        super().setUp()
        self.root = Path(self.tmp.name) / 'personal'; self.root.mkdir()
        self.db = open_store(self.root / 'domain.sqlite')
        s = self.server
        domain_lock = threading.RLock()
        s.history, s.memory, s.tasks = History(self.db, lock=domain_lock, character_id=s.character), Memory(self.db, lock=domain_lock), TaskLedger(self.db, lock=domain_lock)
        s.egress = EgressPolicy()
        model_services(s, self.root, self.db, domain_lock)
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

class IntegrationLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.fixture = IntegrationTests()
        self.fixture.setUp()

    def tearDown(self):
        self.fixture.tearDown()
        self.fixture.doCleanups()

    def _expired_default_scope(self):
        f = self.fixture
        scope = f.controller.workspace.create_scope(output_root=str(f.root / 'out'), files=[str(f.inputs)])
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
