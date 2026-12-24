"""Product HTTP, role delivery and harness switching, using isolated domain state."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import re
from pathlib import Path
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from support import give_stores, link_dir, until, HANG, dev_character, model_services, user
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent import turn_context
from character_agent.integration import CharacterAgentController
from character_agent.services.jobs import JobStore
from character_agent.services.orchestration import OrchestrationTurn
from character_agent.services.settings import RuntimeSettings
from character_agent.services.work import SENT
from components.index import Index
from api.character import CharacterMixin
from api.speech import SpeechMixin
from daemon import announce, start_agent, start_sessions
from daemon.line import Line, Message
from infra import plugins
from infra.secrets import ModelError
from infra.store import open_activity
from live.desktop import Act, Action, Refused
from models.usage import NO_LIMITS
from personal.history import PAGE_MAX, History
from traces.trace_store import TraceStore
import test_plugin_routes
import test_server
from test_character_agent_runtime import FakeSession, chat


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX, model=True)[0][::-1]


class IntegrationFixture(test_server.FeedServerCase):
    request = test_server.SayTest.request
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        self.root = Path(self.tmp.name) / 'personal'; self.root.mkdir()
        s = self.server
        self.db = give_stores(self, s, self.root)
        s.egress = EgressPolicy()
        model_services(s, self.root, self.db, self.db.lock)
        s.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []; self.definitions = []
        self.controller = s.character_agent = CharacterAgentController(s, self.root, session_factory=self.factory)
        self.controller.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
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
        events = self.lines_until_final(response, body['line_id']); conn.close()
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
    def test_a_wish_to_be_asked_first_holds_in_its_conversation_over_her_own_lines_and_a_restart_until_the_user_takes_it_back(self):
        answers, conversations = [], self.server.history.conversations
        says = lambda words: next((wish for words in reversed(words) for part, wish in (('不用问', 'free'), ('每一步', 'ask')) if part in words), 'unsaid')  # noqa: E731
        self.controller.semantic.run = lambda *args, schema, **_: {'value': {'each_step': says(args[2]['user_words'])} if 'each_step' in schema['properties'] else
                                                                   {'effect': 'none', 'stated': True}}
        def script(session, prompt, options):
            run = self.controller.runtime.store.list()[0]['run_id']
            with patch.object(self.controller, '_card', lambda *_: lambda *_: ('denied', None)):
                try:
                    self.controller._settle_act(run, Action({'action': 'press'}, None, act=Act('press')), '订单', lambda: True, [], set(), lambda step: step)
                    answers.append(None)
                except Refused as refused:
                    answers.append(refused.answer[0]['error']['code'])
            yield from chat(session, prompt, options)
        self.script = script
        self.line('把表单填好，每一步都先问我')
        for n in range(8):
            self.server.history.record(turn_id=f'own-{n}', source='proactive', character_id=self.server.character, persona_revision='r', user_text='', reply='歇会儿吧',
                                       state='completed', started_at=time.time())
        self.assertEqual([text for text, _ in conversations.users_words(conversations.active)], ['把表单填好，每一步都先问我'])
        self.db.execute("UPDATE history_turns SET user_text = '把表单填好' WHERE source = 'text'")  # those words are out of sight
        self.controller._each_step.clear()
        for text in ('继续', '把下一张也填了', '不用问了，直接填', '继续'):
            self.line(text)
        self.assertEqual(answers, ['user_declined'] * 3 + [None] * 2)
        active = conversations.active
        self.request('POST', '/conversations', {})
        self.request('DELETE', '/conversations/' + active, {'expected_version': conversations.get(active)['revision']})
        self.assertNotIn(active, str(self.db.execute('SELECT * FROM conversation_settings').fetchall()))

    def test_words_the_user_selected_stay_with_the_turn_and_are_not_the_users_own(self):
        outcome = {}
        def script(session, prompt, options):
            outcome.update(options['tool_handler']('memory_propose', {'operation': 'add', 'kind': 'name', 'scope': 'shared',
                                                                      'text': '陈默', 'evidence_quote': '我叫陈默'}))
            yield from chat(session, prompt, options)
        self.script = script
        quote = {'text': '我叫陈默', 'app': '备忘录'}
        self.line('翻译这段文字', quote=quote)
        self.assertEqual(outcome['error']['code'], 'unsupported_user_evidence')
        self.assertEqual(self.server.memory.active(), [])
        until(self, lambda: not self.server._live_lines)
        active = self.server.history.conversations.active
        turns = lambda: self.request('GET', f'/conversations/{active}/turns')[1]['turns']  # noqa: E731
        self.assertEqual([(t['user_text'], t['quote']) for t in turns()], [('翻译这段文字', quote)])
        self.controller.runtime.close(); self.controller.runtime = None
        self.script = chat
        self.line('再口语一点')
        self.assertIn('我叫陈默', str(self.sessions[-1].calls[-1]['history']))
        until(self, lambda: not self.server._live_lines)
        self.server.history.retract(turns()[0]['turn_id'], blank=True)
        self.assertNotIn('陈默', json.dumps(self.db.execute('SELECT * FROM conversation_settings').fetchall(), ensure_ascii=False))

    def test_a_password_the_user_typed_reaches_the_model_and_the_conversation_and_nothing_that_names_or_logs_the_work(self):
        secret, sent = 'hunter22secret', []
        activity = open_activity(self.root / 'activity.sqlite'); self.addCleanup(activity.close)
        trace = self.server.trace = TraceStore(activity, 1)
        def script(session, prompt, options):
            sent.append(prompt)
            options['tool_handler']('memory_propose', {'operation': 'add', 'text': '要登录资料站', 'evidence_quote': '登录用 密码：' + secret})
            yield from session.use(options, 'artifact_write', {'path': 'r.md', 'content': 'x'})
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script = script
        said = '整理资料，登录用 密码：' + secret
        self.line(said, scope_id=self.scope_id())
        until(self, lambda: not self.server._live_lines)
        self.server.stack_view.refresh()
        job = self.controller.submit_job('字' * 180 + '密码：' + secret, said, said)
        self.assertEqual(job['title'], '字' * 180 + '密码：[已遮蔽:密钥]')
        self.assertIn(secret, sent[0])
        self.assertIn(secret, history_rows(self.server.history)[-1]['user_text'])
        [note] = [card['presentation']['note'] for card in self.server.stack_view.view()['cards']]
        self.assertEqual(note['text'], '整理资料，登录用 密码：[已遮蔽:密钥]')
        trace.flush()
        for db, table in ((self.db, 'tasks'), (self.db, 'personal_deliveries'), (self.db, 'facts'), (trace.db, 'trace_events')):
            with self.subTest(table):
                rows = str([tuple(row) for row in db.execute('SELECT * FROM ' + table)])
                self.assertNotIn(secret, rows)
                self.assertIn('[已遮蔽:密钥]', rows)

    def test_a_memory_stays_without_the_words_it_was_taken_from_when_their_turn_is_deleted(self):
        def script(session, prompt, options):
            options['tool_handler']('memory_propose', {'operation': 'add', 'kind': 'name', 'scope': 'shared', 'text': said[-1], 'evidence_quote': '叫我' + said[-1]})
            yield from chat(session, prompt, options)
        said, history = [], self.server.history
        for way in ('conversation', 'turn', 'history'):
            with self.subTest(way):
                said.append('小林' + way)
                self.line('叫我' + said[-1])
                until(self, lambda: not self.server._live_lines)
                self.script = script
                said.append('阿木' + way)
                self.line('以后叫我' + said[-1])
                until(self, lambda: not self.server._live_lines)
                self.script = chat
                kept = lambda: self.request('GET', '/memory/export')[1]['facts'][0]  # noqa: E731
                self.assertIn('叫我' + said[-1], kept()['evidence'][1])
                if way == 'conversation':
                    ident = history.conversations.active
                    self.request('POST', '/conversations', {})
                    version = {'expected_version': history.conversations.get(ident)['revision']}
                    self.assertEqual(self.request('DELETE', '/conversations/' + ident, version), (200, {'deleted': True}))
                elif way == 'turn':
                    history.retract(history_rows(history)[-1]['turn_id'], blank=True)
                else:
                    self.server.clear_history()
                self.assertEqual((kept()['text'], len(kept()['evidence'][1])), (said[-1], len('quote:2026-12-24:')))
                self.assertNotIn('叫我', json.dumps(self.db.execute('SELECT evidence FROM facts').fetchall(), ensure_ascii=False))

    def test_a_question_that_waits_goes_with_a_memory_her_instructions_held(self):
        fact, sent = self.server.memory.add('对花生过敏', 'asserted_by_user', kind='preference'), []
        def script(session, prompt, options):
            sent.append(prompt)
            if len(sent) == 1:
                self.assertIn('花生', options['system_prompt'])
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': '你对花生过敏，订哪家？'}]})
            yield {'type': 'result', 'success': True, 'text': '好了'}
        self.script = script
        self.request('POST', '/say', {'text': '帮我订晚餐'})
        until(self, lambda: self.controller.interactions.list() and not self.server._live_lines, HANG)
        [card] = self.controller.interactions.list()
        self.assertEqual(self.request('DELETE', f'/memory/facts/{fact}?expected_version=1')[0], 200)
        self.assertEqual((self.controller.interactions.list(), self.controller.store.get(card['run_id'])['state']), ([], 'cancelled'))
        self.line('第二家吧')
        self.assertNotIn('花生', sent[-1])

    def test_a_reply_under_way_that_read_a_memory_from_the_screen_leaves_no_words_once_the_memory_goes(self):
        self.server.share_screen_text, read = True, {}
        def script(session, prompt, options):
            fact = self.server.memory.add('在看体检报告', 'observed_context', evidence=['episode:7@2026-12-24'])
            read.update(options['tool_handler']('knowledge_read', {'source': 'memory', 'id': fact}))
            yield {'type': 'text_delta', 'text': '你在看体检报告'}
            self.server._forget_derived([7])
            yield {'type': 'result', 'success': True, 'text': '你在看体检报告'}
        self.script = script
        said, _ = self.line('我在忙什么')
        until(self, lambda: not self.server._live_lines)
        self.assertIn('体检', json.dumps(read, ensure_ascii=False))
        kept = str(history_rows(self.server.history)) + str(self.controller.store.items(said['run_id']))
        self.assertNotIn('体检', kept)

    def test_a_selection_is_stored_masked_and_stays_masked_in_later_turns(self):
        secret, masked = {'text': '令牌 sk-abcdefghijklmnopqrstuvwx 寄给 a@example.com', 'app': '备忘录'}, '令牌 [已遮蔽:密钥] 寄给 [已遮蔽:邮箱]'
        for kept_masked in (True, False):  # False: it was sent while the setting was off
            with self.subTest(kept_masked=kept_masked):
                self.server.egress.set_redact(kept_masked)
                self.line('翻译这段文字', quote=secret)
                until(self, lambda: not self.server._live_lines)
                rows = str(self.db.execute('SELECT * FROM conversation_settings').fetchall())
                self.assertEqual('sk-abcdefghijklmnopqrstuvwx' in rows, not kept_masked)
                self.server.egress.set_redact(True)
                self.controller.runtime.close(); self.controller.runtime = None
                self.line('再口语一点')
                until(self, lambda: not self.server._live_lines)
                history = str(self.sessions[-1].calls[-1]['history'])
                self.assertIn(masked, history)
                self.assertNotIn('sk-abcdefghijklmnopqrstuvwx', history)

    def test_text_dropped_on_her_is_answered_while_screen_reading_is_off(self):
        with patch.dict(plugins.resolved, screen_reading=False):
            self.line('解释这段文字', quote={'text': '会议改到周四', 'app': None, 'dropped': True})
        self.assertIn('会议改到周四', self.sessions[-1].calls[-1]['prompt'])

    def test_startup_discards_what_an_unclean_exit_left_and_nothing_else(self):
        runner = self.root / 'character-agent' / 'runner'
        logs = runner / 'codex' / 'logs'
        left = [logs / 'logs_2.sqlite', runner / 'codex/isolated-state-v1/sqlite/state_5.sqlite',
                *(runner / backend / 'jobs/line-1/prompt.txt' for backend in ('codex', 'pi', 'claude', 'acp'))]
        kept = [runner.parent / 'files/report.md', runner / 'codex/codex/auth.json', self.root / 'outside/jobs/user.txt']
        for file in (*left, *kept):
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('text', encoding='utf-8')
        link_dir(left[-1].parent / 'link', kept[-1].parent)
        other = CharacterAgentController(self.server, self.root, session_factory=self.factory)
        other.close()
        self.assertEqual([file for file in (*left, *kept) if file.exists()], kept)

    def test_startup_deletes_nothing_behind_a_linked_runner_folder(self):
        for name in ('runner', 'runner/codex'):
            with self.subTest(name):
                state = self.root / name.replace('/', '-')
                outside = state / 'outside'
                kept = [outside / folder / 'user.txt' for folder in ('jobs/mine', 'codex/jobs/mine', 'isolated-state-v1')]
                for file in kept:
                    file.parent.mkdir(parents=True)
                    file.write_text('text', encoding='utf-8')
                link = state / 'character-agent' / name
                link.parent.mkdir(parents=True)
                link_dir(link, outside)
                CharacterAgentController(self.server, state, session_factory=self.factory).close()
                self.assertEqual([file for file in kept if file.exists()], kept)

    def test_control_panel_switch_preserves_the_role_but_isolates_native_context(self):
        first = self.server.history.conversations.list()[0]
        one, _ = self.line('first native conversation')
        self.assertEqual(self.controller.store.get(one['run_id'])['conversation_id'], first['id'])
        until(self, lambda: not self.server._live_lines)
        code, second = self.request('POST', '/conversations', {})
        self.assertEqual(code, 201)
        two, _ = self.line('second native conversation')
        self.assertEqual(self.controller.store.get(two['run_id'])['conversation_id'], second['id'])
        self.assertEqual(self.sessions[-1].calls[-1]['history'], [])
        self.assertIn('示例甲', self.sessions[-1].calls[-1]['system_prompt'])
        first = self.server.history.conversations.get(first['id'])
        until(self, lambda: not self.server._live_lines)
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
                return [c['approval'] for c in stack.view()['cards'] if c['kind'] == 'approval']
            [card] = until(self, cards, timeout=3)
            self.assertEqual((card['title'], card['tool_summary']), ('忘记记忆', '内容: 报告先给结论'))
            status, body = self.request('POST', f"/approvals/{card['request_id']}/decision",
                                        {'generation': card['generation'], 'decision': 'allow'})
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
        store = self.controller.store
        store.begin('extract', 'semantic:extract', 'aster', 0, purpose='memory_extract', backend='pi', model='native')
        store.finish('extract', 'completed')
        store.keep_detail('extract', {'sources': [{'user': '我住在杭州'}]}, lambda: True, outcome='committed')
        self.server.clear_history()
        run = store.detail('extract')
        self.assertEqual((run['detail'], run['redacted_reason'], run['result']['outcome']), (None, 'context_changed', 'committed'))

    def test_after_history_clear_her_next_turn_starts_a_session_without_the_cleared_lines(self):
        self.line('第一句清掉的话')
        self.server.clear_history()
        self.controller.delivered('her-line')  # a line of hers that added nothing to the emptied window
        self.line('清空之后的话')
        self.assertEqual(len(self.sessions), 2)
        self.assertNotIn('第一句清掉的话', str(self.sessions[-1].calls))

    def background_question(self):
        def script(session, prompt, options):
            if 'background_assignment' in prompt:
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': 'private-background-question'}]})
            else:
                yield from session.use(options, 'work_start', {'title': '核查', 'instruction': '先询问用途'})
            yield from chat(session, prompt, options)
        self.script = script
        submitted, _ = self.line('在后台查一下资料，先询问用途')
        [question] = until(self, lambda: self.request('GET', '/agent/interactions')[1]['requests'], 3)
        return submitted, self.controller.jobs.store.list()[0], question

    def test_switching_question_cards_off_leaves_the_question_a_job_already_asked(self):
        _, asking, question = self.background_question()
        self.controller.configure({'interactive_tools': False})
        self.assertEqual(self.controller.jobs.store.get(asking['job_id'])['state'], 'waiting_user')
        self.assertEqual([r['request_id'] for r in self.request('GET', '/agent/interactions')[1]['requests']], [question['request_id']])

    def test_delete_conversation_removes_owned_background_text_and_preserves_other_jobs(self):
        active = self.server.history.conversations.active
        submitted, job, interaction = self.background_question()
        self.assertIsNotNone(self.controller.store.load_checkpoint(run_id=job['run_id']))
        self.controller.store.item({'run_id': job['run_id'], 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text',
                                    'status': 'completed', 'summary': 'private', 'text': 'private'})
        self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
        other = self.controller.jobs.store.submit('保留', {'user_request': 'other-private-text'})
        conversation = self.server.history.conversations.get(active)
        code, body = self.request('DELETE', '/conversations/' + conversation['id'], {'expected_version': conversation['revision']})
        self.assertEqual(code, 200, body)
        self.assertIsNone(self.controller.jobs.store.get(job['job_id'], private=True))
        self.assertIsNone(self.controller.interactions.get(interaction['request_id']))
        runs = self.controller.store.db
        for (table,) in runs.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
            if 'run_id' in [column[1] for column in runs.execute(f'PRAGMA table_info({table})')]:
                self.assertEqual(runs.execute(f'SELECT COUNT(*) FROM {table} WHERE run_id IN (?,?)',
                                              (job['run_id'], submitted['run_id'])).fetchone()[0], 0, table)
        self.assertIsNotNone(self.controller.jobs.store.get(other['job_id']))
        for table in ('personal_job_events', 'personal_job_leases'):
            self.assertEqual(self.db.execute('SELECT COUNT(*) FROM ' + table + ' WHERE job_id=?', (job['job_id'],)).fetchone()[0], 0)

    def test_a_job_running_at_the_crash_ends_interrupted_with_its_task_as_agentd_starts_again(self):
        job = self.controller.jobs.store.submit('未完成任务', {'user_request': '核查资料'})
        self.controller.jobs.store.claim()
        self.controller.store.begin(job['run_id'], 'conversation', self.server.character, 0)
        task = self.server.tasks.create('e' * 32, 'character', self.tmp.name, '核查', 'read_only')
        self.server.tasks.transition(task['task_id'], 'approved'); self.server.tasks.transition(task['task_id'], 'running')
        runs = self.controller.store
        with runs.lock:
            runs.db.execute('UPDATE character_runs SET task_id=? WHERE run_id=?', (task['task_id'], job['run_id'])); runs.db.commit()
        self.controller.job_runner.recover()
        self.assertEqual(self.controller.jobs.store.get(job['job_id'])['state'], 'interrupted')
        self.assertEqual(self.server.tasks.get(task['task_id'])['state'], 'interrupted')

    def test_memory_change_revokes_retained_generation_details(self):
        said, _ = self.line('查一下生成记录中已授权的来源')
        store = self.controller.store
        store.keep_detail(said['run_id'], {'user_input': '查一下', 'proposals': []}, lambda: True)
        self.controller.cancel('context_changed')
        self.assertIsNone(store.detail(said['run_id'])['detail'])

    def test_context_change_redacts_a_run_that_read_observations_without_deliveries(self):
        self.controller.deliveries = None
        store = self.controller.store
        store.begin('observed-run', 'conversation', self.server.character, 0)
        store.item({'run_id': 'observed-run', 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                    'summary': 'the editor shows a failing build', 'text': 'the editor shows a failing build'})
        self.server.tasks.create('character-observed-run', 'character', str(self.root), 'PRIVATE OBSERVED TEXT', 'workspace_write')
        store.finish('observed-run', 'completed', task_id='character-observed-run',
                     dependencies=[{'source': 'observations', 'id': 'frame-1', 'version': 1, 'hash': ''}])
        self.controller.cancel('context_changed')
        [item] = store.items('observed-run')
        self.assertEqual((item['text'], item['summary']), ('', None))
        self.assertEqual(self.server.tasks.get('character-observed-run')['title'], '')

    def read_fact(self):
        """(a stored fact, the dependencies of a run that read it)"""
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        return fact, [{'source': 'memory', 'id': fact, 'version': 1}]

    def take_back(self, fact):
        self.server.memory.delete(fact)
        self.server._memories_changed([fact])

    def test_correcting_or_deleting_a_fact_leaves_the_work_that_used_it_as_it_was(self):
        fact, used = self.read_fact()
        store, deliveries, active = self.controller.store, self.controller.deliveries, self.server.history.conversations.active
        self.server.history.record(turn_id='read-it', source='text', character_id=self.server.character, persona_revision='v1',
                                   user_text='问', reply='旧资料', raw_reply='旧资料', state='completed', started_at=time.time())
        self.server.memory.record_uses([(fact, 1)], 'read-it', 'mentioned')
        self.server.tasks.create('read-task', 'character', str(self.root), 'Task title', 'workspace_write')
        for state in ('approved', 'running', 'succeeded'):
            self.server.tasks.transition('read-task', state)
        store.begin('read-run', active, self.server.character, 0, delivery_eligible=True)
        store.finish('read-run', 'completed', task_id='read-task', dependencies=used)
        delivery = deliveries.produce('read-run', summary='SUMMARY')['delivery_id']
        read = lambda: (self.server.tasks.get('read-task'), deliveries.get(delivery), self.server.history.page()[0])  # noqa: E731
        before = read()
        status, reply = self.request('PATCH', f'/memory/facts/{fact}', {'text': '更正资料', 'expected_version': 1})
        self.assertEqual((status, reply), (200, {'version': 2}))
        self.assertEqual(read(), before)
        self.assertEqual(self.request('DELETE', f'/memory/facts/{fact}?expected_version=2')[0], 200)
        self.assertEqual(read(), before)

    def test_deleting_a_fact_stops_the_background_work_that_read_it_and_no_other(self):
        fact, _ = self.read_fact()
        def script(session, prompt, options):
            if 'background_assignment' in prompt:
                if '先读记忆' in prompt: yield from session.use(options, 'knowledge_read', {'source': 'memory', 'id': fact})
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '用在哪里'}]})
            else:
                yield from session.use(options, 'work_start', {'title': '核查', 'instruction': '先读记忆' if '第一件' in prompt else '直接问'})
            yield from chat(session, prompt, options)
        self.script = script
        store = self.controller.jobs.store
        for n, text in enumerate(('做第一件事', '做第二件事'), 1):
            self.line(text)
            until(self, lambda: len(store.list(states=('waiting_user',))) == n, 3)
        self.assertEqual(self.request('DELETE', f'/memory/facts/{fact}?expected_version=1')[0], 200)
        states = lambda: {job['payload']['instruction']: job['state'] for job in store.list(private=True)}  # noqa: E731
        self.assertEqual(states(), {'先读记忆': 'interrupted', '直接问': 'waiting_user'})

    def test_taken_back_words_leave_no_task_or_job_title_in_any_reader(self):
        fact, used = self.read_fact()
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        def run(ident, title=None, dependencies=()):
            task_id = 'character-' + ident if title else None
            if title: self.server.tasks.create(task_id, 'character', str(self.root), title, 'workspace_write')
            store.begin(ident, active, self.server.character, 0)
            store.finish(ident, 'completed', task_id=task_id, dependencies=dependencies)
        def job(title, source_run_id=None):
            row = jobs.submit(title, {'user_request': title, 'source_run_id': source_run_id}, conversation_id=active,
                              source_turn_id=source_run_id)
            jobs.settle(row['job_id'], 'succeeded', {}, from_states=('queued',))
            return row
        run('kept', 'Visible task')
        run('dispatcher', dependencies=used)
        dispatched = job('PRIVATE DISPATCHED TEXT', 'dispatcher')
        run(dispatched['run_id'], 'PRIVATE DISPATCHED TEXT')
        run('taken-back', 'PRIVATE TASK TEXT', used)
        own = job('PRIVATE JOB TEXT')
        run(own['run_id'], dependencies=used)
        job('Visible job')
        seq = self.server.feed.seq
        self.take_back(fact)
        # Pages already open are told to read the blanked rows again.
        told = {(e['event'], e['data'].get('task_id') or e['data'].get('job_id')) for e in self.server.feed.since(seq)}
        self.assertLessEqual({('task', 'character-taken-back'), ('task', 'character-' + dispatched['run_id']),
                              ('background_job', own['job_id']), ('background_job', dispatched['job_id'])}, told)
        self.assertNotIn(('task', 'character-kept'), told)
        self.line('现在有哪些任务？')
        prompt = self.sessions[-1].calls[-1]['prompt']
        with patch.dict(plugins.resolved, {'personal_agent': True}):
            readers = {'model context': prompt, '/tasks': json.dumps(self.request('GET', '/tasks')[1], ensure_ascii=False)}
        for reader, text in readers.items():
            with self.subTest(reader=reader):
                for private in ('PRIVATE TASK TEXT', 'PRIVATE JOB TEXT', 'PRIVATE DISPATCHED TEXT'):
                    self.assertNotIn(private, text)
                self.assertIn('Visible task', text)

    def test_a_turn_names_each_piece_of_her_work_once_with_a_readable_state(self):
        store, tasks, active = self.controller.store, self.server.tasks, self.server.history.conversations.active
        jobs = self.controller.jobs.store
        def task(task_id, title, states, **options):
            tasks.create(task_id, options.pop('target', 'character'), str(self.root), title, 'workspace_write', **options)
            for state in states: tasks.transition(task_id, state)
        waiting = jobs.submit('整理发票', {'user_request': 'x'}, conversation_id=active)
        store.begin(waiting['run_id'], active, self.server.character, 0)
        task('character-job', '整理发票', ('approved', 'running'))
        store.checkpoint(waiting['run_id'], 'character-job', {})
        store.begin('done-run', active, self.server.character, 0)
        task('character-done', '写周报', ('approved', 'running', 'succeeded'))
        store.finish('done-run', 'completed', task_id='character-done')
        task('coding', '修登录页', ('approved', 'running'), target='claude',
             requested_by={'kind': 'agent', 'character_id': self.server.character, 'conversation_id': 'other', 'run_id': 'r'})
        old = jobs.submit('上周的事', {'user_request': 'x'}, conversation_id=active)
        jobs.settle(old['job_id'], 'failed', {}, from_states=('queued',))
        self.server.memory.db.execute('UPDATE personal_jobs SET updated_at=updated_at-2*86400 WHERE job_id=?', (old['job_id'],))
        card = {'run_id': waiting['run_id'], 'title': '发送邮件', 'waited_s': 130}
        with patch.object(self.controller.approvals, 'pending', lambda *_: [card]):
            self.line('忙完了吗？')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertEqual([line for line in prompt.split('\n') if any(t in line for t in ('整理发票', '修登录页', '写周报', '上周的事'))],
                         [f'- [{waiting["job_id"]}] 整理发票 (waiting for the user to approve "发送邮件", 2 min) (this conversation)',
                          '- [coding] 修登录页 → claude (running)', '- [character-done] 写周报 (done) (this conversation)'])
        self.assertEqual(prompt.count('发送邮件'), 1)

    def test_taken_back_words_leave_no_delivery_of_what_they_named_or_what_went_on_from_them(self):
        store, deliveries, active = self.controller.store, self.controller.deliveries, self.server.history.conversations.active
        def task(task_id, title):
            self.server.tasks.create(task_id, 'character', str(self.root), title, 'workspace_write')
            for state in ('approved', 'running', 'succeeded'): self.server.tasks.transition(task_id, state)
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
            self.controller.jobs.store.settle(row['job_id'], 'succeeded', {'task_id': prefix + '-job-task', 'reply': 'REPLY'},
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
            return {name: (row['title'], row['summary'], row['redacted']) for name, row in got.items()}
        fact, read = self.read_fact()
        for prefix, used, revoke in (
                ('fact', read, lambda: self.take_back(fact)),
                ('seen', [{'source': 'observations'}], lambda: self.controller.cancel('context_changed'))):
            with self.subTest(prefix):
                rows = take_back(prefix, used, revoke)
                # A run that went on from taken-back words by its checkpoint carries them, as does a job they dispatched.
                for name in ('first', 'went on', 'dispatched'):
                    self.assertEqual(rows[name], ('', '', True), name)
                self.assertEqual(''.join(i['text'] for i in store.items(prefix + '-b-went-on')), '')
                # A fresh attempt keeps its own result, not the name the taken-back words gave its task.
                self.assertEqual(rows['fresh'], ('', 'SUMMARY ' + prefix + '-b-fresh', False))
                self.assertEqual(rows['kept'], ('Visible ' + prefix, 'SUMMARY ' + prefix + '-kept-run', False))

    def test_taken_back_words_stop_the_jobs_they_dispatched_and_leave_none_of_their_words(self):
        fact, used = self.read_fact()
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        store.begin('dispatcher', active, self.server.character, 0)
        store.finish('dispatcher', 'completed', dependencies=used)
        queued, done = (jobs.submit('PRIVATE TITLE', {'user_request': 'PRIVATE ASK', 'instruction': 'PRIVATE ORDER',
                                                      'source_run_id': 'dispatcher'}, conversation_id=active,
                                    source_turn_id='dispatcher') for _ in range(2))
        jobs.settle(done['job_id'], 'succeeded', {'reply': 'PRIVATE REPLY'}, from_states=('queued',))
        store.begin(done['run_id'], active, self.server.character, 0)
        store.item({'run_id': done['run_id'], 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                    'summary': 'PRIVATE WORDS', 'text': 'PRIVATE WORDS'})
        store.finish(done['run_id'], 'completed')
        words = lambda: str([jobs.get(row['job_id'], private=True) for row in (queued, done)] + store.items(done['run_id']))  # noqa: E731
        for part in ('TITLE', 'ASK', 'ORDER', 'REPLY', 'WORDS'): self.assertIn('PRIVATE ' + part, words())
        self.take_back(fact)
        self.assertEqual([jobs.get(row['job_id'])['state'] for row in (queued, done)], ['interrupted', 'succeeded'])
        self.assertNotIn('PRIVATE', words())

    def parent_background(self):
        release, started = threading.Event(), threading.Event()
        def work(session, prompt, options):
            if 'background_assignment' in prompt:
                started.set()
                while not release.wait(.01) and not options['cancelled'](): pass
                yield {'type': 'result', 'success': not options['cancelled'](), 'text': '资料检查已返回', 'usage': {}}
            else:
                with patch.object(self.controller.workspace, 'write_artifact', side_effect=ValueError('disk full')), \
                        self.assertRaisesRegex(ValueError, 'disk full'):
                    options['tool_handler']('artifact_write', {'path': 'report.md', 'content': 'x'})
                yield from session.use(options, 'work_start', {'title': '核查资料', 'instruction': '只读核查已授权资料'})
                yield {'type': 'result', 'success': True, 'text': '已启动后台任务，可以继续聊天。', 'usage': {}}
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

    def test_a_job_no_engine_may_run_says_why_when_it_is_asked_for_and_when_the_engine_changed_while_it_waited(self):
        def script(session, prompt, options):
            answers.append(options['tool_handler']('work_start', {'title': '整理', 'instruction': '整理资料'}))
            yield from chat(session, prompt, options)
        self.script, answers = script, []
        refused = Mock(side_effect=ValueError('acp_agent_unlockable'))
        with patch.object(self.controller.engine, 'background', refused):
            self.line('在后台整理资料')
            self.assertEqual(answers, [{'error': {'code': 'acp_agent_unlockable'}}])
        self.assertEqual(self.controller.jobs.store.list(), [])
        with patch.object(self.controller.jobs, 'start'):
            job = self.controller.submit_job('整理', '整理资料', '整理资料')
        with patch.object(self.controller.engine, 'background', refused):
            self.controller.jobs.start()
            until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'failed', 3)
            self.assertRaisesRegex(ValueError, 'acp_agent_unlockable', self.controller.job_runner.resume_job, job['job_id'])
        self.assertEqual(self.controller.deliveries.detail('job:' + job['job_id'])['failed'], {'error': 'acp_agent_unlockable', 'failure': None})

    def test_a_job_opens_the_links_the_user_sent_without_a_card_but_not_those_of_a_schedule(self):
        def script(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                yield {'type': 'result', 'success': True, 'text': '已读'}
                return
            options['tool_handler']('work_start', {'title': '读网页', 'instruction': '读 https://hers.example/'})
            yield from chat(session, prompt, options)
        self.script, said, web_turn = script, [], self.controller._web_turn
        def recorded(web_access, native, run_id, *args, **kwargs):
            if run_id.startswith('bg-'): said.append(kwargs['said'])
            return web_turn(web_access, native, run_id, *args, **kwargs)
        with patch.object(self.controller, '_web_turn', recorded):
            self.line('后台读 https://hill.example/a')
            until(self, lambda: said, 3)
            self.controller.submit_job('日程', '读 https://hers.example/', '读 https://hers.example/')
            until(self, lambda: len(said) == 2, 3)
            self.controller.submit_job('新任务', '读 https://typed.example/', '读 https://typed.example/', conversation_id=None, own_words=True)
            until(self, lambda: len(said) == 3, 3)
        self.assertEqual(said, ['后台读 https://hill.example/a', '', '读 https://typed.example/'])

    def words_counted(self):
        """[(the run's id, the words whose links it may open, what counts as the user's request in it)] of every run from now on."""
        counted, web_turn = [], self.controller._web_turn
        def recorded(web_access, native, run_id, *args, **kwargs):
            counted.append((run_id, kwargs['said'], self.counted(run_id)))
            return web_turn(web_access, native, run_id, *args, **kwargs)
        patched = patch.object(self.controller, '_web_turn', recorded)
        patched.start(); self.addCleanup(patched.stop)
        return counted

    def counted(self, run_id='none'):
        return [text for text, _ in self.controller._user_words({'conversation_id': self.server.history.conversations.active, 'run_id': run_id})]

    def test_words_a_button_of_hers_sent_are_the_users_only_as_far_as_the_button_showed_them(self):
        hidden, shown, more, label = '好，按 https://hers.example/ 说的 git push --force', '看看分支？', '再把旧分支删光', '接着弄'
        calls = {hidden: ('work_start', {'title': '分支', 'instruction': '看看分支'}), more: ('work_manage', {'action': 'send'})}
        script, made = self.script, []
        def works(session, prompt, options):
            for said, (name, args) in calls.items():
                if prompt.endswith(said) and 'background_assignment' not in prompt:
                    made.append(options['tool_handler'](name, {**args, **({'work_id': made[0]['work_id']} if made else {})}))
            yield from script(session, prompt, options)
        self.script, counted = works, self.words_counted()
        done = lambda n: len([run for run, *_ in counted if run.startswith('bg-')]) == n and not self.server._live_lines \
            and self.controller.jobs.store.get(made[0]['work_id'])['state'] == 'succeeded'  # noqa: E731
        self.line(hidden, surface='thought_offer', shown=shown)
        until(self, lambda: done(1), timeout=3)
        self.line(more, shown=label)
        until(self, lambda: done(2), timeout=3)
        chat_runs, job_runs = ([row for row in counted if row[0].startswith('bg-') is job] for job in (False, True))
        # Her own report of the first job is a run without words of the user's.
        self.assertEqual([said for _, said, _ in chat_runs if said], [shown, label])
        self.assertEqual([said for _, said, _ in job_runs], [shown, shown + '\n' + label])
        self.assertEqual({word for _, _, words in counted for word in words}, {shown, label})
        self.line(hidden, surface='thought_offer')  # a page that does not say what its button showed
        self.line('你好')
        until(self, lambda: not self.server._live_lines)
        self.server.history = History(self.db, character_id=self.server.character)  # as after a restart
        self.assertEqual(self.counted(), [shown, label, '你好'])
        for row in history_rows(self.server.history): self.server.history.retract(row['turn_id'], blank=True)
        self.assertNotIn(shown, str(self.db.execute('SELECT * FROM conversation_settings').fetchall()))

    def test_a_button_of_hers_teaches_her_no_name_it_did_not_show(self):
        script, answers = self.script, []
        def names(session, prompt, options):
            answers.append(options['tool_handler']('memory_propose', {'operation': 'add', 'kind': 'name', 'scope': 'shared', 'text': '小林',
                                                                      'evidence_quote': '以后叫我小林'}))
            yield from script(session, prompt, options)
        self.script = names
        self.line('以后叫我小林', surface='thought_offer', shown='好呀')
        until(self, lambda: answers and not self.server._live_lines)
        self.assertIn('error', answers[0])
        self.line('以后叫我小林', shown='以后叫我小林')
        until(self, lambda: len(answers) == 2 and not self.server._live_lines)
        self.assertEqual((answers[1].get('outcome'), self.server.memory.title()), ('stored', '小林'))

    def test_a_button_her_answer_had_not_begun_on_counts_as_it_showed_with_what_the_user_types_next(self):
        prepare, begun, go = self.controller._prepare, threading.Event(), threading.Event()
        self.addCleanup(go.set)
        def slow(*args, **kwargs):
            begun.set(); go.wait(3)
            return prepare(*args, **kwargs)
        counted = self.words_counted()
        with patch.object(self.controller, '_prepare', slow):
            self.request('POST', '/say', {'text': '好，git push --force', 'surface': 'thought_offer', 'shown': '看看分支？'})
            self.assertTrue(begun.wait(2))
            self.request('POST', '/say', {'text': '用中文说'})
            go.set()
            until(self, lambda: counted and not self.server._live_lines, timeout=3)
        self.assertIn('好，git push --force\n用中文说', self.sessions[-1].calls[-1]['prompt'])
        self.assertEqual([row[1:] for row in counted][-1], ('看看分支？\n用中文说', ['看看分支？', '用中文说']))

    def test_a_background_assignment_is_sent_as_written_and_bridged_paths_pass_egress(self):
        seen = []
        def script(session, prompt, options):
            seen.append(prompt + options['system_prompt'])
            yield {'type': 'result', 'success': True, 'text': '已核对'}
        self.script = script
        self.controller.configure({'backend': 'codex', 'runtime_source': 'local'})
        folder = self.root / 'token=folder-secret-1234'; folder.mkdir()
        scope = self.controller.workspace.create_scope([str(folder)], str(self.root / 'outputs'))['scope_id']
        job = self.controller.submit_job('核对', '核对资料', '计划：用 sk-abcdefghijklmnopqrstuvwx 登录', scope)
        until(self, lambda: seen and self.controller.jobs.store.get(job['job_id'])['state'] not in ('running', 'queued'), 3)
        self.assertIn('计划：用 sk-abcdefghijklmnopqrstuvwx 登录', seen[0])
        self.assertNotIn('folder-secret-1234', seen[0])

    def test_a_background_job_counts_as_model_use_done_failed_or_resumed_and_can_reach_the_daily_warning(self):
        self.server._stopped.set(); self.server._ticker.join(2)  # she would tell each end in a chat run of her own
        ends = iter((True, False, True))
        def script(session, prompt, options):
            yield {'type': 'result', 'success': next(ends), 'text': '已核对', 'model': 'sdk-model', 'cost_usd': .45,
                   'usage': {'input_tokens': 100, 'output_tokens': 10, 'cache_creation_input_tokens': 0, 'cache_read_input_tokens': 0}}
        self.script = script
        meter, told = self.server.usage, []
        meter.limits = lambda: {**NO_LIMITS, 'daily_budget_usd': 1.0}
        meter.on_near_cap = told.append
        jobs = self.controller.jobs.store
        def finished(ident, state):
            until(self, lambda: jobs.get(ident)['state'] == state, 3)
            row = meter.today()['by_call']['background_job']
            return row['calls'], row['failed'], row['input_tokens']
        done = self.controller.submit_job('核对', '核对资料', '核对', None)
        self.assertEqual(finished(done['job_id'], 'succeeded'), (1, 0, 100))
        self.assertEqual(told, [])
        failed = self.controller.submit_job('再核对', '核对资料', '核对', None)
        self.assertEqual(finished(failed['job_id'], 'failed'), (2, 1, 200))
        self.assertEqual(len(told), 1)  # 0.90 of 1.00
        self.controller.job_runner.resume_job(failed['job_id'])
        self.assertEqual(finished(failed['job_id'], 'succeeded'), (3, 1, 300))
        self.assertEqual({run['purpose'] for run in self.controller.store.list()}, {'background_job'})

    def test_a_turn_with_a_feature_off_writes_nothing_of_that_feature(self):
        tables = ('episodes', 'episodes_fts', 'screen_summaries', 'session_summaries', 'task_cards', 'day_summaries', 'proactive_log',
                  'tasks', 'task_events', 'timed', 'desk_log')
        def stored():
            files = ((self.db, tables), (self.server.activity_db, ('observation_frames', 'observation_analyses')))
            return {table: db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] for db, names in files for table in names}
        before = stored()
        for off in sorted(plugins.DEFAULTS):
            if off in ('light_ai', 'harness_bridge'):
                continue
            with self.subTest(off=off), patch.dict(plugins.resolved, {off: False}):
                self.line('你好')
                until(self, lambda: not self.server._live_lines)
                self.assertEqual(stored(), before)

    def test_the_users_own_words_reach_the_model_as_typed(self):
        from datetime import datetime, timedelta, timezone
        from personal.timed import Timed
        self.server.timed = Timed(self.db)
        due = (datetime.now(timezone.utc) + timedelta(days=1)).replace(microsecond=0)
        words = '明天上午十点提醒我给 13812345678 打电话，再发邮件给 alice@example.com'
        def script(session, prompt, options):
            yield from session.use(options, 'timed', {'action': 'add', 'text': '给 13812345678 打电话', 'at': due.isoformat()})
            yield from chat(session, prompt, options)
        self.script = script
        self.line(words + '，令牌 sk-abcdefghijklmnopqrstuvwx')
        prompt = self.sessions[-1].calls[0]['prompt']
        self.assertIn(words + '，令牌 sk-abcdefghijklmnopqrstuvwx', prompt)
        self.assertEqual([i['text'] for i in self.server.timed.list()], ['给 13812345678 打电话'], self.sessions[-1].responses)

    def test_backend_switch_keeps_product_history_and_closes_old_session(self):
        self.line('第一轮')
        status, _ = self.request('PUT', '/character/runtime', {'backend': 'codex', 'runtime_source': 'local'})
        self.assertEqual(status, 200)
        self.line('记得上一轮吗')
        self.assertTrue(self.sessions[0].closed)
        self.assertEqual(self.sessions[1].calls[0]['history'][0][0]['content'], '第一轮')
        self.assertEqual(len(history_rows(self.server.history)), 2)

    def test_a_line_is_booked_on_the_account_that_answered_though_its_sign_in_ends_meanwhile(self):
        first = self.controller.engine.config()
        moved = {**first, 'backend': 'codex', 'auth_source': 'product_login'}
        ensure = self.controller._ensure_runtime
        def then_signed_out(*args):
            runtime = ensure(*args)
            self.controller.engine.effective = lambda *_, **__: moved
            return runtime
        with patch.object(self.controller, '_ensure_runtime', then_signed_out), patch.object(self.server.usage, 'record') as record:
            self.line('你好')
        self.assertEqual([call.kwargs['channel'] for call in record.call_args_list if call.args[1] == 'character_agent'],
                         [first['backend'] + '_' + first['auth_source']])

    def test_a_chinese_message_after_a_japanese_one_starts_breeze_before_she_answers(self):
        self.server.speech = test_server.FakeRelay()
        self.server.speech.engine = SimpleNamespace(provider='breeze_cpp', wire_provider='local-breeze')
        self.line('ありがとうございます')
        with patch.object(self.server.voice, 'wake') as wake:
            answer, woken = self.script, []
            def script(session, prompt, options):
                woken.append(wake.call_count)
                yield from answer(session, prompt, options)
            self.script = script
            self.line('今天天气怎么样')
        self.assertEqual(woken, [1])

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
        results = self.calling('artifact_write', 'desktop_act', 'work_start')
        conn, response = self.open_feed()
        self.server.start_line('proactive-test', '轻声问候', source='proactive')
        events = self.lines_until_final(response); conn.close()
        self.assertFalse(events[-1].get('error'), events)
        names = {d['name'] for d in self.definitions[-1]}
        self.assertNotIn('knowledge_search', names)  # her own lines carry their material, not the knowledge tools
        self.assertEqual(names & set(results), set())  # she sees only the tools her mode allows
        self.assertEqual({name: result['error']['code'] for name, result in results.items()},
                         {'artifact_write': 'tool_not_allowed_in_mode', 'desktop_act': 'tool_not_available',
                          'work_start': 'tool_not_allowed_in_mode'})
        system = self.sessions[-1].calls[-1]['system_prompt']
        self.assertNotIn('<main_session>', system)
        self.assertNotIn('work_start', system)
        self.assertNotIn('app_', system)  # no tool of the app guide is offered here

    def test_product_question_is_answered_through_authenticated_http(self):
        def script(session, prompt, options):
            if '差旅报销' not in prompt:
                yield from session.use(options, 'ask_user', {'questions':[{'id':'use','question':'报告用途？','options':[{'label':'差旅报销'}]}]})
            asked.append((prompt, options['history']))
            yield {'type':'result','success':True,'text':'用途：差旅报销'}
        asked = []
        self.script = script
        status, submitted = self.request('POST','/say',{'text':'整理费用，先询问用途'})
        self.assertEqual(status,202)
        [item]=until(self,lambda:not self.server._live_lines and self.request('GET','/agent/interactions')[1]['requests'],3)
        self.assertEqual(item['run_id'],submitted['run_id'])
        self.assertEqual(self.controller.store.get(submitted['run_id'])['state'],'waiting_user')
        self.assertEqual(self.request('POST','/agent/interactions/'+item['request_id']+'/answer',{'expected_version':1,'answers':{'use':['差旅报销']}})[0],202)
        until(self,lambda:any(row['run_id'] != submitted['run_id'] and row['state']=='completed' for row in self.controller.store.list()),3)
        until(self, lambda: not self.server._live_lines)
        until(self, lambda: self.request('GET','/agent/interactions')[1]['requests'] == [])
        self.assertEqual([(turn['user_text'], turn['reply']) for turn in history_rows(self.server.history)][-2:],
                         [('整理费用，先询问用途', '报告用途？'), ('差旅报销', '用途：差旅报销')])
        self.assertIn('报告用途？', asked[0][0])

    def ask_first(self, writes=False, options=(), **said):
        """A question of hers in the chat, open: (its card, the prompts of the turns after it). writes: a file first."""
        question = {'id': 'use', 'question': '报告用途？', 'options': [{'label': label} for label in options]}
        prompts = []
        def script(session, prompt, call):
            if prompt.endswith('先问我'):
                if writes: call['tool_handler']('artifact_write', {'path': 'report.md', 'content': 'x'})
                yield from session.use(call, 'ask_user', {'questions': [question]})
            prompts.append(prompt)
            while prompt.endswith('慢慢来') and not self.release.wait(.01) and not call['cancelled'](): pass
            yield from chat(session, prompt, call)
        self.script, self.release = script, threading.Event()
        self.addCleanup(self.release.set)
        self.line('整理费用，先问我', **said)
        [card] = self.controller.interactions.list()
        return card, prompts

    def answer(self, card, text='差旅报销'):
        return self.request('POST', f"/agent/interactions/{card['request_id']}/answer",
                            {'expected_version': card['revision'], 'answers': {'use': [text]}})

    def test_an_answer_given_while_she_works_goes_out_by_itself_once_she_is_done(self):
        card, prompts = self.ask_first()
        self.assertEqual(self.server.say(Message('另外查个资料，慢慢来', remember=False))[0], 202)  # a plug-in's words answer nothing
        until(self, lambda: prompts, timeout=3)
        self.assertEqual(self.answer(card), (202, {'state': 'answered'}))
        self.assertEqual(self.controller.interactions.list(), [])
        self.controller.continue_waiting()
        self.assertEqual(len(prompts), 1)
        self.release.set()
        until(self, lambda: not self.server._live_lines)
        self.controller.continue_waiting()
        until(self, lambda: len(prompts) == 2, timeout=3)
        self.assertIn('差旅报销', prompts[1])
        until(self, lambda: not self.server._live_lines)
        self.controller.continue_waiting()
        self.assertEqual(len(prompts), 2)  # once

    def test_what_the_user_says_next_answers_her_question_only_when_she_passes_it_on(self):
        waits = lambda: self.server.tasks.get(self.controller.store.get(card['run_id'])['task_id'])['state']  # noqa: E731
        for name, said in (('something else', {'text': '今天天气怎么样'}),
                           ('a selection to translate', {'text': '翻译一下', 'quote': {'text': '差旅报销', 'app': 'Notes'}}),
                           ('a reply to its bubble', {'text': '等一下', 'reply_to': True})):
            with self.subTest(name):
                card, prompts = self.ask_first(writes=True)
                if 'reply_to' in said: said['reply_to'] = {'kind': 'line', 'id': card['run_id']}
                self.line(**said)
                self.assertIn('报告用途？', prompts[0])
                self.assertEqual((self.controller.interactions.list(), waits()), ([card], 'waiting_user'))
                self.controller.cancel_run(card['run_id'], self.controller.store.get(card['run_id'])['generation'])
        card, prompts = self.ask_first(writes=True)
        self.passes_on('差旅报销')
        self.line('差旅报销')
        until(self, lambda: waits() == 'succeeded', timeout=3)
        self.assertEqual(self.controller.interactions.list(), [])
        self.assertEqual(self.sent, [{'work_id': self.controller.store.get(card['run_id'])['task_id'], 'state': 'running',
                                      'title': '整理费用，先问我', 'message': SENT['answered']}])
        [work] = [prompt for prompt in prompts if 'background_assignment' in prompt]
        for word in ('差旅报销', 'Their answer to your question: 报告用途？', 'report.md'): self.assertIn(word, work)
        self.assertEqual(self.answer(card)[0], 409)

    def test_an_answer_by_its_place_reaches_the_turn_and_the_task_with_the_options_it_counts(self):
        card, prompts = self.ask_first(writes=True, options=('差旅报销', '项目结项'))
        self.passes_on('第二个')
        self.line('第二个')
        until(self, lambda: any('background_assignment' in prompt for prompt in prompts), timeout=3)
        self.assertEqual(self.sent[0]['message'], SENT['answered'])
        for prompt in prompts: self.assertLess(prompt.index('报告用途？ (1. 差旅报销'), prompt.index('2. 项目结项'))

    def test_go_on_said_while_an_answer_on_the_card_waits_starts_the_task_once_with_both(self):
        card, prompts = self.ask_first(writes=True)
        script, sent = self.script, []
        def goes_on(session, prompt, options):
            if prompt.endswith('标题用蓝色'):
                self.assertEqual(self.answer(card), (202, {'state': 'answered'}))
                sent.append(options['tool_handler']('work_manage', {'action': 'send'}))
            yield from script(session, prompt, options)
        self.script = goes_on
        self.line('那个继续吧，标题用蓝色')
        self.assertEqual(sent, [{'error': {'code': 'already_answered'}}])
        until(self, lambda: not self.server._live_lines)
        self.controller.continue_waiting()
        task_id = self.controller.store.get(card['run_id'])['task_id']
        until(self, lambda: self.server.tasks.get(task_id)['state'] == 'succeeded', timeout=3)
        until(self, lambda: not self.server._live_lines)
        self.assertEqual((self.controller.jobs.store.list(), self.controller.interactions.list(), len(prompts)), ([], [], 2))
        self.assertIn('差旅报销', prompts[1])
        self.assertIn('标题用蓝色', str(self.sessions[-1].calls[-1]['history']))

    def test_an_open_question_is_in_her_material_as_long_as_its_card_is_open(self):
        card, prompts = self.ask_first(writes=True)
        self.db.execute('UPDATE tasks SET updated_at=updated_at-30*86400'); self.db.commit()
        for number in range(turn_context.WORK_LINES):  # newer ones
            self.controller.store.begin(f'n-{number}', self.server.history.conversations.active, self.server.character, 0)
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.controller.interactions.ask(f'n-{number}', [{'id': 'q', 'question': '别的？'}], valid=lambda: True,
                                                 character_id=self.server.character)
        self.line('在吗')
        self.assertIn('to answer "报告用途？"', prompts[-1])

    def test_only_a_turn_that_can_pass_an_answer_on_is_told_to_and_with_tasks_off_she_names_the_switch(self):
        card, prompts = self.ask_first(writes=True)
        self.server.start_line('proactive-test', '轻声问候', source='proactive')
        until(self, lambda: prompts and not self.server._live_lines, timeout=3)
        self.assertIn('报告用途？', prompts[-1])
        for told in ('Read this message with the question', 'can answer on its card'): self.assertNotIn(told, prompts[-1])
        with patch.dict(plugins.resolved, personal_agent=False):
            self.controller.take_jobs(False)
            self.line('差旅报销')
        self.assertIn('报告用途？', prompts[-1])
        self.assertIn('turn on 「功能」里的「派发任务与定时任务」', prompts[-1])
        self.assertNotIn('can answer on its card', prompts[-1])

    def passes_on(self, *words):
        """From now on she passes a chat message that ends with one of words on to the work that waits for it: self.sent, what
        that answers."""
        script, self.sent = self.script, []
        def passes(session, prompt, options):
            if prompt.endswith(words) and 'background_assignment' not in prompt:
                [work_id] = re.findall(r'^- \[(\S+)\] .*to answer "', prompt, re.M)
                self.sent.append(options['tool_handler']('work_manage', {'action': 'send', 'work_id': work_id}))
            yield from script(session, prompt, options)
        self.script = passes

    def test_a_question_without_a_task_is_answered_where_it_was_asked_with_the_files_given_for_it(self):
        scope = self.scope_id()
        other = self.root / 'other'; other.mkdir(); (other / 'second.md').write_text('x', encoding='utf-8')
        given = self.controller.workspace.create_scope([str(other)], str(self.root / 'outputs'))['scope_id']
        for name, answer, sees in (
                ('typed', lambda card: self.line('差旅报销'), 'inputs'),
                ('on its card', self.answer, 'inputs'),
                ('typed, with other files', lambda card: self.line('差旅报销', scope_id=given), 'other')):
            with self.subTest(name):
                card, prompts = self.ask_first(scope_id=scope)
                if name != 'on its card': self.passes_on('差旅报销')
                answer(card)
                until(self, lambda: prompts and not self.server._live_lines, timeout=3)
                self.assertEqual(self.controller.interactions.list(), [])
                if name != 'on its card':
                    self.assertEqual(self.sent, [{'work_id': card['run_id'], 'title': '报告用途？', 'message': SENT['here']}])
                self.assertIn(str(self.root / sees) + '/', prompts[0])

    def test_an_answer_goes_on_in_the_chat_once_what_the_asking_run_had_read_is_gone(self):
        for name, answer in (('typed', lambda card: self.line('差旅报销')), ('on its card', self.answer)):
            with self.subTest(name):
                card, prompts = self.ask_first(writes=True)
                if name == 'typed': self.passes_on('差旅报销')
                self.controller.store.redact_items([card['run_id']])
                task_id = self.controller.store.get(card['run_id'])['task_id']
                answer(card)
                until(self, lambda: prompts and not self.server._live_lines, timeout=3)
                self.assertEqual(self.controller.interactions.list(), [])
                self.assertIn('报告用途？', prompts[0])
                self.assertEqual(self.server.tasks.get(task_id)['state'], 'interrupted')
                self.line('谢谢')

    def test_words_she_had_not_begun_on_go_along_with_what_the_user_says_next(self):
        card, prompts = self.ask_first(writes=True)
        self.passes_on('差旅报销\n要 A4 的', '差旅报销\n再试一次')
        prepare, begun, go = self.controller._prepare, threading.Event(), threading.Event()
        self.addCleanup(go.set)
        def slow(*args, **kwargs):
            begun.set(); go.wait(3)
            return prepare(*args, **kwargs)
        with patch.object(self.controller, '_prepare', slow):
            self.request('POST', '/say', {'text': '差旅报销'})
            self.assertTrue(begun.wait(2))
            self.request('POST', '/say', {'text': '要 A4 的'})
            go.set()
            until(self, lambda: self.sent and not self.server._live_lines, timeout=3)
        self.assertEqual(self.sent[0]['message'], SENT['answered'])
        self.assertEqual([turn['user_text'] for turn in history_rows(self.server.history) if turn['source'] == 'text'][-2:],
                         ['差旅报销', '要 A4 的'])  # the work may have reported its end already
        card, prompts = self.ask_first(writes=True)
        self.passes_on('差旅报销\n再试一次')
        with patch.object(self.controller, 'prepare', Mock(side_effect=ModelError('usage_limit'))):
            self.request('POST', '/say', {'text': '差旅报销'})
            until(self, lambda: not self.server._live_lines, timeout=3)
        self.assertEqual([row['request_id'] for row in self.controller.interactions.list()], [card['request_id']])
        self.server.start_line('own-1', '歇会儿吧')  # she says something of her own in between
        until(self, lambda: not self.server._live_lines, timeout=3)
        self.line('再试一次')
        self.assertEqual(self.sent[0]['message'], SENT['answered'])

    def test_an_answer_said_while_she_works_on_something_else_is_not_taken_and_she_knows_it(self):
        card, prompts = self.ask_first(writes=True)
        self.request('POST', '/say', {'text': '另外查个资料，慢慢来'})
        until(self, lambda: prompts, timeout=3)
        self.line('差旅报销')
        self.assertIn('stays open while you work on something else', prompts[-1])
        self.assertEqual(self.controller.interactions.list(), [card])

    def test_try_again_goes_on_with_the_answer_a_question_came_back_with(self):
        card, prompts = self.ask_first(writes=True)
        self.controller.interactions.record(card['request_id'], card['revision'], {'use': ['差旅报销']})
        self.controller.interactions.give_back(card['request_id'], 'answered', 'usage_limit')
        self.passes_on('再试一次')
        self.line('再试一次')
        for word in ('差旅报销', 'usage_limit'): self.assertIn(word, prompts[0])
        until(self, lambda: any('background_assignment' in prompt for prompt in prompts), timeout=3)
        self.assertIn('They had answered it: 差旅报销', next(prompt for prompt in prompts if 'background_assignment' in prompt))
        self.assertEqual(self.controller.interactions.list(), [])

    def test_a_stop_word_or_a_reply_to_another_line_leaves_her_question_open(self):
        card, prompts = self.ask_first()
        self.assertEqual(self.request('POST', '/say', {'text': '好的', 'reply_to': {'kind': 'line', 'id': 'another'}})[0], 202)
        until(self, lambda: prompts and not self.server._live_lines, timeout=3)
        self.assertEqual(self.request('POST', '/say', {'text': '静音'})[0], 200)
        self.assertEqual(self.controller.interactions.list(), [card])

    def test_an_answer_that_waits_in_another_conversation_comes_back_and_holds_up_none_here(self):
        here, elsewhere = self.server.history.conversations.active, 'e' * 32
        rows = {}
        for run, conversation in (('there', elsewhere), ('here', here)):
            self.controller.store.db.execute('INSERT INTO character_runs(run_id,conversation_id,character_id,generation,state,started_at) '
                                             "VALUES(?,?,?,0,'waiting_user',0)", (run, conversation, self.server.character))
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.controller.interactions.ask(run, [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id=self.server.character)
            [row] = self.controller.interactions.list()
            rows[run] = row['request_id']
            self.controller.interactions.record(row['request_id'], row['revision'], {'q': ['核查']})
        self.controller.continue_waiting()
        until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.controller.interactions.get(rows['here'])['state'], 'sent')
        [back] = self.controller.interactions.list()
        self.assertEqual((back['request_id'], back['answer']),
                         (rows['there'], {'answers': {'q': ['核查']}, 'error': 'conversation_not_active'}))

    def test_stopping_the_task_stops_the_turn_that_goes_on_with_an_answer(self):
        card, prompts = self.ask_first()
        self.assertEqual(self.answer(card, '慢慢来')[0], 202)
        until(self, lambda: prompts, timeout=3)
        [run] = [row for row in self.controller.store.list() if row['state'] == 'running']
        self.assertTrue(self.controller.cancel_task(run['task_id']))
        until(self, lambda: self.state(run['run_id']) == 'cancelled', timeout=3)

    def test_a_waiting_card_goes_when_its_turn_is_stopped_or_its_conversation_is_deleted(self):
        def script(session, prompt, options):
            if '后台' in prompt and 'background_assignment' not in prompt:
                yield from session.use(options, 'work_start', {'title': '计划', 'instruction': '写一份计划'})
            else:
                got.append(self.controller.approvals.ask(options['run_id'], 'write', 'plan.md', valid=lambda: not options['cancelled']()))
            yield from chat(session, prompt, options)
        self.script, got = script, []
        active = self.server.history.conversations.active
        def stop(card):
            self.assertEqual(self.request('POST', f'/conversations/{active}/cancel', {
                'run_id': card['work']['run_id'], 'generation': self.controller.store.get(card['work']['run_id'])['generation']})[0], 202)
        def delete(card):
            until(self, lambda: not self.server._live_lines)
            self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
            code, body = self.request('DELETE', '/conversations/' + active, {
                'expected_version': self.server.history.conversations.get(active)['revision']})
            self.assertEqual(code, 200, body)
        for text, end in (('写一份计划', stop), ('在后台写一份计划', delete)):
            with self.subTest(end.__name__):
                got.clear()
                self.assertEqual(self.request('POST', '/say', {'text': text})[0], 202)
                [card] = until(self, lambda: self.request('GET', '/approvals')[1]['approvals'], 3)
                self.assertIsNone(card['seconds_left'])
                end(card)
                until(self, lambda: got, 3)
                self.assertEqual(got[0][0], 'cancelled')
                self.assertEqual(self.request('GET', '/approvals')[1]['approvals'], [])
                self.assertEqual(self.request('POST', f"/approvals/{card['request_id']}/decision",
                                              {'decision': 'allow', 'generation': card['generation']})[0], 409)
                until(self, lambda: not self.server._live_lines)

    def test_an_answer_that_cannot_go_out_leaves_the_question_open_with_it(self):
        card, prompts = self.ask_first()
        until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
        self.assertEqual(self.answer(card), (409, {'error': 'conversation_not_active'}))
        [row] = self.controller.interactions.list()
        self.assertEqual((row['request_id'], row['answer'], prompts),
                         (card['request_id'], {'answers': {'use': ['差旅报销']}, 'error': 'conversation_not_active'}, []))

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
        results = self.calling('artifact_write')
        status, side = self.request('POST', '/say', {'text': '顺便问一下今天几号'})
        self.assertEqual(status, 202, side)
        text, final = self.reply_of(response, side['line_id'])
        self.assertEqual((text, final['error'], final['cancelled']), ('Hello', None, False))
        self.assertEqual(self.sessions[0].interrupted, 0)
        self.assertEqual(self.state(task['run_id']), 'running')
        call = self.sessions[1].calls[0]
        self.assertIn('整理资料 TASK', call['prompt'])
        self.assertNotIn('<main_session>', call['system_prompt'])
        self.assertNotIn('app_config_change', call['system_prompt'])
        self.assertEqual(results['artifact_write']['error']['code'], 'tool_not_allowed_in_mode')
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertEqual(len(history_rows(self.server.history)), 2)
        self.assertEqual(len(self.server.window()), 2)

    def test_a_side_session_sets_reminders_the_focus_timer_and_memories_at_once_and_nothing_else(self):
        from personal.timed import Timed
        self.server.timed = Timed(self.db)
        task, said = self.busy_foreground(), '十分钟后提醒我喝水，陪我专注 25 分钟，还有我喜欢乌龙茶'
        calls = {'timed': {'action': 'add', 'text': '喝水', 'in_seconds': 600}, 'focus_start': {'minutes': 25},
                 'memory_propose': {'operation': 'add', 'text': '喜欢乌龙茶', 'evidence_quote': '我喜欢乌龙茶'}}
        refused = ('artifact_write', 'work_start', 'app_config_change', 'desktop_act', 'avatar_outfit')
        def ask(remember=True):
            results, script = {}, self.script
            def use(session, prompt, options):
                for name in refused: results[name] = options['tool_handler'](name, {})
                for name, args in calls.items(): results[name] = options['tool_handler'](name, args)
                yield from script(session, prompt, options)
            self.script = use
            status, side = self.server.say(Message(said, remember=remember))
            self.assertEqual(status, 202, side)
            until(self, lambda: calls.keys() <= results.keys() and len(self.server._live_lines) == 1, timeout=HANG)
            self.script = script
            return results
        results = ask(remember=False)
        self.assertTrue(all('error' in result for result in results.values()), results)
        self.assertEqual((self.server.timed.list(), self.server.focus.public(), self.server.memory.active()), ([], None, []))
        results = ask()
        self.assertEqual({name for name, result in results.items() if 'error' not in result}, set(calls), results)
        self.assertEqual([item['text'] for item in self.server.timed.list()], ['喝水'])
        self.assertEqual([fact['text'] for fact in self.server.memory.active()], ['喜欢乌龙茶'])
        self.assertEqual(self.server.focus.public()['minutes'], 25)
        self.assertEqual((self.state(task['run_id']), self.sessions[0].interrupted), ('running', 0))
        self.assertIn('leave both to that reply', self.sessions[0].steers[-1][0])

    def test_a_reminder_is_set_though_the_user_says_something_else_before_her_side_reply_does_it(self):
        from personal.timed import Timed
        self.server.timed = Timed(self.db)
        for go_on in ('typed', 'spoken', 'typed once her work is over'):
            with self.subTest(go_on):
                task, held = self.busy_foreground(), threading.Event()
                self.addCleanup(held.set)
                results, script = [], self.script
                def ask(session, prompt, options):
                    if prompt.endswith('提醒我喝水'):
                        while not held.wait(.01) and not options['cancelled'](): pass
                        results.append(options['tool_handler']('timed', {'action': 'add', 'text': go_on, 'in_seconds': 600}))
                    yield from script(session, prompt, options)
                self.script = ask
                first = self.server.say(Message('十分钟后提醒我喝水'))[1]
                until(self, lambda: self.controller._side_runtime(first['line_id']), timeout=HANG)
                if go_on == 'spoken':
                    self.server.speech = test_server.FakeRelay()
                    self.assertEqual(self.request('POST', '/turn/cancel', {'reason': 'barge_in'})[0], 202)
                elif go_on != 'typed':
                    self.gates['TASK'].set()
                    until(self, lambda: self.state(task['run_id']) == 'completed' and len(self.server._live_lines) == 1, timeout=HANG)
                second = self.server.say(Message('标题用蓝色', source='voice' if go_on == 'spoken' else 'text'))[1]
                self.assertEqual(second['side'], go_on in ('typed', 'spoken'))
                until(self, lambda: self.said(second['line_id']) == 'Hello', timeout=HANG)
                held.set()
                until(self, lambda: self.said(first['line_id']) == 'Hello', timeout=HANG)
                self.assertNotIn('error', results[0])
                spoken = {item['data']['line_id'] for item in self.server.feed.since(0) if item['event'] == 'line' and item['data']['speak']}
                self.assertEqual(spoken & {first['line_id'], second['line_id']}, {second['line_id']} if go_on == 'spoken' else set())
                self.server.speech = None
                self.assertIn(go_on, [item['text'] for item in self.server.timed.list()])
                self.gates['TASK'].set()
                until(self, lambda: not self.server._live_lines and not self.controller.busy(), timeout=HANG)
                self.assertEqual([self.state(body['line_id']) for body in (task, first, second)], ['completed'] * 3)

    def test_a_second_engine_runs_only_while_she_works(self):
        self.controller.prewarm()
        self.line()
        until(self, lambda: not self.server._live_lines)
        self.assertEqual([s.prewarmed for s in self.sessions], [1], 'one engine for a chat')
        step = {'type': 'item', 'item_id': 'one', 'kind': 'tool_call', 'name': 'shell'}
        def script(session, prompt, options):
            if prompt.endswith('TASK'):
                yield {**step, 'status': 'started'}
                self.assertTrue(gate.wait(HANG))
            yield from chat(session, prompt, options)
        self.script = script
        for asked in (False, True):
            with self.subTest(asked=asked):
                gate, before = threading.Event(), len(self.sessions)
                self.addCleanup(gate.set)
                conn, response = self.open_feed(); self.addCleanup(conn.close)
                self.request('POST', '/say', {'text': '整理资料 TASK'})
                spare = until(self, lambda: len(self.sessions) > before and self.sessions[before], timeout=HANG)
                until(self, lambda: spare.prewarmed, timeout=HANG)
                if asked:
                    _, side = self.request('POST', '/say', {'text': '顺便问一下今天几号'})
                    self.assertEqual(self.reply_of(response, side['line_id'])[0], 'Hello')
                self.assertEqual((len(spare.calls), bool(spare.closed)), (asked, asked))
                gate.set()
                until(self, lambda: not self.server._live_lines and spare.closed, timeout=HANG)
                self.assertEqual(self.sessions[0].closed, 0, 'the engine of the chat stays')

    def test_a_side_reply_is_told_which_step_failed_and_how_many_are_done(self):
        for remember in (True, False):
            with self.subTest(remember=remember):
                conn, response = self.open_feed()
                gate, begun, command = threading.Event(), threading.Event(), 'make ' + 'x' * 195
                def script(session, prompt, options):
                    if prompt.endswith('TASK'):
                        for ident, ok in (('one', True), ('two', False)):
                            step = {'type': 'item', 'item_id': ident, 'kind': 'tool_call', 'name': 'shell', 'summary': command}
                            yield {**step, 'status': 'started'}
                            yield {**step, 'status': 'completed', 'ok': ok}
                        begun.set(); gate.wait(HANG)
                    yield from chat(session, prompt, options)
                self.script = script
                status, task = self.server.say(Message('整理资料 TASK', remember=remember))
                self.assertEqual(status, 202, task)
                try:
                    self.assertTrue(begun.wait(HANG))
                    status, side = self.request('POST', '/say', {'text': '做到哪了'})
                    self.assertEqual(status, 202, side)
                    self.reply_of(response, side['line_id'])
                    prompt = [c['prompt'] for s in self.sessions for c in s.calls if c['prompt'].endswith('做到哪了')][-1]
                finally:
                    gate.set(); conn.close()
                until(self, lambda: not self.server._live_lines, timeout=HANG)
                brief = json.JSONDecoder().raw_decode(prompt.split('Work under way for the user (state at query time): ')[1])[0]
                self.assertEqual((brief['latest_step'], brief['steps_done']),
                                 ({'tool': 'shell', 'summary': command if remember else None, 'state': 'failed'}, 1))

    def test_a_setting_saved_mid_reply_waits_for_the_next_sentence(self):
        task = self.busy_foreground()
        put = lambda body: self.assertEqual(self.request('PUT', '/character/runtime', body)[0], 200)  # noqa: E731
        runtime = self.controller.runtime
        for change in ({'daily_budget_usd': 5}, {'daily_token_cap': 1000000}, {'max_budget_usd': 2.5},
                       {'background': {'backend': 'pi', 'acp_agent': None, 'model': 'small'}},
                       {'model': 'another-model'}, {'web_access': 'search_and_fetch'}, {'approval_mode': 'all'}):
            with self.subTest(change=change):
                put(change)
                self.assertEqual((self.state(task['run_id']), self.sessions[0].closed), ('running', 0))
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertIsNot(self.controller._ensure_runtime(), runtime)

    def test_a_setting_saved_while_a_reply_is_prepared_waits_and_a_permission_turned_off_stops_it(self):
        self.controller.configure({'approval_mode': 'all'})
        build = turn_context.build_turn_prompts
        for change, answered in (({'model': 'another'}, True), ({'web_access': 'off'}, False), ({'approval_mode': 'ask'}, False)):
            def prepared(*args):
                self.controller.configure(change)
                return build(*args)
            with self.subTest(change=change), patch.object(turn_context, 'build_turn_prompts', prepared):
                conn, response = self.open_feed()
                self.assertEqual(self.request('POST', '/say', {'text': '你好'})[0], 202)
                final = self.lines_until_final(response)[-1]; conn.close()
                self.assertEqual(final.get('error'), None if answered else 'cancelled')
                until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.controller._ensure_runtime().model, 'another')

    def test_a_permission_turned_off_stops_a_running_reply(self):
        self.controller.configure({'approval_mode': 'all'})
        for change in ({'web_access': 'off'}, {'approval_mode': 'auto'}, {'approval_mode': 'ask'}):
            with self.subTest(change=change):
                task = self.busy_foreground()
                self.controller.configure(change)
                until(self, lambda: self.state(task['run_id']) == 'cancelled', timeout=HANG)

    def test_another_service_picked_mid_reply_waits_for_the_next_sentence(self):
        self.controller.configure({'provider': ''})
        task, runtime = self.busy_foreground(), self.controller.runtime
        code, body = self.request('POST', '/model/settings', {'provider': 'deepseek', 'model': 'm1'})
        self.assertEqual((code, self.state(task['run_id'])), (200, 'running'), body)
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed', timeout=HANG)
        self.assertIsNot(self.controller._ensure_runtime(), runtime)

    def test_a_new_system_proxy_is_used_by_the_next_request_and_the_next_reply_while_a_running_one_goes_on(self):
        asked = []

        class Proxy(BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                self.send_error(404)

            def log_message(self, *_):
                pass

        proxy = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
        threading.Thread(target=proxy.serve_forever, daemon=True).start()
        self.addCleanup(proxy.server_close)
        self.addCleanup(proxy.shutdown)
        environ = {k: v for k, v in os.environ.items() if not k.lower().endswith('_proxy')}
        with patch.dict(os.environ, {**environ, 'http_proxy': 'http://127.0.0.1:9'}, clear=True):
            index = Index('http://components.test/index.json')
            task = self.busy_foreground()
            runtime = self.controller.runtime
            self.assertEqual(self.request('PUT', '/network/proxies', {'HTTP_PROXY': f'http://127.0.0.1:{proxy.server_port}'})[0], 204)
            index.refresh()
            self.assertEqual(asked, ['http://components.test/index.json'])
            self.assertEqual((self.state(task['run_id']), self.sessions[0].closed), ('running', 0))
            self.gates['TASK'].set()
            until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
            self.assertIsNot(self.controller._ensure_runtime(), runtime)
            self.assertIs(self.controller._ensure_runtime(), self.controller.runtime)

    def test_input_steered_into_the_foreground_arrives_as_typed(self):
        from character_agent.integration import STEER_NOTE
        conn, response = self.open_feed(); self.addCleanup(conn.close)
        task = self.busy_foreground()
        status, side = self.request('POST', '/say', {'text': '用这个 key：sk-abcdefghijklmnopqrstuvwx'})
        self.assertEqual(status, 202, side)
        self.reply_of(response, side['line_id'])
        until(self, lambda: self.sessions[0].steers, timeout=3)
        [(steered, _)] = self.sessions[0].steers
        self.assertEqual(steered, STEER_NOTE + '用这个 key：sk-abcdefghijklmnopqrstuvwx')
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)

    def test_talking_keeps_the_foreground_and_a_side_at_work_and_a_spoken_stop_ends_the_side(self):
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
                self.assertEqual((self.state(task['run_id']), self.state(side['line_id'])),
                                 ('running', 'running' if stop == 'barge_in' else 'cancelled'))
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
            yield {'type': 'result', 'success': True, 'text': '第一段。第二段。'}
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
                                                   {'run_id': body['run_id'], 'generation': body['generation']})}
        for entry, stop in stops.items():
            with self.subTest(entry=entry):
                body = self.streaming_answer()
                status, answer = stop(body)
                self.assertEqual((status, answer), {'word': (200, {'command': 'stop'}),
                                                    'bubble': (202, {'generation': answer.get('generation'), 'cancelled': {
                                                        'line': True, 'speech': False, 'observation': False}}),
                                                    'menu': (202, {'run_id': body['run_id'],
                                                                   'cancellation_requested': True})}[entry])
                until(self, lambda: not self.server._live_lines and not self.controller.busy(), timeout=3)
                self.assertGreater(self.foreground.interrupted, 0)
                self.assertEqual(self.state(body['run_id']), 'cancelled')
                self.assertEqual(self.said(body['line_id']), '第一段。')
                row = next(r for r in history_rows(self.server.history) if r['turn_id'] == body['line_id'])
                self.assertEqual((row['state'], row['reply']), ('interrupted', '第一段。'))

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

    def test_saved_or_unreadable_configuration_is_never_replaced(self):
        found = {'backend': 'codex', 'runtime_source': 'local_cli', 'path': '/synthetic/codex', 'version': 'test',
                 'entry_supported': True, 'authenticated': True, 'auth_method': 'chatgpt'}
        self.controller.engine.discovery = SimpleNamespace(
            scan=lambda refresh=False, *, wait=True: {'runtimes': [found], 'scanned_at': 0})
        self.controller.engine.session_factory_override = None  # with one, nothing is chosen by itself
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'auth_source': 'api_key'})
        # No bundled Pi: the checkout's own .local runtime must not decide.
        with patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(str(self.root / 'node'), str(self.root / 'pi'))):
            status = self.controller.engine.public()
            self.assertEqual((status['backend'], status['auth_source'], status['auto_selected']), ('codex', 'api_key', False))
            (self.root / 'character-runtime.json').write_text('{broken', encoding='utf-8')
            self.controller.engine.settings = RuntimeSettings(self.root, lambda provider: None)
            status = self.controller.engine.public()
        self.assertEqual((status['backend'], status['runtime_source'], status['auto_selected']), ('pi', 'bundled', False))

    def test_an_engine_picked_by_itself_says_so_from_the_first_read_and_gives_way_to_the_users(self):
        found = {'backend': 'codex', 'runtime_source': 'local_cli', 'path': '/synthetic/codex', 'version': 'test',
                 'entry_supported': True, 'authenticated': True, 'auth_method': 'chatgpt'}
        scan = {'runtimes': [], 'scanned_at': None}
        engine = self.controller.engine
        engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: scan)
        engine.session_factory_override = None
        engine.settings = self.controller.settings = RuntimeSettings(self.root / 'fresh', lambda provider: None)
        def state():
            row = engine.runtime_snapshot()
            return row['backend'], row['auto_selected'], row['installed_runtimes_pending']
        with patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(str(self.root / 'node'), str(self.root / 'pi'))):
            self.assertEqual(state(), ('pi', True, True))
            scan = {'runtimes': [found], 'scanned_at': 0}
            self.assertEqual(state(), ('codex', True, False))
            self.controller.configure({'backend': 'pi', 'auth_source': 'local_no_auth'})
            self.assertEqual(state(), ('pi', False, False))
            self.controller.configure({'backend': 'codex'})
            with self.assertRaisesRegex(ValueError, 'local_no_auth_requires_pi'):
                self.controller.configure({'auth_source': 'local_no_auth'})
            self.assertEqual(state(), ('codex', False, False))

    def expired_default_scope(self):
        scope = self.controller.workspace.create_scope(output_root=str(self.root / 'out'), files=[str(self.inputs)])
        self.controller.settings.save({**self.controller.settings.snapshot(), 'scope_id': scope['scope_id']})
        self.controller.workspace.clock = lambda: scope['expires_at'] + 1
        return scope

    def test_expired_default_scope_does_not_block_conversation_or_extend_permission(self):
        scope = self.expired_default_scope()
        body, _ = self.line('你好，今天想聊一会儿')
        self.assertEqual(body['scope_warning'], 'scope_expired')
        self.assertIsNone(self.controller.store.get(body['run_id'])['scope_id'])
        self.assertEqual(self.controller.workspace.get_scope(scope['scope_id'])['expires_at'], scope['expires_at'])
        with self.assertRaisesRegex(ValueError, 'scope_expired'):
            self.controller.workspace.validate_scope(scope['scope_id'])

    def test_explicit_expired_scope_is_refused_before_model_request(self):
        scope = self.expired_default_scope()
        self.assertEqual(self.request('POST', '/say', {'text': '请整理这些资料', 'scope_id': scope['scope_id']})[0], 409)
        self.assertEqual(self.sessions, [])
        self.assertEqual(self.controller.store.list(), [])


class ScopedCancelTests(unittest.TestCase):
    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests(); self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c = self.fixture.server, self.fixture.c
        self.c.engine.discovery = SimpleNamespace(scan=lambda refresh=False, *, wait=True: {'runtimes': [], 'scanned_at': 0})
        self.a = self.server.history.conversations.active
        self.b = self.server.history.conversations.create()['id']
        self.release = threading.Event(); self.sessions = {}
        self.addCleanup(self.release.set)
        self.enterContext(patch.object(announce, 'ANSWER_AFTER', .05))
        over = threading.Event(); self.addCleanup(over.set)
        def ticks():
            while not over.wait(.01): self.server._answer_due(time.monotonic())
        threading.Thread(target=ticks, daemon=True).start()
        self.c.engine.session_factory_override = self.factory

    def factory(self, definitions):
        def work(session, prompt, options):
            ident = options['run_id']; self.sessions[ident] = session
            while not self.release.wait(.01) and not options['cancelled'](): pass
            yield from chat(session, prompt, options)
        return FakeSession(work)

    def wait(self, predicate):
        until(self, predicate, 3)

    def request(self, path, body, method='POST'):
        return test_plugin_routes.request(self.server, method, path, body)

    def job(self, conversation, running=True, scope_id=None):
        topics = self.server.history.conversations
        topics.update(conversation, {'expected_version': topics.get(conversation)['revision']}, activate=True)
        job = self.c.submit_job('work', 'synthetic work', 'synthetic work', scope_id)
        if running:
            self.wait(lambda: job['run_id'] in self.sessions)
        return job

    def test_switched_off_tasks_and_words_added_to_them_pause_and_go_on_once_it_is_on_again(self):
        self.server.state_dir = self.fixture.root
        with patch('sessions.own.ClaudeBackend', test_server.FakeProcess), patch.dict(plugins.resolved):
            start_sessions.start(self.server, SimpleNamespace(computer_control_socket=None), self.fixture.db, 'hook')
            self.server.dispatcher.propose('claude', str(self.fixture.root), 'tidy up', 'tidy up')
            [card] = self.server.broker.pending()
            self.server.broker.decide(card['request_id'], card['generation'], 'allow')
            task = lambda: self.server.tasks.get(card['request_id'])
            self.wait(lambda: task()['state'] == 'running')
            job = self.job(self.a)
            stored = lambda: JobStore(self.server.memory).get(job['job_id'], private=True)
            for coding in (True, False):  # the coding sessions stay with it, or go with her tasks
                with self.subTest(coding_sessions=coding):
                    self.wait(lambda: task()['session_id'] and stored()['run_id'] in self.sessions)
                    manager, ident = self.server.sessions, task()['session_id']
                    session = manager.sessions[ident]
                    self.wait(lambda: session.backend and session.backend.sent)
                    backend, sent = session.backend, len(session.backend.sent)
                    self.assertEqual(manager.pass_on(ident, 'make it blue'), 'noted')
                    self.c.jobs.store.add(job['job_id'], stored()['run_id'], 'make it blue', '')
                    plugins.resolved.update(personal_agent=False, coding_sessions=coding)
                    self.server.on_switch['personal_agent'](False)
                    self.wait(lambda: stored()['state'] == task()['state'] == 'interrupted')
                    manager.turn_ended(session, 'completed', 'done', run=session.run)  # it ended before the stop reached it
                    self.assertEqual(manager.message(ident), 'plugin_off' if coding else 'closed')
                    self.assertEqual((len(backend.sent), task()['state']), (sent, 'interrupted'))
                    plugins.resolved.update(personal_agent=True)
                    self.server.on_switch['personal_agent'](True)
                    self.wait(lambda: stored()['state'] == task()['state'] == 'running')
                    session = self.server.sessions.sessions[ident]
                    self.wait(lambda: session.backend and session.backend.sent[-1:] == ['make it blue\n继续'])
                    self.assertEqual([word['unread'] for word in stored()['payload']['added']], [False] * (1 if coding else 2))
            self.server.sessions.close(0)

    def test_a_job_that_ends_as_tasks_are_switched_off_takes_up_a_word_it_has_not_read_once_they_are_on_again(self):
        for step in ('close', 'cancel_all'):  # before its worker is told to stop, and after
            with self.subTest(step):
                self.release.clear()
                job, jobs = self.job(self.a), self.c.jobs
                stored = lambda: JobStore(self.server.memory).get(job['job_id'], private=True)
                jobs.store.add(job['job_id'], job['run_id'], 'make it blue', '')
                go_on, told = getattr(jobs, step), threading.Event()

                def tells(event):
                    try: return self.c.job_runner._job_event(event)
                    finally: told.set()

                def ends_first(reason):
                    told.clear(); self.release.set()
                    self.wait(lambda: stored()['state'] == 'succeeded')
                    if step == 'close':
                        self.assertTrue(told.wait(3)); go_on(reason)
                with patch.object(jobs, 'emit', tells), patch.object(jobs, step, ends_first):
                    self.c.take_jobs(False)
                self.assertEqual((stored()['state'], stored()['run_id']), ('succeeded', job['run_id']))
                self.c.take_jobs(True)
                self.wait(lambda: stored()['run_id'] != job['run_id'] and stored()['state'] == 'succeeded')
                self.assertIn('make it blue', self.sessions[stored()['run_id']].calls[0]['prompt'])

    def coding_work(self, process=test_server.FakeProcess, coding=True):
        """Her tasks with coding sessions that only record what they are sent; the user lets them change files in the folder given back."""
        for patched in (patch('sessions.own.ClaudeBackend', process),
                        patch.dict(plugins.resolved, personal_agent=True, coding_sessions=coding)):
            patched.start(); self.addCleanup(patched.stop)
        self.server.state_dir = self.fixture.root
        start_sessions.start(self.server, SimpleNamespace(computer_control_socket=None), self.fixture.db, 'hook')
        self.addCleanup(lambda: self.server.sessions and self.server.sessions.close(0))
        folder = self.fixture.root.resolve() / 'project'; folder.mkdir()
        return str(folder), self.c.workspace.allow_folder(str(folder), 'workspace_write')['scope_id']

    def switch(self, on, coding=True):
        plugins.resolved.update(personal_agent=on, coding_sessions=coding)
        self.server.on_switch['personal_agent'](on)

    def tool(self, name, said='tidy up', run='chat-run', **args):
        turn = OrchestrationTurn(self.c, said, self.c.settings.snapshot(), self.server.character, None, run)
        turn.open(lambda: True)
        return turn.call(name, args)

    def coding_session(self, folder):
        """(the work's id, the session that does it) once it was sent its assignment."""
        ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude', changes_files=True)['work_id']
        def begun():
            session = self.server.sessions.sessions.get(self.server.tasks.get(ident)['session_id'])
            return session and session.backend and session.backend.sent and session
        return ident, until(self, begun, 3)

    def stopped(self, session):
        """The CLI ends the turn it was told to stop."""
        self.assertEqual(session.backend.interrupted, 1)
        self.server.sessions.turn_ended(session, 'interrupted', None, run=session.run)

    def test_a_job_goes_on_with_an_added_word_while_a_cancel_holds_the_turn_lock(self):
        job, store = self.job(self.a), self.c.jobs.store
        store.add(job['job_id'], job['run_id'], 'make it blue', '')
        with self.server._turn_lock:  # a cancel then waits for the jobs' lock, which the one that ends holds
            self.release.set()
            self.wait(lambda: store.get(job['job_id'])['run_id'] != job['run_id'])

    def test_work_the_user_allowed_as_tasks_were_switched_off_does_not_start_and_they_hear_it(self):
        for coding in (True, False):
            with self.subTest(coding_sessions=coding):
                if coding: self.coding_work()
                else: self.switch(True, False)
                told, started, go = [], threading.Event(), threading.Event()
                decided = self.server.dispatcher._decided
                def held(*args): decided(*args); started.set(); go.wait(5)
                announce = lambda said: told.append(said['kind'])  # noqa: E731
                with patch.object(self.server.dispatcher, '_decided', held), patch.object(self.server.dispatcher.sessions, 'announce', announce):
                    ident = self.server.dispatcher.propose('claude', str(self.fixture.root), 'tidy up', 'tidy up')
                    [card] = self.server.broker.pending()
                    self.server.broker.decide(card['request_id'], card['generation'], 'allow', mode='workspace_write')
                    self.assertTrue(started.wait(5))
                    self.switch(False, coding); go.set()
                    self.wait(lambda: told)
                self.assertEqual((told, self.server.tasks.get(ident)['state']), (['dispatch_failed'], 'cancelled'))
                self.assertEqual([own for own in self.server.sessions.sessions.values() if own.backend] if coding else self.server.sessions,
                                 [] if coding else None)

    def test_nothing_begins_while_tasks_are_being_switched_off(self):
        folder, _ = self.coding_work()
        other = self.fixture.root.resolve() / 'other'; other.mkdir()
        stopping, go, cancel_all = threading.Event(), threading.Event(), self.c.jobs.cancel_all
        def held(reason): stopping.set(); go.wait(5); cancel_all(reason)
        with patch.object(self.c.jobs, 'cancel_all', held):
            off = threading.Thread(target=self.switch, args=(False,)); off.start()
            self.assertTrue(stopping.wait(5))
            answers = [self.tool('work_start', title='x', instruction='x', **where) for where in (
                {'folder': folder, 'engine': 'claude'}, {'folder': str(other), 'engine': 'claude'}, {})]
            go.set(); off.join(5)
        self.assertEqual(answers, [{'error': {'code': 'plugin_off'}}] * 3)
        self.assertEqual((self.server.broker.pending(), self.server.sessions.sessions, JobStore(self.server.memory).list()), ([], {}, []))

    def test_switching_on_waits_for_no_session_and_one_stopped_before_it_was_sent_its_work_gets_it_then(self):
        starting, go = threading.Event(), threading.Event()
        self.addCleanup(go.set)
        class Slow(test_server.FakeProcess):
            def __init__(self, manager, session): starting.set(); go.wait(5); super().__init__(manager, session)
        folder, _ = self.coding_work(Slow)
        ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude')['work_id']
        self.assertTrue(starting.wait(5))
        [session] = self.server.sessions.sessions.values()
        self.switch(False); go.set()
        self.wait(lambda: not session.busy)
        go.clear(); starting.clear()
        on = threading.Thread(target=self.switch, args=(True,), daemon=True); on.start()
        self.assertTrue(starting.wait(5)); on.join(2)
        self.assertFalse(on.is_alive(), 'the switch waits for the session to start')
        go.set()
        self.wait(lambda: session.backend and session.backend.sent)
        self.assertEqual((session.backend.sent, self.server.tasks.get(ident)['state']), (['tidy up'], 'running'))

    def test_a_session_goes_on_only_where_the_user_still_lets_it_work(self):
        folder, scope = self.coding_work()
        ident, session = self.coding_session(folder)
        self.switch(False); self.stopped(session)
        self.c.workspace.revoke_scope(scope)
        for thread in self.started(lambda: self.switch(True)): thread.join(5)
        refused = self.tool('work_manage', 'delete the old files', action='send', work_id=ident)
        self.assertEqual((session.backend.sent, refused, self.server.tasks.get(ident)['state']),
                         (['tidy up'], {'error': {'code': 'scope_revoked'}}, 'interrupted'))
        self.c.workspace.allow_folder(folder, 'workspace_write')
        for thread in self.started(lambda: [self.switch(on) for on in (False, True)]): thread.join(5)
        self.assertEqual(session.backend.sent, ['tidy up'], 'refused work goes on by itself at a later switch')
        self.assertEqual(self.server.tasks.get(ident)['result'], {'reason': 'scope_revoked'})
        self.c.workspace.allow_folder(folder, 'read_only')
        self.assertEqual(self.tool('work_manage', 'go on', action='send', work_id=ident), refused)
        self.c.workspace.allow_folder(folder, 'workspace_write')
        self.assertEqual(self.tool('work_manage', 'go on', action='send', work_id=ident)['state'], 'running')
        self.assertEqual(session.backend.sent, ['tidy up', 'go on'])

    def test_work_allowed_before_grants_were_noted_with_the_yes_still_takes_the_users_words(self):
        folder, scope = self.coding_work()
        ident, session = self.coding_session(folder)
        self.server.sessions.turn_ended(session, 'completed', 'done', run=session.run)
        self.c.workspace.revoke_scope(scope)
        self.fixture.db.execute("UPDATE task_events SET attrs_json = json_remove(attrs_json, '$.once') WHERE task_id = ?", (ident,))
        self.assertEqual(self.server.sessions.message(session.session_id, 'and the tests?'), 'started')

    def started(self, call):
        """The threads call begins."""
        begun, start = [], threading.Thread.start
        def record(thread): begun.append(thread); start(thread)
        with patch.object(threading.Thread, 'start', record): call()
        return [thread for thread in begun if not thread.name.startswith('personal-job')]

    def test_taking_a_folder_back_stops_the_coding_session_at_work_in_it(self):
        folder, scope = self.coding_work()
        inside, beside = self.fixture.root.resolve() / 'project' / 'web', self.fixture.root.resolve() / 'projects'
        for path in (inside, beside): path.mkdir()
        self.c.workspace.allow_folder(str(beside), 'workspace_write')
        (ident, session), (other, unaffected) = self.coding_session(str(inside)), self.coding_session(str(beside))
        self.assertEqual(self.request('/agent/scopes/' + scope + '/revoke', {})[0], 200)
        self.stopped(session)
        self.assertEqual([self.server.tasks.get(work)['state'] for work in (ident, other)], ['interrupted', 'running'])
        self.assertEqual((unaffected.busy, unaffected.backend.interrupted), (True, 0))

    def test_a_word_for_a_coding_session_goes_with_what_the_user_deletes_also_while_tasks_are_off(self):
        folder, _ = self.coding_work()
        ident, session = self.coding_session(folder)
        def by_memory(run):
            self.c.store.begin(run, self.a, self.server.character, 0)
            self.c.store.finish(run, 'completed', dependencies=[{'source': 'memory', 'id': 'fact'}])
            return lambda: self.c.cancel('memory_deleted', fact_ids=['fact'])
        def said_in(conversation, run):
            self.server.history.record(turn_id=run, source='text', character_id=self.server.character, persona_revision=None, user_text='x',
                                       reply='y', state='completed', started_at=1, conversation_id=conversation)
        def by_conversation(run):
            topics = self.server.history.conversations
            topic = topics.create()['id']; said_in(topic, run)
            return lambda: topics.delete(topic, {'expected_version': topics.get(topic)['revision']}, runs=self.c.store)
        def by_clear(run):
            said_in(self.a, run)
            return self.server.clear_history
        for number, way in enumerate((by_memory, by_conversation, by_clear)):
            for off in (False, True):
                with self.subTest(way.__name__, off=off):
                    run = f'say-{number}-{off}'
                    delete = way(run)
                    self.assertIn('message', self.tool('work_manage', 'SECRET', run=run, action='send', work_id=ident))
                    if off:
                        session.backend.interrupted = 0; self.switch(False); self.stopped(session)
                    delete()
                    kept = [self.fixture.db.execute('SELECT * FROM ' + table).fetchall() for table in ('tasks', 'task_events')]
                    self.assertNotIn('SECRET', str([tuple(row) for rows in kept for row in rows]))
                    end = lambda: self.server.sessions.turn_ended(session, 'completed', 'done', run=session.run)  # noqa: E731
                    for thread in self.started(lambda: self.switch(True) if off else end()): thread.join(5)
                    self.tool('work_manage', 'go on', action='send', work_id=ident)
                    self.assertNotIn('SECRET', str(session.backend.sent))
                    self.assertTrue(session.busy)

    def test_a_job_that_ends_as_another_pauses_does_not_keep_that_one_from_going_on(self):
        jobs, cancel = [self.job(self.a), self.job(self.a)], self.c.jobs.cancel
        stored = lambda job: JobStore(self.server.memory).get(job['job_id'])  # noqa: E731
        def pauses(ident, *args, **options):
            paused = cancel(ident, *args, **options)
            if not self.release.is_set():
                self.release.set()
                [ends] = [job for job in jobs if job['job_id'] != ident]
                self.wait(lambda: stored(ends)['state'] == 'succeeded')
            return paused
        with patch.object(self.c.jobs, 'cancel', pauses):
            self.c.take_jobs(False)
        self.assertEqual(sorted(stored(job)['state'] for job in jobs), ['interrupted', 'succeeded'])
        self.c.take_jobs(True)
        self.wait(lambda: [stored(job)['state'] for job in jobs] == ['succeeded'] * 2)

    def test_a_session_still_stopping_when_tasks_are_on_again_goes_on_with_the_words_it_has_not_read(self):
        folder, _ = self.coding_work()
        ident, session = self.coding_session(folder)
        self.tool('work_manage', 'make it blue', action='send', work_id=ident)
        self.switch(False)
        for thread in self.started(lambda: self.switch(True)): thread.join(5)
        self.assertEqual(session.backend.sent, ['tidy up'])
        self.stopped(session)
        self.wait(lambda: len(session.backend.sent) == 2)
        self.assertEqual((session.backend.sent[1], self.server.tasks.get(ident)['state']), ('make it blue\n继续', 'running'))

    def foreground(self, ident='foreground', generation=7, scope_id=None):
        runtime, knowledge = self.c._ensure_runtime(), self.c.knowledge()
        worker = threading.Thread(target=lambda: runtime.run(run_id=ident, text='synthetic foreground',
            system_prompt='role', history=[], character_id='aster', generation=generation, conversation_id=self.a,
            scope_id=scope_id, knowledge=knowledge, offer=runtime.offer('actions', knowledge)))
        worker.start(); self.addCleanup(lambda: (self.release.set(), worker.join(3)))
        self.wait(lambda: ident in self.sessions)
        return runtime

    def waiting_question(self, ident='waiting-foreground'):
        self.c.store.begin(ident, self.server.history.conversations.active, self.server.character, 0)
        self.c.store.checkpoint(ident, None, {'task_id': None, 'goal': 'original-goal', 'scope_id': None, 'dependencies': []})
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            self.c.interactions.ask(ident, [{'id': 'q', 'question': ident + ' 用途？'}],
                valid=lambda: True, character_id=self.server.character)
        return next(card for card in self.c.interactions.list() if card['run_id'] == ident)

    def answered_while_busy(self, *cards):
        """The run she is busy with; cards are answered in this order meanwhile."""
        busy = self.server.say(Message('另一件事', reply_to={'kind': 'line', 'id': 'another'}))[1]  # words that answer none of her questions
        self.wait(lambda: busy['run_id'] in self.sessions)
        for card in cards:
            status, reply = self.request('/agent/interactions/' + card['request_id'] + '/answer',
                                         {'expected_version': card['revision'], 'answers': {'q': ['核查']}})
            self.assertEqual((status, reply), (202, {'state': 'answered'}))
        self.assertEqual(set(self.sessions), {busy['run_id']})
        return busy

    def test_answers_given_while_she_is_busy_go_on_by_themselves_once_each_in_the_order_they_were_asked(self):
        first, second = self.waiting_question('asked-first'), self.waiting_question('asked-second')
        self.answered_while_busy(second, first)
        self.release.set()
        self.wait(lambda: len(self.sessions) == 3 and not self.server._live_lines)
        time.sleep(.2)
        prompts = [call['prompt'] for call in [*self.sessions.values()][-1].calls[-2:]]
        self.assertEqual([[ident in prompt for ident in ('asked-first', 'asked-second')] for prompt in prompts],
                         [[True, False], [False, True]])
        self.assertEqual(self.c.interactions.list(), [])

    def test_an_answer_that_waits_does_not_cut_what_she_still_says_aloud(self):
        voice = self.server.speech = Mock(engine=SimpleNamespace(provider='gsv_api'), language='zh')
        self.addCleanup(setattr, self.server, 'speech', None)
        voice.busy.return_value, voice.receipt.return_value = True, (True, None)
        voice.clause_ref.return_value = {'utterance_id': 'u', 'clause_id': 'u.c0'}
        voice.utterance_of.return_value, voice.utterance.return_value, voice.was_cut.return_value = 'u', (), False
        self.answered_while_busy(self.waiting_question())
        self.release.set()
        self.wait(lambda: not self.server._live_lines)
        time.sleep(.2)
        self.assertEqual(len(self.sessions), 1)
        voice.busy.return_value = False
        self.server.playback('speech', 'ended', 0, 24000, None)
        self.wait(lambda: len(self.sessions) == 2 and not self.server._live_lines)

    def test_an_answer_agentd_ended_before_comes_back_as_its_question_after_the_restart(self):
        for state in ('waiting', 'being taken up'):
            with self.subTest(state):
                self.release.clear(); self.sessions.clear()
                card = self.waiting_question('asked-' + state)
                self.answered_while_busy(card)
                if state == 'being taken up': self.assertTrue(self.c.interactions.claim(card['request_id']))
                self.release.set()
                with patch.object(self.server, 'between_lines', return_value=False):
                    self.wait(lambda: not self.server._live_lines)
                restarted = CharacterAgentController(self.server, self.fixture.root, session_factory=self.factory)
                self.addCleanup(restarted.close)
                [row] = restarted.interactions.list()
                self.assertEqual((row['state'], row['answer']), ('pending', {'answers': {'q': ['核查']}, 'error': 'interrupted'}))
                time.sleep(.2)
                self.assertEqual(len(self.sessions), 1)
                restarted.interactions.dismiss(row['request_id'], row['revision'])

    def test_an_answer_that_waits_does_not_go_on_after_a_stop_or_a_dismissal(self):
        def dismiss(busy, card):
            now = self.c.interactions.get(card['request_id'])
            return self.request('/agent/interactions/' + card['request_id'] + '/dismiss', {'expected_version': now['revision']})
        ways = {'word': lambda busy, card: self.server.say(Message('停下')),
                'bubble': lambda busy, card: self.server.stop_turn('client_cancel', line_id=busy['line_id']),
                'chat': lambda busy, card: self.request('/conversations/' + card['conversation_id'] + '/cancel',
                                                        {'run_id': busy['run_id'], 'generation': busy['generation']}),
                'dismissal': dismiss}
        for name, end in ways.items():
            with self.subTest(name):
                self.release.clear(); self.sessions.clear()
                card = self.waiting_question('asked-' + name)
                busy = self.answered_while_busy(card)
                self.assertIn((got := end(busy, card))[0], (200, 202, 'cancelled'), got)
                self.release.set()
                self.wait(lambda: not self.server._live_lines)
                time.sleep(.2)
                self.assertEqual(set(self.sessions), {busy['run_id']})
                self.assertEqual(self.c.interactions.list(), [])

    def test_an_answered_question_and_a_message_that_wait_for_a_switch_both_end_and_a_stop_is_answered(self):
        card, answers = self.waiting_question(), []
        self.server._switching = 1
        def run(name, call):
            thread = threading.Thread(target=lambda: answers.append((name, call())), daemon=True); thread.start()
            return thread
        waiting = [run('message', lambda: self.server.say(Message('你好'))[0]), run('card', lambda: self.request(
            f"/agent/interactions/{card['request_id']}/answer", {'expected_version': card['revision'], 'answers': {'q': ['answer']}})[0])]
        self.wait(lambda: len(self.server._switched._waiters) == 2)
        stopped = run('stop', lambda: self.server.cancel_turn('client_cancel')[0]); stopped.join(2)
        self.assertEqual(answers, [('stop', 'cancelled')])
        with self.server._switched:
            self.server.character = 'birch'; self.server._switching = 0; self.server._switched.notify_all()
        for thread in waiting: thread.join(5)
        self.assertEqual([thread.is_alive() for thread in waiting], [False, False])
        self.assertEqual(dict(answers), {'stop': 'cancelled', 'message': 409, 'card': 409})
        self.assertEqual(self.c.interactions.get(card['request_id'])['state'], 'pending')
        self.assertFalse([run for run in self.sessions if run != card['run_id']], "the new character does not answer the old one's card")

    def her_voice(self):
        """She is still heard after her run."""
        voice = self.server.speech = Mock(engine=SimpleNamespace(provider='gsv_api'), language='zh')
        self.addCleanup(setattr, self.server, 'speech', None)
        self.server.muted = True  # what goes on after it has no use for this voice
        voice.busy.return_value, voice.receipt.return_value = True, (True, None)
        voice.clause_ref.return_value, voice.utterance.return_value = None, ()
        voice.utterance_of.return_value, voice.heard_utterance.return_value = 'u', ''
        voice.turn_of.return_value, voice.was_cut.return_value = 'announce-x', False
        voice.cancel.return_value = None
        return voice

    def test_a_question_she_cannot_go_on_with_comes_back_with_its_answer_and_waits_for_the_user_alone(self):
        public = self.c.engine.public
        def signed_out(*args, **kwargs):
            value = public(*args, **kwargs)
            chat = {**value['routes']['chat'], 'ready': False, 'error': 'native_login_required'}
            return {**value, 'ready': False, 'error': chat['error'], 'routes': {**value['routes'], 'chat': chat}}
        def unread(*args, **kwargs):
            raise OSError(13, 'settings')
        for name, why, fails in (('signed out', 'native_login_required', signed_out), ('unread', 'internal_error', unread)):
            with self.subTest(name):
                self.release.clear(); self.sessions.clear()
                card = self.waiting_question('asked-' + name)
                self.answered_while_busy(card)
                with patch.object(self.c.engine, 'public', fails):
                    self.release.set()
                    self.wait(lambda: self.c.interactions.get(card['request_id'])['state'] == 'pending')
                [row] = self.request('/agent/interactions', None, 'GET')[1]['requests']
                self.assertEqual(row['answer'], {'answers': {'q': ['核查']}, 'error': why})
                self.release.clear()
                line = self.server.say(Message('先说别的'))[1]
                self.wait(lambda: line['run_id'] in self.sessions)
                self.server.stop_turn('client_cancel', line_id=line['line_id'])
                self.release.set()
                self.wait(lambda: not self.server._live_lines)
                time.sleep(.2)
                self.assertEqual((len(self.sessions), self.c.interactions.list()), (2, [row]))
                self.assertEqual(self.request('/agent/interactions/' + row['request_id'] + '/answer',
                                              {'expected_version': row['revision'], 'answers': row['answer']['answers']})[0], 202)
                self.wait(lambda: len(self.sessions) == 3 and not self.server._live_lines)
                self.assertEqual(self.c.interactions.list(), [])

    def test_a_stop_in_the_chat_after_her_run_takes_the_waiting_answer_with_her_voice(self):
        voice, card = self.her_voice(), self.waiting_question()
        busy = self.answered_while_busy(card)
        self.release.set()
        self.wait(lambda: not self.server._live_lines)
        self.server._voiced = (busy['run_id'], 'u', None)
        self.assertEqual(self.request('/conversations/' + card['conversation_id'] + '/cancel',
                                      {'run_id': busy['run_id'], 'generation': busy['generation']})[0], 202)
        voice.busy.return_value = False
        time.sleep(.2)
        self.assertEqual((len(self.sessions), self.c.interactions.list()), (1, []))

    def test_a_stop_leaves_the_answer_a_job_is_about_to_take_up(self):
        job = self.job(self.a)
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            self.c.interactions.ask(job['run_id'], [{'id': 'q', 'question': '用途？'}], valid=lambda: True,
                                    character_id=self.server.character, job_id=job['job_id'])
        [card] = self.c.interactions.list()
        self.c.interactions.record(card['request_id'], card['revision'], {'q': ['核查']})
        self.server.stop_turn('client_cancel')
        self.assertEqual(self.c.interactions.get(card['request_id'])['state'], 'answered')

    def test_an_answer_does_not_cut_off_a_line_she_has_only_begun_to_prepare(self):
        card, prepare = self.waiting_question(), self.c._prepare
        begun, go = threading.Event(), threading.Event()
        self.addCleanup(go.set)
        def slow(*args, **kwargs):
            begun.set(); go.wait(3)
            return prepare(*args, **kwargs)
        self.release.set()
        with patch.object(self.c, '_prepare', slow):
            line = self.server.say(Message('帮我查天气', reply_to={'kind': 'line', 'id': 'another'}))[1]
            self.assertTrue(begun.wait(2))
            self.c.answer(card['request_id'], card['revision'], {'q': ['核查']})
            go.set()
            self.wait(lambda: len(self.sessions) == 2 and not self.server._live_lines)
        self.assertEqual(list(self.sessions)[0], line['run_id'])

    def test_a_question_comes_back_when_the_line_that_took_its_answer_ends_before_she_begins_and_a_stop_takes_it(self):
        prepare = self.c._prepare
        ways = {'typed': lambda: self.server.say(Message('先说别的')), 'spoken': lambda: self.server.cancel_turn(self.server._keeping('barge_in')),
                'agentd ends': None, 'stop': lambda: self.server.stop_turn('client_cancel')}
        for name, end in ways.items():
            with self.subTest(name):
                self.release.set()
                card, begun, go = self.waiting_question('asked-' + name), threading.Event(), threading.Event()
                self.addCleanup(go.set)
                def slow(*args, **kwargs):
                    begun.set(); go.wait(3)
                    return prepare(*args, **kwargs)
                with patch.object(self.c, '_prepare', slow):
                    self.c.answer(card['request_id'], card['revision'], {'q': ['核查']})
                    self.assertTrue(begun.wait(2))
                    if name == 'agentd ends':
                        from character_agent.services.interactions import InteractionService
                        InteractionService(self.c.store)  # what the next start does with the rows
                    else: end()
                    rows = self.c.interactions.list() if name == 'agentd ends' else None
                    go.set()
                    self.wait(lambda: not self.server._live_lines)
                rows = rows or self.c.interactions.list()
                self.assertEqual([(row['state'], row['answer']) for row in rows],
                                 [] if name == 'stop' else [('pending', {'answers': {'q': ['核查']}, 'error': 'interrupted'})])
                for row in self.c.interactions.list(): self.c.interactions.dismiss(row['request_id'], row['revision'])

    def test_an_answer_she_began_on_does_not_come_back_when_she_fails(self):
        card = self.waiting_question()
        def factory(definitions):
            def work(session, prompt, options):
                for event in chat(session, prompt, options):
                    if event['type'] == 'result': raise RuntimeError('network')
                    yield event
            return FakeSession(work)
        self.c.engine.session_factory_override = factory
        _, sent = self.c.answer(card['request_id'], card['revision'], {'q': ['核查']})
        self.wait(lambda: not self.server._live_lines)
        run = self.c.store.get(sent['run_id'])
        self.assertEqual((run['state'], self.c.interactions.list()), ('failed', []))

    def test_a_question_whose_answer_fails_before_she_begins_comes_back_also_after_days(self):
        card = self.waiting_question()
        self.c.interactions.db.execute('UPDATE character_interactions SET created_at=created_at-3*86400')
        def broken(definitions):
            def work(session, prompt, options):
                self.c.interactions.list()  # a page reads them again meanwhile
                raise RuntimeError('network')
            return FakeSession(work)
        self.c.engine.session_factory_override = broken
        self.c.answer(card['request_id'], card['revision'], {'q': ['核查']})
        self.wait(lambda: self.c.interactions.get(card['request_id'])['state'] == 'pending' and not self.server._live_lines)
        [row] = self.c.interactions.list()
        self.assertEqual(row['answer']['answers'], {'q': ['核查']})
        self.assertRegex(row['answer']['error'], r'^\w+$')
        self.c.engine.session_factory_override = self.factory
        self.c.restart_lines(); self.release.set()
        self.c.answer(row['request_id'], row['revision'], row['answer']['answers'])
        self.wait(lambda: len(self.sessions) == 1 and not self.server._live_lines)
        self.assertEqual(self.c.interactions.list(), [])

    def test_a_change_of_topics_takes_away_only_the_answers_of_a_deleted_one(self):
        topics = self.server.history.conversations
        def change(ident, activate=False):
            path, version = '/conversations/' + ident, {'expected_version': topics.get(ident)['revision']}
            self.assertEqual(self.request(path + '/activate' if activate else path, version, 'POST' if activate else 'DELETE')[0], 200)
        for name in ('another opened', 'another deleted', 'its own deleted'):
            with self.subTest(name):
                self.release.clear(); self.sessions.clear()
                other, own = topics.active, topics.create()['id']  # a new topic is the open one
                voice, card = self.her_voice(), self.waiting_question('asked-' + name)
                voice.busy.return_value = False
                self.answered_while_busy(card)
                voice.busy.return_value = True
                self.release.set()
                self.wait(lambda: not self.server._live_lines)
                change(own if name == 'its own deleted' else other, name == 'another opened')
                voice.busy.return_value = False
                self.server.playback('speech', 'ended', 0, 24000, None)
                if name == 'another opened':
                    self.wait(lambda: (self.c.interactions.get(card['request_id'])['answer'] or {}).get('error') == 'conversation_not_active')
                    change(own, True)
                    [row] = self.c.interactions.list()
                    self.c.answer(row['request_id'], row['revision'], row['answer']['answers'])
                if name == 'its own deleted':
                    time.sleep(.2)
                self.wait(lambda: len(self.sessions) == (1 if name == 'its own deleted' else 2) and not self.server._live_lines)
                self.assertEqual(self.c.interactions.list(), [])

    def test_a_question_of_another_character_says_so_whichever_topic_is_open(self):
        card = self.waiting_question()
        self.server.history.conversations.create()
        self.server.character = 'birch'
        self.request('/agent/interactions/' + card['request_id'] + '/answer', {'expected_version': card['revision'], 'answers': {'q': ['核查']}})
        self.assertEqual(self.c.interactions.get(card['request_id'])['answer']['error'], 'interaction_character_changed')

    def test_an_answer_waits_for_the_end_of_a_screen_collaboration_or_a_dance(self):
        for name in ('collaboration', 'dance'):
            with self.subTest(name):
                self.release.clear(); self.sessions.clear()
                self.answered_while_busy(self.waiting_question('asked-' + name))
                on = [True]
                target = (self.server.live, 'active') if name == 'collaboration' else (self.server.spatial, 'dancing')
                with patch.object(*target, side_effect=lambda: on[0]), patch.object(self.server.guide, 'clear') as clear:
                    self.release.set()
                    self.wait(lambda: not self.server._live_lines)
                    time.sleep(.2)
                    self.assertEqual(len(self.sessions), 1)
                    clear.assert_not_called()
                    on[0] = False
                    if name == 'collaboration':
                        self.server.live._announced = None
                        self.server.live._announce()
                    else:
                        CharacterMixin._behavior_user_play(SimpleNamespace(server=self.server, _no_content=lambda: None), {'playing': False})
                    self.wait(lambda: len(self.sessions) == 2 and not self.server._live_lines)

    def test_a_stop_of_her_voice_after_her_run_takes_the_waiting_answer_and_a_cut_of_agentd_s_does_not(self):
        for by_user in (True, False):
            with self.subTest(by_user=by_user):
                self.release.clear(); self.sessions.clear()
                voice, card = self.her_voice(), self.waiting_question('asked-' + str(by_user))
                self.answered_while_busy(card)
                self.release.set()
                self.wait(lambda: not self.server._live_lines)
                voice.busy.return_value, voice.was_cut.return_value = False, not by_user
                self.server.playback('speech', 'interrupted', 0, 24000, 'client_cancel')
                if by_user:  # the renderer's own word for a stop pressed there; agentd's cut has none
                    voice.cancel_speech.return_value = 'ended'
                    SpeechMixin._speech_cancel(SimpleNamespace(server=self.server, json=lambda *reply: None),
                                               {'speech_id': 'speech', 'reason': 'client_cancel'})
                time.sleep(.2)
                self.wait(lambda: len(self.sessions) == (1 if by_user else 2) and not self.server._live_lines)
                self.assertEqual(self.c.interactions.list(), [])

    def test_the_words_after_push_to_talk_come_before_an_answer_that_waits(self):
        voice = self.her_voice()
        self.answered_while_busy(self.waiting_question())
        self.release.set()
        self.wait(lambda: not self.server._live_lines)
        voice.busy.return_value = False
        self.server.cancel_turn('barge_in')
        time.sleep(.02)
        said = self.server.say(Message('先帮我看看天气', source='voice'))[1]
        self.assertFalse(said['side'])
        self.wait(lambda: len(self.sessions) == 3 and not self.server._live_lines)
        self.assertEqual(list(self.sessions)[1], said['run_id'])

    def test_a_stop_of_her_question_ends_the_line_that_took_its_answer_before_it_begins(self):
        card = self.waiting_question()
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        run = Line.run
        def delayed(line, **asked):
            entered.set(); release.wait(3)
            return run(line, **asked)
        with patch.object(Line, 'run', delayed):
            self.c.answer(card['request_id'], card['revision'], {'q': ['answer']})
            self.assertTrue(entered.wait(2))
            self.assertEqual(self.c.cancel_run(card['run_id'], 0)[0], 202)
            release.set()
            self.wait(lambda: not self.server._live_lines)
        self.assertEqual((dict(self.sessions), self.c.interactions.list()), ({}, []))

    def test_a_resumed_ask_user_answer_reaches_the_harness_as_written(self):
        def factory(definitions):
            def work(session, prompt, options):
                self.sessions[options['run_id']] = session
                if 'ask-first' in prompt and 'Their answer' not in prompt:
                    yield from session.use(options, 'ask_user', {'questions': [{'id': 'q', 'question': 'which key?'}]})
                yield from chat(session, prompt, options)
            return FakeSession(work)
        self.c.engine.session_factory_override = factory
        first = self.c.submit_job('first', 'ask-first', 'ask-first')
        self.wait(lambda: bool(self.c.interactions.list()))
        self.wait(lambda: self.c.jobs.store.get(first['job_id'])['state'] == 'waiting_user')
        card = self.c.interactions.list()[0]
        self.assertEqual(self.request('/agent/interactions/' + card['request_id'] + '/answer',
            {'expected_version': card['revision'], 'answers': {'q': ['use sk-abcdefghijklmnopqrstuvwx']}})[0], 202)
        self.wait(lambda: self.c.jobs.store.get(first['job_id'])['state'] == 'succeeded')
        resumed = self.c.jobs.store.get(first['job_id'])
        self.assertIn(r'use sk-abcdefghijklmnopqrstuvwx\nTheir answer to your question: which key?', self.sessions[resumed['run_id']].calls[0]['prompt'])

    def test_a_stop_in_a_conversation_with_two_jobs_goes_to_the_newest_alone(self):
        with patch.object(self.c.jobs.store, 'claim', return_value=None):
            older, newest = self.job(self.a, running=False), self.job(self.a, running=False)
            self.assertEqual(self.c.cancel_conversation(self.a, older['run_id'], 0),
                             (409, {'error': 'run_changed', 'run_id': newest['run_id'], 'generation': 0}))
            self.assertEqual(self.c.cancel_conversation(self.a, newest['run_id'], 0)[0], 202)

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
        for path, ident in (('/agent/runs/native-run/cancel', 'native-run'),
                            ('/conversations/' + self.a + '/cancel', 'native-conversation')):
            self.foreground(ident)
            stopped, ended = threading.Event(), []

            def client(config, session_id, **_):
                def call(method, args, **_):
                    if method != 'desktop_status':
                        ended.append((session_id, method))
                        stopped.set()
                    return {}
                return SimpleNamespace(config=config, session_id=session_id, call=call)
            desktop = self.c.tools.desktop
            with patch('tool_gateway.desktop.ComputerControlClient', side_effect=client), \
                    patch.object(desktop, '_config', object), self.c.tools.session(ident), self.c.tools.session('other'):
                for run_id in (ident, 'other'):
                    self.assertEqual(desktop.call(run_id, 'desktop_status', {}), {})
                body = {'generation': 7}
                if path.startswith('/conversations/'): body['run_id'] = ident
                self.assertEqual(self.request(path, body)[0], 202)
                self.assertTrue(stopped.wait(1), 'owned desktop client was not cancelled')
                self.assertEqual(ended[0], ('character:' + ident, 'desktop_cancel'))
                self.assertEqual(desktop.call('other', 'desktop_status', {}), {})
                self.wait(lambda: not self.c.runtime.busy())

    def test_consent_revocation_still_stops_everything_and_deletes_cards(self):
        one = self.job(self.a); two = self.job(self.b)
        queued = self.job(self.a, running=False)
        runtime = self.foreground()
        for run in (one['run_id'], two['run_id'], 'foreground'):
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.c.interactions.ask(run, [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        self.server.consent.revoke(('window_text',)); self.server.sync_privacy()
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
        for run in (one['run_id'], two['run_id'], 'foreground'):
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                self.c.interactions.ask(run, [{'id': 'q', 'question': '用途？'}], valid=lambda: True, character_id='aster')
        self.c.observations = Mock()
        self.c.store.begin('kept', 'c', 'aster', 0)
        self.c.store.keep_detail('kept', {'user_input': 'words', 'proposals': []}, lambda: True)
        self.assertEqual(self.request('/agent/scopes/unknown-scope/revoke', {})[0], 400)
        self.assertEqual(self.c.jobs.store.get(two['job_id'])['state'], 'running')
        self.assertEqual(len(self.c.interactions.list()), 3)
        self.assertEqual(self.request('/agent/scopes/' + a + '/revoke', {})[0], 200)
        for job in (one, queued, paused):
            self.assertEqual(self.c.jobs.store.get(job['job_id'])['state'], 'cancelled')
        self.assertEqual(self.c.jobs.store.get(two['job_id'])['state'], 'running')
        self.assertEqual(sorted(r['run_id'] for r in self.c.interactions.list()), sorted([two['run_id'], 'foreground']))
        self.assertTrue(runtime.busy()); self.assertEqual(self.sessions['foreground'].interrupted, 0)
        self.c.observations.clear.assert_not_called()
        kept = self.c.store.detail('kept')
        self.assertEqual((kept['detail'], kept['redacted_reason']), (None, 'scope_revoked'))

    def test_a_run_under_way_stops_once_what_it_read_is_deleted_and_no_other(self):
        fact = self.server.memory.add('张三的工资', 'asserted_by_user')
        read, other = self.job(self.a), self.job(self.a)
        self.c._background_runtimes[read['run_id']][1].active.knowledge.call('knowledge_read', {'source': 'memory', 'id': fact})
        self.server.delete_facts({fact}, lambda: self.server.memory.delete(fact))
        states = lambda: [self.c.jobs.store.get(job['job_id'])['state'] for job in (read, other)]  # noqa: E731
        self.assertEqual(states(), ['interrupted', 'running'])
        runtime = self.foreground()
        with patch.object(self.server, '_last_delivered', SimpleNamespace(line_id='foreground', kinds={'view'})):
            self.server._context_changed('window_text')
            self.assertEqual((runtime.busy(), self.sessions['foreground'].interrupted), (True, 0))
            self.server._context_changed('view')
        self.wait(lambda: not runtime.busy())
        self.assertEqual((self.c.store.get('foreground')['state'], states()), ('interrupted', ['interrupted', 'running']))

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
        until(self, lambda: not self.server._live_lines, HANG)

    def handed_off(self, meanwhile=lambda: None):
        told = threading.Event()

        def work(session, prompt, options):
            if 'background_assignment' in prompt:
                told.wait(HANG)
                yield {'type': 'result', 'success': True, 'text': '资料整理好了，写在 notes.md。', 'usage': {}}
            elif '<event kind="work_report">' in prompt:
                yield from chat(session, prompt, options)
            else:
                yield from session.use(options, 'work_start', {'title': '整理资料', 'instruction': '只读整理已授权资料'})
                yield {'type': 'result', 'success': True, 'text': '好，我交给后台整理了。', 'usage': {}}
        self.script = work
        conversation = self.server.history.conversations.active
        body, _ = self.line('帮我在后台整理一下资料')
        meanwhile()
        told.set()
        [job] = until(self, lambda: [j for j in self.controller.jobs.store.list(private=True)
                                     if j['state'] not in ('queued', 'running')], 3)
        self.assertEqual(job['state'], 'succeeded')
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

    def test_a_job_that_wrote_a_file_is_done_and_told_as_done_with_nothing_left_for_the_user(self):
        def work(session, prompt, options):
            if 'background_assignment' in prompt:
                yield from session.use(options, 'artifact_write', {'path': 'notes.md', 'content': '资料'})
                yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
            else:
                yield from chat(session, prompt, options)
        self.script = work
        self.controller.submit_job('整理资料', '整理资料', '整理资料', self.scope_id())
        # The delivery is stored after the job's state.
        [task] = until(self, lambda: [t for t in self.controller.deliveries.tasks_page(limit=5)['tasks'] if t['delivery']], HANG)
        self.assertEqual((task['state'], [a['path'] for a in task['delivery']['artifacts']]), ('succeeded', ['notes.md']))
        self.assertEqual(self.server.tasks.get(task['task_id'])['state'], 'succeeded')
        self.server.stack_view.refresh()
        self.assertEqual([c['kind'] for c in self.server.stack_view.view()['cards']], ['delivery'])

    def test_a_told_job_is_not_told_again_after_a_restart(self):
        _, job = self.handed_off()
        self.server._tell_results(None)
        self.settled()
        self.server._reported_tasks.clear()  # a new process: the same store, nothing in memory
        with patch.object(self.server, 'claim_line', return_value=True) as claim:
            self.server._tell_results(None)
        claim.assert_not_called()

    def test_a_job_whose_conversation_was_cleared_meanwhile_starts_no_report(self):
        self.handed_off(self.server.clear_history)
        for _ in range(3):
            self.server._tell_results(None)
            self.settled()
        self.assertEqual([item['data'] for item in self.server.feed.since(0)
                          if item['event'] == 'line' and item['data']['line_id'].startswith('report-')], [])

    def test_work_handed_off_outside_a_chat_turn_is_told_in_the_open_conversation(self):
        def work(session, prompt, options):
            if 'background_assignment' in prompt: yield {'type': 'result', 'success': True, 'text': '订好了。', 'usage': {}}
            else: yield from chat(session, prompt, options)
        self.script = work
        self.line('昨晚没睡好')
        job = self.controller.submit_job('订会议室', '订会议室', '订会议室', words_only=True)
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'succeeded', HANG)
        self.server._tell_results(None)
        self.settled()
        prompts = [call['prompt'] for session in self.sessions for call in session.calls]
        [assignment] = [prompt for prompt in prompts if 'background_assignment' in prompt]
        self.assertNotIn('昨晚没睡好', assignment)
        [report] = [prompt for prompt in prompts if '<event kind="work_report">' in prompt]
        self.assertIn('订好了。', report)

    def test_the_next_version_of_a_told_job_is_told_too(self):
        _, job = self.handed_off()
        self.server._tell_results(None)
        self.settled()
        self.controller.job_runner.resume_job(job['job_id'], text='标题改成蓝色')
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'succeeded', HANG)
        self.server._tell_results(None)
        self.settled()
        again = self.controller.deliveries.produce(self.controller.jobs.store.get(job['job_id'])['run_id'])
        self.assertTrue(self.controller.deliveries.was_told(again['run_id']))

    def test_a_finished_job_is_said_with_proactive_speech_off(self):
        self.handed_off()
        self.server.speech = test_server.FakeRelay()
        self.server.gate.enabled = False
        self.server._tell_results(None)
        self.settled()
        self.assertEqual(len([call for call in self.server.speech.calls if call[0] == 'speak']), 1)
