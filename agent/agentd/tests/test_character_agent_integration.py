"""Product HTTP, role delivery and harness switching, using isolated domain state."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import itertools
import json
import os
import re
from pathlib import Path
import sys
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import support
from support import clock_tick, kill, link_dir, until, HANG, dev_character, model_services
from brain.egress import EgressPolicy
from brain.provider import Mouth
from character_agent import turn_context
from character_agent.harness.cli_transports import AcpConfig, ManagedAcpSession
from character_agent.harness.transport import join_reapers
from character_agent.integration import CharacterAgentController
from character_agent.services.interactions import question_text
from character_agent.services.jobs import JobStore
from character_agent.services.orchestration import OrchestrationTurn
from character_agent.services.settings import RuntimeSettings, engine_defaults
from character_agent.services import work_list
from character_agent.services.work import SENT
from components.index import Index
from api.character import CharacterMixin
from api.speech import SpeechMixin
from daemon import announce, start_sessions
from daemon.line import Line, Message
from infra import plugins
from infra.secrets import ModelError
from infra.store import open_activity
from models.usage import NO_LIMITS
from personal.history import PAGE_MAX, History
from personal.timed import Timed
from sessions.own import LOOK_ONLY
from traces.trace_store import TraceStore
import test_server
from runner_fixture import FIXTURES
from test_character_agent_runtime import FakeSession, chat
from test_sessions import fake_argv
from test_turn import relay_for


def history_rows(history):
    """Every history row as stored, oldest first."""
    return history.page(limit=PAGE_MAX)[0][::-1]


class IntegrationFixture(test_server.FeedServerCase):
    request = support.request
    lines_until_final = test_server.SayTest.lines_until_final

    def setUp(self):
        super().setUp()
        s = self.server
        self.root, self.db = s.state_dir, s.memory.db
        s.egress = EgressPolicy()
        model_services(s, self.root, self.db)
        s.mouth = Mouth(**dev_character())
        self.script = chat; self.sessions = []; self.definitions = []
        self.controller = s.character_agent = CharacterAgentController(s, self.root, session_factory=self.factory)
        self.controller.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': [], 'scanned_at': 0})
        self.controller.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.inputs = self.root / 'inputs'; self.inputs.mkdir(); (self.inputs / 'info.md').write_text('A quiet place.', encoding='utf-8')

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

    def delete_topic(self, ident):
        until(self, lambda: not self.server._live_lines, HANG)
        version = {'expected_version': self.server.history.conversations.get(ident)['revision']}
        self.assertEqual(self.request('DELETE', '/conversations/' + ident, version), (200, {'deleted': True}))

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
    def held(self):
        """[(prompts)] of each session that ran, in the order they began."""
        return [[call['prompt'] for call in session.calls] for session in self.sessions if session.calls]

    def test_what_is_said_after_a_stop_goes_on_in_the_session_that_was_stopped_also_while_it_winds_down(self):
        activity = open_activity(self.root / 'activity.sqlite')
        self.addCleanup(activity.close)
        trace = self.server.trace = TraceStore(activity, 1)
        self.line('先看看资料')
        begun, ends = threading.Event(), threading.Event()
        def stopped(session, prompt, options):
            yield {'type': 'text_delta', 'text': '我看看'}
            begun.set()
            until(self, options['cancelled'], HANG)
            ends.wait(HANG)
            yield {'type': 'result', 'success': False, 'subtype': 'cancelled'}
        self.script = stopped
        self.server.say(Message('接着做'))
        self.assertTrue(begun.wait(HANG))
        self.assertEqual(self.server.cancel_turn('client_cancel')[0], 'cancelled')
        self.script = chat
        status, said = self.server.say(Message('换个做法'))
        self.assertEqual((status, said['side']), (202, False))
        ends.set()
        until(self, lambda: not self.server._live_lines, HANG)
        [prompts] = self.held()
        self.assertEqual(len(prompts), 3)
        self.assertIn('换个做法', prompts[2])
        [cut] = [turn for turn in trace.turns() if turn['result'] == 'interrupted']
        self.assertIsNone(cut['error_code'], 'stopping a working model must not report a provider failure')
        self.assertEqual([e['status'] for e in trace.turn(cut['trace_id'])['events'] if e['kind'] == 'model.finished'], ['cancelled'])

    def test_a_followup_just_after_final_does_not_repeat_the_answered_request(self):
        # A provider can give the whole reply at once. Hold the old line open after the page sees it.
        self.script = lambda *_: iter([{'type': 'result', 'success': True, 'text': '写好了'}])
        deliver, release = Line.deliver, threading.Event()
        def wind_down(line, *args, **kwargs):
            deliver(line, *args, **kwargs)
            release.wait(HANG)
        try:
            with patch.object(Line, 'deliver', wind_down):
                self.line('写一封邀请信')
            self.line('几点开会')
        finally:
            release.set()
        until(self, lambda: not self.server._live_lines, HANG)
        [[first, followup]] = self.held()
        self.assertIn('写一封邀请信', first)
        self.assertIn('几点开会', followup)
        self.assertNotIn('写一封邀请信', followup)

    def test_what_is_said_after_a_reply_cut_while_it_was_spoken_goes_on_in_the_session_that_wrote_it(self):
        tts, speech = relay_for(self, segments=2)
        speech.on_event = self.server.on_speech_event
        self.server.speech, self.server.speech_readers = speech, 1
        self.line('先看看资料')
        until(self, lambda: tts.bodies and not self.server._live_lines, HANG)
        played = {'speech_id': tts.bodies[0][1]['speech_id'], 'clause_id': None, 'rate': 48000}
        self.request('POST', '/speech/playback', {**played, 'state': 'started', 'sample': 0})
        self.request('POST', '/turn/cancel', {'reason': 'barge_in'})
        self.request('POST', '/speech/playback', {**played, 'state': 'interrupted', 'sample': 40000, 'reason': 'C3_stop_speech'})
        self.assertEqual(history_rows(self.server.history)[-1]['state'], 'interrupted')
        self.line('接着做')
        self.assertEqual([len(prompts) for prompts in self.held()], [2])

    def test_what_is_said_after_a_side_question_goes_on_in_the_session_that_did_the_work_and_is_told_it(self):
        self.streaming_answer()
        worked, write = self.foreground, self.script
        def script(session, prompt, options):
            if session is worked and '写一篇长文' not in prompt:  # the question, passed on to it
                return iter([{'type': 'result', 'success': True, 'text': ''}])
            return (write if session is worked else chat)(session, prompt, options)
        self.script = script
        self.assertTrue(self.request('POST', '/say', {'text': '今天几号'})[1]['side'])
        self.release.set()
        until(self, lambda: not self.server._live_lines, HANG)
        self.script = chat
        self.line('把第二段改短')
        self.assertIn('把第二段改短', worked.calls[-1]['prompt'])
        self.assertIn('"user": "今天几号"', worked.calls[-1]['prompt'])

    def test_a_file_taken_back_ends_the_session_that_read_it_also_after_later_turns(self):
        scope = self.scope_id()
        self.line('看看这份资料', scope_id=scope)
        self.line('第二部分再细说')
        self.assertEqual([len(prompts) for prompts in self.held()], [2])
        self.assertEqual(self.request('POST', '/agent/scopes/' + scope + '/revoke', {})[0], 200)
        self.line('那先这样')
        self.assertEqual([len(prompts) for prompts in self.held()], [2, 1])

    def test_a_turn_taken_back_ends_the_session_that_was_given_it_as_history_also_after_a_stop(self):
        said, _ = self.line('PRIVATE WORDS')
        self.sessions[-1].running = False  # its engine ended after a while without a message
        begun = threading.Event()
        def stopped(session, prompt, options):
            begun.set()
            until(self, options['cancelled'], HANG)
            yield {'type': 'result', 'success': False, 'subtype': 'cancelled'}
        self.script = stopped
        self.server.say(Message('接着做'))
        self.assertTrue(begun.wait(HANG))
        self.server.cancel_turn('client_cancel')
        until(self, lambda: not self.server._live_lines, HANG)
        self.assertIn('PRIVATE WORDS', str(self.sessions[-1].calls[0]['history']))
        self.script = chat
        fact, _ = self.read_fact()  # what those words told her, which no session has read
        self.server.memory.record_uses([(fact, 1)], said['line_id'], 'mentioned')
        self.take_back(fact)
        self.line('那先这样')
        self.assertEqual([len(prompts) for prompts in self.held()], [1, 1, 1])
        self.assertNotIn('PRIVATE WORDS', str(self.sessions[-1].calls))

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
        self.server.history.retract(turns()[0]['turn_id'])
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
        self.assertEqual({work['title'] for work in self.request('GET', '/work')[1]['work']}, {job['title'], '整理资料，登录用 密码：[已遮蔽:密钥]'})
        for db, table in ((self.db, 'facts'), (trace.db, 'trace_events')):
            with self.subTest(table):
                rows = str([tuple(row) for row in db.execute('SELECT * FROM ' + table)])
                self.assertNotIn(secret, rows)
                self.assertIn('[已遮蔽:密钥]', rows)

    def test_a_memory_stays_without_the_words_it_was_taken_from_when_their_turn_is_deleted(self):
        def script(session, prompt, options):
            options['tool_handler']('memory_propose', {'operation': 'add', 'kind': 'name', 'scope': 'shared', 'text': said[-1], 'evidence_quote': '叫我' + said[-1]})
            yield from chat(session, prompt, options)
        said, history = [], self.server.history
        for way in ('conversation', 'turn'):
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
                    self.delete_topic(ident)
                else:
                    history.retract(history_rows(history)[-1]['turn_id'])
                self.assertEqual((kept()['text'], len(kept()['evidence'][1])), (said[-1], len('quote:2026-12-24:')))
                self.assertNotIn('叫我', json.dumps(self.db.execute('SELECT evidence FROM facts').fetchall(), ensure_ascii=False))

    def test_a_reply_names_the_memories_it_repeats_or_looked_up_and_none_only_in_the_instructions(self):
        tea, _, piano = (self.server.memory.add(text, 'asserted_by_user') for text in ('每天早上喝绿茶', '在写一个编译器', '周末学弹钢琴'))
        def script(session, prompt, options):
            if '绿茶' not in prompt:
                options['tool_handler']('knowledge_read', {'source': 'memory', 'id': piano})
            yield {'type': 'result', 'success': True, 'text': '你每天早上喝绿茶呀' if '绿茶' in prompt else '好'}
        self.script = script
        trace = self.server.trace = TraceStore(open_activity(self.root / 'activity.sqlite'), 1)
        self.addCleanup(trace.db.close)
        told = [self.line('我是不是爱喝绿茶')[0]['line_id'] for _ in range(6)]
        looked = self.line('我周末干什么')[0]['line_id']
        until(self, lambda: not self.server._live_lines)
        named = lambda: {turn['turn_id']: [fact['id'] for fact in turn.get('used', ())]  # noqa: E731
                         for turn in self.request('GET', f'/conversations/{self.server.history.conversations.active}/turns')[1]['turns']}
        self.assertEqual(named(), {**{line_id: [tea] for line_id in told}, looked: [piano]})
        [row] = self.request('GET', f'/trace/turns?turn_id={looked}')[1]['turns']
        self.assertEqual(self.request('GET', f"/trace/turns/{row['trace_id']}")[1]['used'], [{'id': piano, 'text': '周末学弹钢琴'}])
        self.assertEqual(self.request('DELETE', f'/memory/facts/{tea}?expected_version=1')[0], 200)
        self.assertEqual(named(), {**{line_id: [] for line_id in told}, looked: [piano]})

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
                self.line('再口语一点')
                until(self, lambda: not self.server._live_lines)
                history = str(self.sessions[-1].calls[-1]['history'])
                self.assertIn(masked, history)
                self.assertNotIn('sk-abcdefghijklmnopqrstuvwx', str(self.sessions[-1].calls))

    def test_text_dropped_on_her_is_answered_while_screen_reading_is_off(self):
        with patch.dict(plugins.resolved, screen_reading=False):
            self.line('解释这段文字', quote={'text': '会议改到周四', 'app': None, 'dropped': True})
        self.assertIn('会议改到周四', self.sessions[-1].calls[-1]['prompt'])

    def test_startup_discards_what_an_unclean_exit_left_and_nothing_else(self):
        runner = self.root / 'character-agent' / 'runner'
        logs = runner / 'codex' / 'logs'
        left = [logs / 'logs_2.sqlite', runner / 'codex/isolated-state-v1/sqlite/state_5.sqlite',
                runner / 'acp/sessions/1/session.jsonl',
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

    def test_with_only_the_default_plugins_a_memory_the_user_asks_to_forget_goes_at_once(self):
        ident = self.server.memory.add('报告先给结论', 'asserted_by_user', kind='preference')
        outcome = {}

        def script(session, prompt, options):
            outcome.update(options['tool_handler']('memory_propose', {'operation': 'forget', 'fact_id': ident, 'expected_version': 1}))
            yield from chat(session, prompt, options)
        self.script = script
        with patch.dict(plugins.resolved, plugins.DEFAULTS):
            self.assertEqual(self.request('POST', '/say', {'text': '忘掉报告那条'})[0], 202)
            until(self, lambda: outcome, timeout=3)
        self.assertEqual(outcome.get('outcome'), 'forgotten', outcome)
        self.assertEqual(self.server.memory.active(), [])

    def test_after_her_topic_is_deleted_her_next_turn_starts_a_session_without_its_lines(self):
        self.line('第一句删掉的话')
        self.delete_topic(self.server.history.conversations.active)
        self.line('删掉之后的话')
        self.assertEqual(len(self.sessions), 2)
        self.assertNotIn('第一句删掉的话', str(self.sessions[-1].calls))

    def background_question(self):
        def script(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': 'private-background-question'}]})
            else:
                yield from session.use(options, 'work_start', {'title': '核查', 'instruction': '先询问用途'})
            yield from chat(session, prompt, options)
        self.script = script
        submitted, _ = self.line('在后台查一下资料，先询问用途')
        until(self, lambda: not self.server._live_lines, HANG)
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
        other = self.controller.submit_job('保留', 'other-private-text', 'other-private-text')['job_id']
        until(self, lambda: self.controller.jobs.store.get(other)['state'] == 'waiting_user')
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
        kept = self.controller.jobs.store.get(other, private=True)
        self.assertEqual((kept['state'], kept['payload']['user_request']), ('waiting_user', 'other-private-text'))
        for table in ('personal_job_events', 'personal_job_leases'):
            self.assertEqual(self.db.execute('SELECT COUNT(*) FROM ' + table + ' WHERE job_id=?', (job['job_id'],)).fetchone()[0], 0)

    def test_a_job_running_at_the_crash_ends_interrupted_as_agentd_starts_again(self):
        job = self.controller.jobs.store.submit('未完成任务', {'user_request': '核查资料'})
        self.controller.jobs.store.claim()
        self.controller.store.begin(job['run_id'], 'conversation', self.server.character, 0)
        self.controller.store.checkpoint(job['run_id'], 'character-' + job['run_id'], {'goal': '核查'})
        self.controller.job_runner.recover()
        self.assertEqual(self.controller.jobs.store.get(job['job_id'])['state'], 'interrupted')

    def test_a_context_change_revokes_retained_generation_details(self):
        said, _ = self.line('查一下生成记录中已授权的来源')
        store = self.controller.store
        store.keep_detail(said['run_id'], {'user_input': '查一下', 'proposals': []}, lambda: True)
        self.controller.cancel('context_changed')
        self.assertIsNone(store.detail(said['run_id'])['detail'])

    def test_clearing_what_was_seen_takes_back_every_line_that_was_given_it(self):
        def context(wait=0, refused=None, used=None, **_):
            used.append(('activity', None))
            return 'Scene: writing, "PRIVATE WINDOW"'
        self.server.context, seen = context, [self.line('先写个大纲')[0]['run_id'], self.line('再写正文')[0]['run_id']]
        self.server.context = lambda *_, **__: ''
        seen.append(self.line('谢谢')[0]['run_id'])
        store = self.controller.store
        gone = lambda: [bool(store.get(run_id)['delivery_revoked']) for run_id in seen]  # noqa: E731
        self.assertTrue(self.controller.knowledge().valid(store.get(seen[0])['dependencies']))
        self.controller.cancel('context_changed')  # a switch went off: what is stored stays
        self.assertEqual(gone(), [False] * 3)
        self.server._context_changed('activity', since=0)
        self.assertEqual(gone(), [True, True, False])

    def read_fact(self):
        """(a stored fact, the dependencies of a run that read it)"""
        fact = self.server.memory.add('旧资料', 'asserted_by_user')
        return fact, [{'source': 'memory', 'id': fact, 'version': 1}]

    def take_back(self, fact):
        self.server.memory.delete(fact)
        self.server._memories_changed([fact])

    def test_correcting_or_deleting_a_fact_leaves_the_work_that_used_it_as_it_was(self):
        fact, used = self.read_fact()
        store, active = self.controller.store, self.server.history.conversations.active
        self.server.history.record(turn_id='read-it', source='text', character_id=self.server.character, persona_revision='v1',
                                   user_text='问', reply='旧资料', raw_reply='旧资料', state='completed', started_at=time.time())
        self.server.memory.record_uses([(fact, 1)], 'read-it', 'mentioned')
        store.begin('read-run', active, self.server.character, 0, delivery_eligible=True)
        store.checkpoint('read-run', 'read-task', {'goal': 'Task title'})
        store.item({'run_id': 'read-run', 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed', 'text': 'SUMMARY'})
        store.finish('read-run', 'completed', task_id='read-task', dependencies=used)
        read = lambda: (work_list.item(self.server, 'read-task'), self.server.history.page()[0])  # noqa: E731
        before = read()
        self.assertEqual((before[0]['title'], before[0]['summary']), ('Task title', 'SUMMARY'))
        status, reply = self.request('PATCH', f'/memory/facts/{fact}', {'text': '更正资料', 'expected_version': 1})
        self.assertEqual((status, reply), (200, {'version': 2}))
        self.assertEqual(read(), before)
        self.assertEqual(self.request('DELETE', f'/memory/facts/{fact}?expected_version=2')[0], 200)
        self.assertEqual(read(), before)

    def test_background_work_is_told_the_memories_and_deleting_one_stops_it_until_it_goes_on_without(self):
        fact, _ = self.read_fact()
        unused = self.server.memory.add('不要提的事', 'asserted_by_user')
        self.server.memory.set_quiet(unused, True)
        told = []
        def script(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                told.append(options['system_prompt'])
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'use', 'question': '用在哪里'}]})
            yield from chat(session, prompt, options)
        self.script = script
        store = self.controller.jobs.store
        ident = self.controller.submit_job('核查', '核查一下', '核查一下', self.controller.settings.snapshot().get('scope_id'),
                                           conversation_id=None, own_words=True)['job_id']
        waits = lambda: store.get(ident)['state'] == 'waiting_user'  # noqa: E731
        until(self, waits, 3)
        self.assertIn('旧资料', told[-1])
        self.assertNotIn('不要提的事', told[-1])
        self.assertEqual(self.request('DELETE', f'/memory/facts/{unused}?expected_version=1')[0], 200)
        self.assertTrue(waits())
        self.assertEqual(self.request('DELETE', f'/memory/facts/{fact}?expected_version=1')[0], 200)
        self.assertEqual(store.get(ident)['state'], 'interrupted')
        self.controller.job_runner.resume_job(ident)
        until(self, waits, 3)
        self.assertEqual(len(told), 2)
        self.assertNotIn('旧资料', told[-1])

    def test_a_job_that_was_told_a_memory_does_not_hear_its_own_answer_again_once_it_is_deleted(self):
        fact, _ = self.read_fact()
        self.script = chat
        store = self.controller.jobs.store
        ident = self.controller.submit_job('核查', '核查一下', '核查一下', self.controller.settings.snapshot().get('scope_id'),
                                           conversation_id=None, own_words=True)['job_id']
        until(self, lambda: store.get(ident)['state'] not in ('queued', 'running'), 3)
        self.assertEqual(self.request('DELETE', f'/memory/facts/{fact}?expected_version=1')[0], 200)
        [payload] = store.db.execute('SELECT payload FROM personal_jobs WHERE job_id=?', (ident,)).fetchone()
        self.assertEqual(json.loads(payload)['unsaid'], [store.get(ident)['run_id']])

    def test_taken_back_words_leave_no_task_or_job_title_in_any_reader(self):
        fact, used = self.read_fact()
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        def run(ident, title=None, dependencies=()):
            task_id = 'character-' + ident if title else None
            store.begin(ident, active, self.server.character, 0)
            if title: store.checkpoint(ident, task_id, {'goal': title})
            store.finish(ident, 'completed', task_id=task_id, dependencies=dependencies)
        def job(title, source_run_id=None):
            row = jobs.submit(title, {'user_request': title, 'source_run_id': source_run_id, 'named_files': [title],
                                      'character_id': self.server.character}, conversation_id=active, source_turn_id=source_run_id)
            jobs.settle(row['job_id'], 'failed', {'validation': {'ok': False, 'missing': [title]}}, from_states=('queued',))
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
        self.assertIn(None, [e['data']['id'] for e in self.server.feed.since(seq) if e['event'] == 'work'])
        self.line('现在有哪些任务？')
        prompt = self.sessions[-1].calls[-1]['prompt']
        with patch.dict(plugins.resolved, {'personal_agent': True}):
            readers = {'model context': prompt, '/work': json.dumps(self.request('GET', '/work')[1], ensure_ascii=False)}
        for reader, text in readers.items():
            with self.subTest(reader=reader):
                for private in ('PRIVATE TASK TEXT', 'PRIVATE JOB TEXT', 'PRIVATE DISPATCHED TEXT'):
                    self.assertNotIn(private, text)
                self.assertIn('Visible task', text)
        self.assertNotIn('PRIVATE DISPATCHED TEXT', str([tuple(row) for row in self.server.memory.db.execute('SELECT * FROM personal_jobs')]))

    def test_a_turn_names_each_piece_of_her_work_once_with_a_readable_state(self):
        store, active = self.controller.store, self.server.history.conversations.active
        jobs = self.controller.jobs.store
        waiting = jobs.submit('整理发票', {'user_request': 'x'}, conversation_id=active)
        store.begin(waiting['run_id'], active, self.server.character, 0)
        store.checkpoint(waiting['run_id'], 'character-' + waiting['run_id'], {'goal': '整理发票'})
        store.begin('done-run', active, self.server.character, 0)
        store.checkpoint('done-run', 'character-done', {'goal': '写周报'})
        store.finish('done-run', 'completed', task_id='character-done')
        clock_tick()  # the work that ended last comes first
        coding = jobs.submit('修登录页', {'user_request': 'x', 'engine': 'claude', 'folder': str(self.root), 'mode': 'workspace_write'}, conversation_id='other')
        jobs.claim(coding=True)
        old = jobs.submit('上周的事', {'user_request': 'x'}, conversation_id=active)
        jobs.settle(old['job_id'], 'failed', {}, from_states=('queued',))
        self.server.memory.db.execute('UPDATE personal_jobs SET updated_at=updated_at-2*86400 WHERE job_id=?', (old['job_id'],))
        stopped = jobs.submit('写长文', {'user_request': 'x'}, conversation_id=active)
        self.controller.jobs.cancel(stopped['job_id'])
        card = {'run_id': waiting['run_id'], 'title': '发送邮件', 'waited_s': 130}
        with patch.object(self.controller.approvals, 'pending', lambda *_: [card]):
            self.line('忙完了吗？')
        prompt = self.sessions[-1].calls[-1]['prompt']
        self.assertEqual([line for line in prompt.split('\n') if any(t in line for t in ('整理发票', '修登录页', '写周报', '上周的事', '写长文'))],
                         [f'- [{waiting["job_id"]}] 整理发票 (waiting for the user to approve "发送邮件", 2 min) (this conversation)',
                          f'- [{coding["job_id"]}] 修登录页 → claude (running)',
                          f'- [{stopped["job_id"]}] 写长文 (stopped by the user) (this conversation)', '- [character-done] 写周报 (done) (this conversation)'])
        self.assertEqual(prompt.count('发送邮件'), 1)

    def test_taken_back_words_leave_nothing_of_the_work_they_named_or_what_went_on_from_them(self):
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        def run(ident, goal, dependencies=(), source=None, task_id=None):
            store.begin(ident, active, self.server.character, 0, delivery_eligible=True)
            store.checkpoint(ident, task_id or ident, {'goal': goal, 'source_run_id': source})
            store.item({'run_id': ident, 'item_id': 'said', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed',
                        'summary': 'SAID ' + ident, 'text': 'SAID ' + ident})
            store.finish(ident, 'completed', task_id=task_id or ident, dependencies=dependencies)
        def take_back(prefix, used, revoke):
            run(prefix + '-first', 'PRIVATE GOAL', used, task_id=prefix + '-went-on')
            run(prefix + '-second', 'PRIVATE GOAL', source=prefix + '-first', task_id=prefix + '-went-on')
            run(prefix + '-dispatcher', 'PRIVATE ASK', used)
            row = jobs.submit('JOB TITLE', {'user_request': 'ASK', 'instruction': 'ORDER', 'source_run_id': prefix + '-dispatcher',
                                            'character_id': self.server.character}, conversation_id=active, source_turn_id=prefix + '-dispatcher')
            jobs.claim()
            run(row['run_id'], 'JOB TITLE')
            jobs.settle(row['job_id'], 'succeeded', {'reply': 'REPLY'}, expected_run_id=row['run_id'])
            run(prefix + '-kept', 'Visible')
            revoke()
            made = {name: work_list.item(self.server, ident) for name, ident in (
                ('went on', prefix + '-went-on'), ('dispatched', row['job_id']), ('kept', prefix + '-kept'))}
            return {name: (work['title'], work['summary'], work['withdrawn']) for name, work in made.items()}
        fact, read = self.read_fact()
        for prefix, used, revoke in (
                ('fact', read, lambda: self.take_back(fact)),
                ('seen', [{'source': 'observations'}], lambda: self.controller.cancel('context_changed'))):
            with self.subTest(prefix):
                # A run that went on from taken-back words by its checkpoint carries them, as does a job they dispatched.
                self.assertEqual(take_back(prefix, used, revoke), {
                    'went on': ('', '', True), 'dispatched': ('', '', True), 'kept': ('Visible', 'SAID ' + prefix + '-kept', False)})
                self.assertEqual(''.join(i['text'] for i in store.items(prefix + '-second')), '')

    def test_taken_back_words_stop_the_jobs_they_dispatched_and_leave_none_of_their_words(self):
        fact, used = self.read_fact()
        store, jobs, active = self.controller.store, self.controller.jobs.store, self.server.history.conversations.active
        store.begin('dispatcher', active, self.server.character, 0)
        store.finish('dispatcher', 'completed', dependencies=used)
        queued, done = (jobs.submit('PRIVATE TITLE', {'user_request': 'PRIVATE ASK', 'instruction': 'PRIVATE ORDER',
                                                      'source_run_id': 'dispatcher', 'character_id': self.server.character}, conversation_id=active,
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
            if options['run_id'].startswith('bg-'):
                started.set()
                while not release.wait(.01) and not options['cancelled'](): pass
                yield {'type': 'result', 'success': not options['cancelled'](), 'text': '资料检查已返回', 'usage': {}}
            else:
                yield from session.use(options, 'work_start', {'title': '核查资料', 'instruction': '只读核查已授权资料'})
                yield {'type': 'result', 'success': True, 'text': '已启动后台任务，可以继续聊天。', 'usage': {}}
        self.script = work
        body, events = self.line('在后台整理资料，先告诉我已经启动', scope_id=self.scope_id())
        self.assertTrue(started.wait(3))
        self.assertIn('已启动后台任务', ''.join(e['text_delta'] for e in events))
        run = self.controller.store.get(body['run_id'])
        return run, release

    def test_cancelling_parent_task_targets_its_background_children(self):
        run, release = self.parent_background()
        try:
            self.assertTrue(self.controller.cancel_task(run['task_id']))
            self.assertEqual(self.controller.jobs.store.list()[0]['state'], 'cancelled')
        finally:
            release.set(); self.controller.jobs.close()

    def test_a_word_from_the_chat_goes_on_with_the_engine_set_now_and_one_under_way_keeps_its_own(self):
        settings, jobs, sent = self.controller.settings, self.controller.jobs, []
        settings.save({**settings.kept(), 'backend': 'codex', 'runtime_source': 'local'})
        with patch.object(jobs, 'start'):
            job = self.controller.submit_job('整理', '整理资料', '整理资料', config=settings.snapshot())['job_id']
        engine = lambda: jobs.store.get(job, private=True)['payload']['config']['backend']  # noqa: E731
        settings.save({**settings.kept(), **engine_defaults('pi'), 'backend': 'pi'})
        def passes(session, prompt, options):
            sent.append(options['tool_handler']('work_manage', {'action': 'send', 'work_id': job}))
            yield from chat(session, prompt, options)
        self.script = passes
        with patch.object(jobs, 'start'), patch.object(jobs.store, 'claim', return_value=None):
            self.line('标题改一下')
            self.assertEqual((sent[-1]['message'], engine()), (SENT['joined'], 'codex'))
            jobs.store.settle(job, 'failed', {'reason': 'usage_limit'}, from_states=('queued',))
            self.line('继续')
        self.assertEqual((sent[-1]['message'], engine()), (SENT['resumed'], 'pi'))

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
                if prompt.endswith(said) and not options['run_id'].startswith('bg-'):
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
        for row in history_rows(self.server.history): self.server.history.retract(row['turn_id'])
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
            yield from session.use(options, 'artifact_write', {'path': 'checked.md', 'content': 'x'})
            yield {'type': 'result', 'success': True, 'text': '已核对'}
        self.script = script
        self.controller.configure({'backend': 'codex', 'runtime_source': 'local'})
        folder = self.root / 'token=folder-secret-1234'; folder.mkdir()
        scope = self.controller.workspace.create_scope([str(folder)], str(self.root / 'outputs'))['scope_id']
        job = self.controller.submit_job('核对', '核对资料', '计划：用 sk-abcdefghijklmnopqrstuvwx 登录', scope)
        until(self, lambda: seen and self.controller.jobs.store.get(job['job_id'])['state'] not in ('running', 'queued'), 3)
        material, task = seen[0].split('</observed_context>')
        self.assertNotIn('计划', material)
        self.assertLess(task.index('计划：用 sk-abcdefghijklmnopqrstuvwx 登录'), task.index('follow the user'))
        self.assertLess(task.index('follow the user'), task.index('核对资料'))
        self.assertEqual(self.controller.store.load_checkpoint(run_id=job['run_id'])['goal'], '核对资料')
        self.assertNotIn('folder-secret-1234', seen[0])

    def test_a_job_on_claude_code_is_told_of_the_instructions_in_the_workspace_and_the_folders_the_user_chose(self):
        self.server._stopped.set(); self.server._ticker.join(2)  # she would tell each end in a chat run of her own
        systems = []
        def script(session, prompt, options):
            systems.append(options['system_prompt'])
            yield {'type': 'result', 'success': True, 'text': '已核对'}
        self.script = script
        own, folder, bare = self.root / 'own', self.inputs.resolve(), self.root / 'bare'; own.mkdir(); bare.mkdir()
        self.controller.configure({'workspace_dir': str(own)})
        for place in (own, folder): (place / 'CLAUDE.md').write_text('规则', encoding='utf-8')
        workspace = self.controller.workspace
        for backend, scope, told in (('claude', None, []), ('claude', workspace.create_scope([str(folder)])['scope_id'], [own, folder]),
                                     ('claude', workspace.allow_folder(str(bare), 'read_only')['scope_id'], [own]),
                                     ('codex', workspace.create_scope([str(folder)])['scope_id'], [])):
            with self.subTest(backend=backend, told=told):
                self.controller.configure({'backend': backend, 'runtime_source': 'local'})
                job = self.controller.submit_job('核对', '核对资料', '核对', scope)
                until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'succeeded', 3)
                self.assertEqual([place for place in (own, folder) if str(place / 'CLAUDE.md') in systems[-1]], told)

    def test_a_jobs_reply_is_the_last_the_run_said(self):
        def script(session, prompt, options):
            for ident, text in (('m1', '两个助手在查。'), ('m2', '报告写好了。')):
                fields = {'item_id': ident, 'kind': 'assistant_text'}
                yield {'type': 'item', **fields, 'status': 'started'}
                yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': text}
                yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'text': '两个助手在查。报告写好了。'}
        self.script = script
        job = self.controller.submit_job('核对', '核对资料', '核对', None)
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] not in ('queued', 'running'), 3)
        self.assertEqual(self.controller.jobs.store.get(job['job_id'], private=True)['result']['reply'], '报告写好了。')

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
            return row['calls'], row['input_tokens']
        done = self.controller.submit_job('核对', '核对资料', '核对', None)
        self.assertEqual(finished(done['job_id'], 'succeeded'), (1, 100))
        self.assertEqual(told, [])
        failed = self.controller.submit_job('再核对', '核对资料', '核对', None)
        self.assertEqual(finished(failed['job_id'], 'failed'), (2, 200))
        self.assertEqual(len(told), 1)  # 0.90 of 1.00
        self.controller.job_runner.resume_job(failed['job_id'])
        self.assertEqual(finished(failed['job_id'], 'succeeded'), (3, 300))
        self.assertEqual({run['purpose'] for run in self.controller.store.list()}, {'background_job'})

    def test_the_trace_of_a_background_job_shows_the_card_it_opened_and_the_users_answer(self):
        def agent(definitions):
            made.append(ManagedAcpSession(AcpConfig(self.root / 'runner', '', workspace_dir=str(self.root), native_tools=True, agent_command=[
                sys.executable, '-I', '-B', str(FIXTURES / 'fake_acp_agent.py')], agent_env={'FAKE_ACP_SCRIPT': 'edit'}), definitions,
                lambda request: self.controller._harness_permission({**request, 'title': 'payroll.xlsx'}, 'acp_agent', 'Fake')))
            return made[-1]
        made, self.controller.engine.session_factory_override = [], agent
        self.addCleanup(join_reapers)
        self.addCleanup(lambda: [session.close() for session in made])
        self.server.trace = TraceStore(open_activity(self.root / 'activity.sqlite'), 1)
        self.addCleanup(self.server.trace.db.close)
        self.controller.follow_choices({'approval_mode': 'ask'})
        job = self.controller.submit_job('整理', '整理资料', '整理', None)
        until(self, self.server.broker.pending, HANG)
        [card] = self.server.broker.pending()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow')
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'succeeded', HANG)
        [row] = self.request('GET', f"/trace/turns?turn_id={job['run_id']}")[1]['turns']
        asked = [e for e in self.request('GET', f"/trace/turns/{row['trace_id']}")[1]['events'] if e['kind'].startswith('approval.')]
        # An ACP agent words the tool itself, a file's name as often as not: the trace keeps the kind.
        self.assertEqual([(e['kind'], e['attrs']['request_id'], e['attrs']['tool'], e['attrs'].get('decision')) for e in asked],
                         [('approval.opened', card['request_id'], 'edit', None), ('approval.decided', card['request_id'], 'edit', 'allow')])

    def test_a_turn_with_a_feature_off_writes_nothing_of_that_feature(self):
        tables = ('episodes', 'episodes_fts', 'screen_summaries', 'session_summaries', 'day_summaries', 'proactive_log',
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
        self.server.speech = support.FakeRelay()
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

    def test_unset_chat_effort_stays_with_the_engine_with_or_without_tasks(self):
        def level(**body):
            self.assertEqual(self.request('PUT', '/character/runtime', body)[0], 200)
            with patch.object(self.controller.engine, '_session_factory', wraps=self.controller.engine._session_factory) as opened:
                self.controller.renew()
                self.line('今天天气怎么样')
            return opened.call_args_list[-1].args[1]['effort']
        self.controller.take_jobs(False)
        self.assertIsNone(level(backend='claude', runtime_source='local'))
        self.assertEqual(level(effort='high'), 'high')
        self.assertIsNone(level(backend='pi', runtime_source='bundled', effort=None))
        self.controller.take_jobs(True)
        self.assertIsNone(level(backend='claude', runtime_source='local', effort=None))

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
        until(self, lambda: not self.server._live_lines, HANG)  # an answer given before waits for the tick, which no test runs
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
        def waits():
            [work] = [work for work in self.request('GET', '/work')[1]['work'] if work['state'] != 'stopped']
            return work['state']
        for name, said in (('something else', {'text': '今天天气怎么样'}),
                           ('a selection to translate', {'text': '翻译一下', 'quote': {'text': '差旅报销', 'app': 'Notes'}}),
                           ('a reply to its bubble', {'text': '等一下', 'reply_to': True})):
            with self.subTest(name):
                card, prompts = self.ask_first(writes=True)
                if 'reply_to' in said: said['reply_to'] = {'kind': 'line', 'id': card['run_id']}
                self.line(**said)
                self.assertIn('报告用途？', prompts[0])
                self.assertEqual((self.controller.interactions.list(), waits()), ([card], 'waiting'))
                self.controller.cancel_run(card['run_id'])
        card, prompts = self.ask_first(writes=True)
        self.passes_on('差旅报销')
        self.line('差旅报销')
        until(self, lambda: waits() == 'done', timeout=3)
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
        until(self, lambda: work_list.item(self.server, task_id)['state'] == 'done', timeout=3)
        until(self, lambda: not self.server._live_lines)
        self.assertEqual((self.controller.jobs.store.list(), self.controller.interactions.list(), len(prompts)), ([], [], 2))
        self.assertIn('差旅报销', prompts[1])
        self.assertIn('标题用蓝色', str(self.sessions[-1].calls[-1]['history']))

    def test_an_open_question_is_in_her_material_as_long_as_its_card_is_open(self):
        card, prompts = self.ask_first(writes=True)
        self.controller.store.db.execute('UPDATE character_runs SET started_at=started_at-30*86400'); self.controller.store.db.commit()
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
            self.assertEqual(self.request('GET', '/agent/interactions')[1]['requests'], [])  # its task cannot go on
            self.line('差旅报销')
        self.assertIn('报告用途？', prompts[-1])
        self.assertIn('turn on 「功能」里的「派发任务与定时任务」', prompts[-1])
        self.assertNotIn('can answer on its card', prompts[-1])

    def test_with_tasks_off_she_asks_by_card_and_goes_on_with_the_answer_in_the_chat(self):
        self.enterContext(patch.dict(plugins.resolved, personal_agent=False))
        self.controller.take_jobs(False)
        for name, answer in (('typed', lambda card: self.line('差旅报销')), ('on its card', self.answer)):
            with self.subTest(name):
                card, prompts = self.ask_first()
                self.assertEqual([row['request_id'] for row in self.request('GET', '/agent/interactions')[1]['requests']], [card['request_id']])
                self.server.stack_view.refresh()
                self.assertIn('question', [shown['kind'] for shown in self.server.stack_view.view()['cards']])
                if name == 'typed': self.passes_on('差旅报销')
                answer(card)
                until(self, lambda: prompts and not self.server._live_lines, timeout=3)
                self.assertEqual(self.controller.interactions.list(), [])
                self.assertIn('报告用途？', prompts[0])
                self.assertNotIn('turn on 「功能」', prompts[0])
                if name == 'typed': self.assertEqual(self.sent, [{'work_id': card['run_id'], 'title': '报告用途？', 'message': SENT['here']}])
        self.line('在吗')
        self.assertNotIn('work_manage', [tool['name'] for tool in self.definitions[-1]])

    def test_a_question_asked_with_files_is_answered_on_its_card_on_an_engine_that_opens_none(self):
        scope = self.scope_id()
        card, prompts = self.ask_first(scope_id=scope)
        self.enterContext(patch.dict(plugins.resolved, personal_agent=False))
        self.controller.take_jobs(False)
        self.assertEqual([row['request_id'] for row in self.request('GET', '/agent/interactions')[1]['requests']], [card['request_id']])
        self.assertEqual(self.answer(card)[0], 202)
        until(self, lambda: prompts and not self.server._live_lines, timeout=3)
        self.assertNotIn(str(self.inputs), prompts[0])

    def test_with_tasks_off_her_question_is_out_of_the_task_pages_reach(self):
        card, _ = self.ask_first()
        with patch.dict(plugins.resolved, personal_agent=False, coding_sessions=True):
            self.assertEqual(self.request('POST', f"/work/{card['run_id']}/stop", {})[0], 404)
        self.assertEqual([row['request_id'] for row in self.controller.interactions.list()], [card['request_id']])

    def passes_on(self, *words):
        """From now on she passes a chat message that ends with one of words on to the work that waits for it: self.sent, what
        that answers."""
        script, self.sent = self.script, []
        def passes(session, prompt, options):
            if prompt.endswith(words) and not options['run_id'].startswith('bg-'):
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
                self.controller.store.db.execute("UPDATE character_checkpoints SET data=json_set(data,'$.dependencies',json(?))",
                                                 ('[{"source":"memory","id":"gone","version":1}]',)); self.controller.store.db.commit()
                task_id = self.controller.store.get(card['run_id'])['task_id']
                answer(card)
                until(self, lambda: prompts and not self.server._live_lines, timeout=3)
                self.assertEqual(self.controller.interactions.list(), [])
                self.assertIn('报告用途？', prompts[0])
                self.assertEqual(work_list.item(self.server, task_id)['state'], 'stopped')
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
            if '后台' in prompt and not options['run_id'].startswith('bg-'):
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

    def test_a_deletion_holds_up_nobody_while_work_stops_and_leaves_a_conversation_the_user_wrote_in_meanwhile(self):
        stops, talked = threading.Event(), threading.Event()
        self.addCleanup(stops.set); self.addCleanup(talked.set)
        def script(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                self.controller.approvals.ask(options['run_id'], 'write', 'plan.md', valid=lambda: not options['cancelled']())
                stops.wait(HANG)
            elif '后台' in prompt:
                yield from session.use(options, 'work_start', {'title': '计划', 'instruction': '写一份计划'})
            else:
                talked.wait(HANG)
            yield from chat(session, prompt, options)
        waiting = lambda: self.request('GET', '/approvals')[1]['approvals']  # noqa: E731
        quiet = lambda: not self.server._live_lines  # noqa: E731
        for answered, refusal in ((False, 'busy'), (True, 'version_conflict')):
            with self.subTest(answered=answered):
                stops.clear(); talked.clear()
                talk, answers = self.server.history.conversations.active, []
                self.script = script
                self.assertEqual(self.request('POST', '/say', {'text': '在后台写一份计划'})[0], 202)
                until(self, waiting, HANG)
                until(self, quiet, HANG)
                version = {'expected_version': self.server.history.conversations.get(talk)['revision']}
                deleting = threading.Thread(target=lambda: answers.append(self.request('DELETE', '/conversations/' + talk, version)))
                deleting.start()
                until(self, lambda: not waiting(), HANG)
                said = self.request('POST', f'/conversations/{talk}/messages', {'text': '等等，先别删'})
                if answered:
                    talked.set()
                    until(self, quiet, HANG)
                self.assertEqual((said[0], answers), (202, []))
                stops.set()
                deleting.join(HANG)
                self.assertEqual(answers, [(409, {'error': refusal})])
                talked.set()
                until(self, quiet, HANG)
                self.assertEqual([turn['user_text'] for turn in self.request('GET', f'/conversations/{talk}/turns')[1]['turns']],
                                 ['在后台写一份计划', '等等，先别删'])
                self.delete_topic(talk)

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
        self.assertNotIn('app_config_change', call['system_prompt'])
        self.assertEqual(results['artifact_write']['error']['code'], 'tool_not_allowed_in_mode')
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertEqual(len(history_rows(self.server.history)), 2)
        self.assertEqual(len(self.server.window()), 2)

    def test_a_side_session_sets_reminders_the_focus_timer_and_memories_at_once_and_nothing_else(self):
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
                    self.server.speech = support.FakeRelay()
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

    def test_the_engine_opened_ahead_has_the_instructions_and_tools_of_what_the_user_types_next(self):
        self.server.memory.add('用户养了一只猫', 'asserted_by_user')
        with patch.dict(plugins.resolved, light_ai=False):
            self.assertRaisesRegex(ValueError, 'plugin_off', self.controller.prewarm)
        self.assertEqual(self.sessions, [])
        self.controller.prewarm()
        session, tools = self.sessions[0], self.definitions[0]
        opened = session.prewarmed[-1]
        self.assertIn('用户养了一只猫', opened)
        self.line()
        self.assertEqual((session.calls[0]['system_prompt'], session.tool_definitions), (opened, tools))
        self.assertIn('timed', [tool['name'] for tool in tools])
        self.assertEqual(len(self.sessions), 1)

    def test_a_line_sent_while_the_engine_opens_waits_for_it_and_is_answered(self):
        opening, opened = threading.Event(), threading.Event()
        self.addCleanup(opened.set)
        def prewarm(session, system_prompt=None):
            opening.set()
            self.assertTrue(opened.wait(HANG))
        with patch.object(FakeSession, 'prewarm', prewarm):
            warming = threading.Thread(target=self.controller.prewarm)
            warming.start()
            self.assertTrue(opening.wait(HANG))
            _, said = self.request('POST', '/say', {'text': '你好'})
            until(self, lambda: self.controller._preparing, timeout=HANG)
            self.assertEqual(self.sessions[0].calls, [])
            opened.set()
            warming.join(HANG)
            until(self, lambda: self.said(said['line_id']) == 'Hello', timeout=HANG)
        self.assertEqual([len(session.calls) for session in self.sessions], [1])

    def test_a_second_engine_runs_only_while_she_works(self):
        self.controller.prewarm()
        self.line()
        until(self, lambda: not self.server._live_lines)
        self.assertEqual([len(s.prewarmed) for s in self.sessions], [1], 'one engine for a chat')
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
                       {'model': 'another-model'}, {'approval_mode': 'all'}, {'web_access': 'search_and_fetch'}):
            with self.subTest(change=change):
                self.controller.follow_choices(change) if 'web_access' in change else put(change)
                self.assertEqual((self.state(task['run_id']), self.sessions[0].closed), ('running', 0))
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)
        self.assertIsNot(self.controller._ensure_runtime(), runtime)

    def test_a_setting_saved_while_a_reply_is_prepared_waits_and_a_permission_turned_off_stops_it(self):
        self.controller.configure({'approval_mode': 'all'})
        build = turn_context.build_turn_prompts
        for change, answered in (({'model': 'another'}, True), ({'web_access': 'off'}, False), ({'approval_mode': 'ask'}, True)):
            def prepared(*args):
                take = self.controller.follow_choices if 'web_access' in change else self.controller.configure
                take(change)
                return build(*args)
            with self.subTest(change=change), patch.object(turn_context, 'build_turn_prompts', prepared):
                conn, response = self.open_feed()
                self.assertEqual(self.request('POST', '/say', {'text': '你好'})[0], 202)
                final = self.lines_until_final(response)[-1]; conn.close()
                self.assertEqual(final.get('error'), None if answered else 'cancelled')
                until(self, lambda: not self.server._live_lines)
        self.assertEqual(self.controller._ensure_runtime().model, 'another')

    def test_web_access_turned_off_stops_a_running_reply(self):
        self.controller.follow_choices({'web_access': 'search_and_fetch'})
        task = self.busy_foreground()
        self.controller.follow_choices({'web_access': 'off'})
        until(self, lambda: self.state(task['run_id']) == 'cancelled', timeout=HANG)

    def test_a_page_opens_without_a_card_where_the_engines_own_shell_opens_it_unasked(self):
        run = self.line('你好')[0]['run_id']
        for mode, engine, cards in (('all', 'claude', 0), ('all', None, 1), ('auto', 'claude', 1)):
            with self.subTest(mode, engine=engine):
                self.controller.configure({'approval_mode': mode})
                asked = []
                with patch.object(self.controller, '_card', lambda *_: lambda *card: asked.append(card) or ('denied', None)):
                    web = self.controller._web_turn('search_and_fetch', (), run, self.server.history.conversations.active, lambda: True, self.server.egress,
                                                    engine=engine)
                    self.assertEqual((web.approve('打开网页', 'https://site.example')[0], len(asked)), ('denied' if cards else 'allowed', cards))

    def test_another_approval_mode_reaches_all_work_under_way_and_ends_none(self):
        task = self.busy_foreground()
        side, dispatched, ended = FakeSession(None), FakeSession(None), []
        self.controller._side_runtimes['side'] = None, Mock(set_approval_mode=side.set_approval_mode, cancel=ended.append)
        self.controller._background_runtimes['run'] = 'job', Mock(set_approval_mode=dispatched.set_approval_mode, cancel=ended.append)
        self.addCleanup(self.controller._side_runtimes.clear)
        self.addCleanup(self.controller._background_runtimes.clear)
        for mode in ('all', 'auto', 'ask'):
            self.controller.configure({'approval_mode': mode})
        self.assertEqual([session.approval_modes for session in (self.sessions[0], side, dispatched)], [['all', 'auto', 'ask']] * 3)
        self.assertEqual((self.state(task['run_id']), self.sessions[0].interrupted, ended), ('running', 0, []))
        self.gates['TASK'].set()
        until(self, lambda: self.state(task['run_id']) == 'completed', timeout=HANG)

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
        support.serve_in_thread(proxy)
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

    def test_words_an_acp_agent_does_not_take_are_done_before_its_run_is_over_and_others_add_no_answer(self):
        log = self.root / 'agent.jsonl'
        def agent(definitions):
            made.append(ManagedAcpSession(AcpConfig(self.root / 'runner' / str(len(made)), '', workspace_dir=str(self.root), native_tools=True, agent_command=[
                sys.executable, '-I', '-B', str(FIXTURES / 'fake_acp_agent.py')], agent_env={'FAKE_ACP_SCRIPT': 'draft', 'FAKE_ACP_LOG': str(log)}), definitions))
            return made[-1]
        made, self.controller.engine.session_factory_override = [], agent
        self.addCleanup(join_reapers)
        self.addCleanup(lambda: [session.close() for session in made])
        prompts = lambda: [row['text'] for row in map(json.loads, log.read_text(encoding='utf-8').splitlines()) if row['event'] == 'prompt'] if log.exists() else []  # noqa: E731
        go = Path(str(log) + '.go')
        for said, reply in (('what time is it', 'Draft.'), ('make the title blue', 'Draft.\n\nThe title is blue.')):
            with self.subTest(said):
                go.unlink(missing_ok=True)
                before = len(prompts())
                task = self.request('POST', '/say', {'text': 'DRAFT'})[1]
                until(self, lambda: any(text.endswith('DRAFT') for text in prompts()[before:]), timeout=HANG)
                side = self.request('POST', '/say', {'text': said})[1]
                until(self, lambda: self.said(side['line_id']) == 'echo', timeout=HANG)
                go.touch()
                until(self, lambda: not self.server._live_lines, timeout=HANG)
                self.assertEqual((self.said(task['line_id']), self.state(task['run_id'])), (reply, 'completed'))
                self.assertEqual([(said in text, 'empty answer' in text) for text in prompts()[before:]], [(False, False), (True, False), (True, True)])

    def test_a_side_reply_is_told_whether_the_work_has_read_the_words(self):
        for taken, told, untold in ((True, 'has been given this message', 'reads it once'), (False, 'reads it once', 'has been given this message')):
            with self.subTest(taken=taken):
                task = self.busy_foreground()
                self.sessions[0].steer = lambda text, **_: (taken, None if taken else 'not_steerable_now')
                side = self.request('POST', '/say', {'text': '标题改成蓝色'})[1]
                until(self, lambda: self.said(side['line_id']) == 'Hello', timeout=HANG)
                call = self.sessions[-1].calls[-1]
                self.assertIn(told, call['prompt'])
                self.assertNotIn(untold, call['prompt'] + call['system_prompt'])
                self.gates['TASK'].set()
                until(self, lambda: not self.server._live_lines, timeout=HANG)
                self.assertEqual(self.state(task['run_id']), 'completed')

    def test_a_file_and_a_quote_sent_while_she_works_go_to_the_work_which_may_read_them(self):
        file = FIXTURES / 'documents' / 'paragraphs-table.docx'
        scope = self.controller.workspace.create_scope(files=[str(file)])['scope_id']
        task = self.busy_foreground()
        self.controller.configure({'scope_id': self.scope_id()})
        side = self.request('POST', '/say', {'text': '现在几点'})[1]
        until(self, lambda: self.said(side['line_id']) == 'Hello', timeout=HANG)
        self.assertNotIn('Selected material', self.sessions[0].steers.pop()[0])  # the default folder did not come with these words
        side = self.request('POST', '/say', {'text': '也看看这个', 'scope_id': scope, 'quote': {'text': '令牌 sk-abcdefghijklmnopqrstuvwx', 'app': '备忘录'}})[1]
        until(self, lambda: self.said(side['line_id']) == 'Hello', timeout=HANG)
        [(steered, _)] = self.sessions[0].steers
        self.assertIn(str(file.resolve()), steered)
        self.assertIn('令牌 [已遮蔽:密钥]', steered)
        self.assertNotIn('with your own file tools', self.sessions[-1].calls[-1]['prompt'])
        read = self.sessions[0].calls[0]['tool_handler']('document_read', {'path': str(file.resolve())})
        self.assertNotIn('error', read)
        self.assertIn('paragraphs-table.docx', json.dumps(read))
        asked = {'run_id': task['run_id'], 'request_id': 'r', 'title': 'Read', 'locations': [str(file)], 'raw_input': {'file_path': str(file)},
                 'options': [{'option_id': 'yes', 'kind': 'allow_once'}]}
        with patch.object(self.controller.approvals, 'ask', return_value=('denied', None)):
            self.assertEqual(self.controller._harness_permission(asked, 'claude', 'Claude Code'), 'yes')
        self.assertEqual(self.request('POST', '/agent/scopes/' + scope + '/revoke', {})[0], 200)
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        self.assertEqual(self.state(task['run_id']), 'cancelled')

    def test_a_question_asked_while_she_works_can_be_looked_up_on_the_web(self):
        self.controller.follow_choices({'web_access': 'search'})
        self.controller.web_search.update({'provider': 'searxng', 'url': 'http://127.0.0.1:9'})
        self.busy_foreground()
        side = self.request('POST', '/say', {'text': '今天天气怎么样'})[1]
        until(self, lambda: self.said(side['line_id']) == 'Hello', timeout=HANG)
        self.assertIn('web_search', [tool['name'] for tool in self.definitions[-1]])

    def test_words_the_engine_does_not_take_come_with_the_next_desktop_result(self):
        from test_tool_gateway_desktop import Logged
        desktop = self.controller.tools.desktop
        with patch('tool_gateway.desktop.ComputerControlClient', side_effect=Logged), patch.object(self.server, 'computer_control', object()):
            for taken, waits in ((True, True), (False, True), (True, False)):  # waits: they speak while she waits, else just before
                with self.subTest(taken=taken, waits=waits):
                    task = self.busy_foreground()
                    call = lambda name, args: json.dumps(self.sessions[0].calls[-1]['tool_handler'](name, args), ensure_ascii=False)  # noqa: E731
                    look = lambda: call('desktop_observe', {'target': {'pid': 7}})  # noqa: E731
                    self.assertNotIn('今天几号', look())
                    self.sessions[0].steer = lambda text, **_: (taken, None if taken else 'not_steerable_now')
                    say = lambda: self.assertEqual(self.request('POST', '/say', {'text': '今天几号'})[0], 202)  # noqa: E731
                    if not waits:
                        with patch.object(desktop, 'heard', side_effect=desktop.heard) as heard:
                            say()
                            until(self, lambda: heard.called, timeout=HANG)
                    waited = []
                    waiting = threading.Thread(target=lambda: waited.append(call('desktop_wait_user', {'snapshot_id': 's0', 'element_id': '3', 'timeout_s': 60})), daemon=True)
                    waiting.start()
                    if waits:
                        until(self, lambda: self.server.guide._pressed, timeout=HANG)
                        say()
                    waiting.join(HANG)
                    self.assertIn('user_spoke', waited[:1] and waited[0])
                    self.assertEqual('今天几号' in waited[0], not taken)
                    self.assertNotIn('今天几号', look())
                    self.gates['TASK'].set()
                    until(self, lambda: self.state(task['run_id']) == 'completed' and not self.server._live_lines, timeout=HANG)

    def test_be_quiet_while_she_works_only_silences_her_and_the_rest_is_shown_and_kept(self):
        tts, speech = relay_for(self, segments=2)
        self.server.speech, self.server.speech_readers = speech, 1
        body = self.streaming_answer(first='第一段。先看一眼。')
        until(self, lambda: tts.bodies, timeout=HANG)
        first = tts.bodies[0][1]['speech_id']
        receipt = lambda state, sample, **why: self.assertEqual(self.request('POST', '/speech/playback', {'speech_id': first, 'clause_id': None, 'state': state, 'sample': sample, 'rate': 48000, **why})[0], 200)  # noqa: E731
        receipt('started', 0)
        self.server.announce({'ts': 1.0, 'level': 'P1', 'kind': 'session_failed', 'headline': '另一个会话出错了',
                              'project': '/repo', 'session_id': None, 'detail': None})
        self.assertTrue(self.server._announce_slots)
        self.assertEqual(self.request('POST', '/say', {'text': '别说了'}), (200, {'command': 'hush'}))
        self.assertEqual((speech.busy(), self.server._announce_slots), (False, {}))
        self.assertEqual((self.state(body['run_id']), self.foreground.interrupted), ('running', 0))
        said = len(tts.bodies)
        self.release.set()
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        receipt('interrupted', 4800, reason='client_cancel')  # the player's word on the cut comes last
        whole = '第一段。先看一眼。第二段。'
        self.assertEqual((self.said(body['line_id']), len(tts.bodies)), (whole, said))
        self.script = chat
        self.line('你好')
        until(self, lambda: len(tts.bodies) > said and not self.server._live_lines, timeout=HANG)
        row = next(r for r in history_rows(self.server.history) if r['turn_id'] == body['line_id'])
        self.assertEqual((row['state'], row['reply']), ('completed', whole))

    def test_after_a_cut_of_her_voice_she_is_told_what_was_heard_and_all_that_came_after(self):
        opening, end = '我先看一下你的文件。', '第二段。'
        # when it was cut, how, whether the user goes on talking, what is spoken after it, and what her later turns are told
        for played, cut, speaking, spoken, told in (('interrupted', 'barge_in', False, [end], ('interrupted', '我先看一' + end)),
                                                    ('interrupted', 'barge_in', True, [], ('interrupted', '我先看一' + end)),
                                                    ('interrupted', 'barge_in, then the words', True, [end], ('interrupted', '我先看一' + end)),
                                                    ('interrupted', 'mute', False, [], ('interrupted', '我先看一' + end)),
                                                    ('ended', 'barge_in', False, [end], ('completed', opening + end))):
            with self.subTest(played=played, cut=cut, speaking=speaking), patch('daemon.rituals_glue.WORDS_OVER', .05):
                tts, speech = relay_for(self, segments=2)
                self.server.speech, self.server.speech_readers = speech, 1
                self.addCleanup(self.server.set_mute, False)
                body = self.streaming_answer(first=opening)
                until(self, lambda: tts.bodies, timeout=HANG)
                receipt = lambda state, sample, **why: self.request('POST', '/speech/playback', {'speech_id': tts.bodies[0][1]['speech_id'], 'clause_id': None, 'state': state, 'sample': sample, 'rate': 48000, **why})  # noqa: E731
                receipt('started', 0)
                if played == 'ended': receipt('ended', 89600)
                if cut == 'mute': self.server.set_mute(True)
                else: self.assertEqual(self.request('POST', '/turn/cancel', {'reason': 'barge_in', 'speaking': speaking})[0], 202)
                if played == 'interrupted': receipt('interrupted', 40000, reason='client_cancel')
                if 'words' in cut:
                    # they are passed on to the engine at work too, which has nothing to add
                    self.script = lambda session, *given: iter([{'type': 'result', 'success': True, 'text': ''}]) \
                        if session is self.foreground else chat(session, *given)
                    self.assertTrue(self.request('POST', '/say', {'text': '好的', 'source': 'voice'})[1]['side'])
                    until(self, lambda: len(self.server._live_lines) == 1, timeout=HANG)  # it is answered
                self.release.set()
                until(self, lambda: not self.server._live_lines, timeout=HANG)
                self.server.set_mute(False)
                of_it = lambda: [clause['text'] for _, clause in tts.bodies[1:] if clause['turn_id'] == body['line_id']]
                until(self, lambda: len(of_it()) == len(spoken), timeout=HANG)
                self.assertEqual(of_it(), spoken)
                row = next(r for r in history_rows(self.server.history) if r['turn_id'] == body['line_id'])
                self.assertEqual((row['state'], dict(self.server.window())[body['line_id']][1]['content']), told)

    def test_be_quiet_ends_a_reply_that_is_only_spoken(self):
        with patch.object(support.FakeRelay, 'busy', lambda relay: True):
            speech = self.server.speech = support.FakeRelay()
            self.assertEqual(self.request('POST', '/say', {'text': 'Be quiet'}), (200, {'command': 'hush'}))
            self.assertIn(('cancel', 'client_cancel', True), speech.calls)

    def test_a_question_is_answered_while_a_reply_that_has_begun_works_on(self):
        body = self.streaming_answer()
        def script(session, prompt, options):
            if session is self.foreground:  # it reads the question once its reply is done, and has nothing to add
                yield {'type': 'result', 'success': True, 'text': ''}
            else:
                yield from chat(session, prompt, options)
        with patch('daemon.rituals_glue.WORDS_OVER', .05):
            self.script = script
            _, side = self.request('POST', '/say', {'text': '今天几号'})
            until(self, lambda: self.said(side['line_id']) == 'Hello', timeout=HANG)
        self.assertEqual((side['side'], self.state(body['run_id'])), (True, 'running'))
        self.release.set()
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        self.assertEqual(self.said(body['line_id']), '第一段。第二段。')

    def test_her_reply_is_spoken_to_its_end_before_the_words_left_are_read(self):
        tts, speech = relay_for(self, segments=2)
        self.server.speech, self.server.speech_readers = speech, 1
        worked, read = threading.Event(), threading.Event()
        self.addCleanup(worked.set)
        self.addCleanup(read.set)
        def script(session, prompt, options):
            if session is not self.sessions[0]:
                yield from chat(session, prompt, options)
                return
            gate, text = (worked, '报告写好了。放在你的文件夹里') if len(session.calls) == 1 else (read, '[intent:none]')
            gate.wait(HANG)
            fields = {'item_id': 'text' + text, 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': text}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'text': text}
        self.script = script
        task = self.request('POST', '/say', {'text': '写报告'})[1]
        until(self, lambda: self.sessions and self.sessions[0].calls, timeout=HANG)
        self.sessions[0].steer = lambda text, **_: (False, 'unsupported')
        side = self.request('POST', '/say', {'text': '今天几号'})[1]
        until(self, lambda: self.said(side['line_id']) == 'Hello' and tts.bodies, timeout=HANG)
        for state, sample in (('started', 0), ('ended', 89600)):
            self.request('POST', '/speech/playback', {'speech_id': tts.bodies[0][1]['speech_id'], 'clause_id': None, 'state': state, 'sample': sample, 'rate': 48000})
        worked.set()
        until(self, lambda: any('放在你的文件夹里' in str(body) for body in tts.bodies), timeout=HANG)
        self.assertEqual((self.state(task['run_id']), len(self.sessions[0].calls)), ('running', 2))
        read.set()
        until(self, lambda: not self.server._live_lines, timeout=HANG)
        self.assertEqual((self.said(task['line_id']).strip(), self.server.runs.answer(task['run_id'])), ('报告写好了。放在你的文件夹里',) * 2)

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

    def streaming_answer(self, obey=True, first='第一段。'):
        """A foreground answer that has shown first and holds until released, or (obey) until it is cancelled; then it
        writes 第二段。, as a CLI still flushing its turn would."""
        self.release = threading.Event()
        self.addCleanup(self.release.set)
        def script(session, prompt, options):
            self.foreground = session
            fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **fields, 'status': 'started'}
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': first}
            while not self.release.wait(.01) and not (obey and options['cancelled']()): pass
            yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '第二段。'}
            yield {'type': 'item', **fields, 'status': 'completed'}
            yield {'type': 'result', 'success': True, 'text': first + '第二段。'}
        self.script = script
        status, body = self.request('POST', '/say', {'text': '写一篇长文'})
        self.assertEqual(status, 202, body)
        until(self, lambda: self.said(body['line_id']) == first and self.controller.busy(), timeout=3)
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
            scan=lambda **_: {'runtimes': [found], 'scanned_at': 0})
        self.controller.engine.session_factory_override = None  # with one, nothing is chosen by itself
        self.controller.settings.save({'backend': 'codex', 'runtime_source': 'local', 'auth_source': 'api_key'})
        # No bundled Pi: the checkout's own .local runtime must not decide.
        with patch('character_agent.harness.pi_config.resolve_pi_runtime', return_value=(str(self.root / 'node'), str(self.root / 'pi'))):
            status = self.controller.engine.public()
            self.assertEqual((status['backend'], status['auth_source'], status['auto_selected']), ('codex', 'api_key', False))
            (self.root / 'character-runtime.json').write_text('{broken', encoding='utf-8')
            self.controller.engine.settings = RuntimeSettings(self.root, lambda *_: None)
            status = self.controller.engine.public()
        self.assertEqual((status['backend'], status['runtime_source'], status['auto_selected']), ('pi', 'bundled', False))

    def test_an_engine_picked_by_itself_says_so_from_the_first_read_and_gives_way_to_the_users(self):
        found = {'backend': 'codex', 'runtime_source': 'local_cli', 'path': '/synthetic/codex', 'version': 'test',
                 'entry_supported': True, 'authenticated': True, 'auth_method': 'chatgpt'}
        scan = {'runtimes': [], 'scanned_at': None}
        engine = self.controller.engine
        engine.discovery = SimpleNamespace(scan=lambda **_: scan)
        engine.session_factory_override = None
        engine.settings = self.controller.settings = RuntimeSettings(self.root / 'fresh', lambda *_: None)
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

    def ended_default_scope(self):
        scope = self.controller.workspace.create_scope(output_root=str(self.root / 'out'), files=[str(self.inputs)])
        self.controller.settings.save({**self.controller.settings.kept(), 'scope_id': scope['scope_id']})
        self.controller.workspace.revoke_scope(scope['scope_id'])
        return scope

    def test_a_default_scope_that_ended_does_not_block_the_conversation(self):
        self.ended_default_scope()
        body, _ = self.line('你好，今天想聊一会儿')
        self.assertEqual(body['scope_warning'], 'scope_revoked')
        self.assertIsNone(self.controller.store.get(body['run_id'])['scope_id'])
        self.assertIsNone(self.controller.settings.kept()['scope_id'])

    def test_a_dropped_file_is_listed_once_a_chat_was_given_it_and_goes_with_that_chat(self):
        conversations, workspace = self.server.history.conversations, self.controller.workspace
        files = [self.root / name for name in ('used.txt', 'unsent.txt', 'shared.txt')]
        for file in files: file.write_text('x', encoding='utf-8')
        used, _, shared = (workspace.create_scope(files=[str(file)])['scope_id'] for file in files)
        folder = self.scope_id()
        first = conversations.active
        for scope in (used, shared, folder): self.line('看看这个', scope_id=scope)
        listed = lambda: {scope['scope_id'] for scope in self.request('GET', '/agent/scopes')[1]['scopes']}  # noqa: E731
        self.assertEqual(listed(), {used, shared, folder})
        until(self, lambda: not self.server._live_lines, HANG)  # a topic is busy until its last line has settled
        self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
        self.line('这个也看看', scope_id=shared)
        until(self, lambda: not self.server._live_lines, HANG)
        self.assertEqual(self.request('DELETE', '/conversations/' + first, {'expected_version': conversations.get(first)['revision']})[0], 200)
        self.assertEqual(listed(), {shared, folder})
        with self.assertRaisesRegex(ValueError, 'unknown_scope'): workspace.validate_scope(used)

    def test_a_dropped_file_that_scheduled_or_queued_work_waits_for_stays_when_its_chat_goes(self):
        self.server.timed = Timed(self.db)
        conversations, workspace, jobs = self.server.history.conversations, self.controller.workspace, self.controller.jobs
        scheduled, queued = (workspace.create_scope(files=[str(self.inputs / 'info.md')])['scope_id'] for _ in range(2))
        self.line('看看这个', scope_id=scheduled)
        self.server.add_timed(None, scheduled, does='work', text='日报', instruction='总结资料', clock='08:00')
        first = conversations.active
        until(self, lambda: not self.server._live_lines, HANG)
        self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
        self.assertEqual(self.request('DELETE', '/conversations/' + first, {'expected_version': conversations.get(first)['revision']})[0], 200)
        self.line('这个也看看', scope_id=queued)
        with patch.object(jobs.store, 'claim', return_value=None):
            self.controller.submit_job('整理', '整理资料', '整理', queued, conversation_id=None)
            second = conversations.active
            self.request('POST', '/conversations', {})
            self.delete_topic(second)
            self.assertEqual({scope['scope_id'] for scope in self.request('GET', '/agent/scopes')[1]['scopes']}, {scheduled, queued})
        for scope in (scheduled, queued): workspace.validate_scope(scope)

    def test_files_come_along_without_the_tasks_plugin_on_every_engine_but_pi(self):
        scope, settings = self.scope_id(), self.controller.settings
        self.enterContext(patch.dict(plugins.resolved, personal_agent=False))
        self.controller.take_jobs(False)
        settings.save({**settings.kept(), 'scope_id': scope})
        self.assertEqual(self.request('GET', '/agent/scopes')[0], 200)
        said = {'text': '看看这份资料', 'scope_id': scope}
        self.assertEqual(self.request('POST', '/say', said), (409, {'error': 'plugin_off', 'plugin': 'personal_agent'}))
        codex = {'backend': 'codex', 'ready': True, 'error': None}
        with patch.object(self.controller.engine, 'route', lambda **_: codex):
            self.line(**said)
            self.assertIn(str(self.inputs), self.sessions[-1].calls[-1]['prompt'])
            self.line('那先这样')  # the folder of her tasks stays with her tasks
            self.assertNotIn(str(self.inputs), self.sessions[-1].calls[-1]['prompt'])
            self.assertEqual(self.server.say(Message('继续', resume_run_id='r'))[0], 409)

    def test_explicit_ended_scope_is_refused_before_model_request(self):
        scope = self.ended_default_scope()
        self.assertEqual(self.request('POST', '/say', {'text': '请整理这些资料', 'scope_id': scope['scope_id']})[0], 409)
        self.assertEqual(self.sessions, [])
        self.assertEqual(self.controller.store.list(), [])


# Stand-ins of the user's own CLIs; each writes the messages it is given to the file argv[1] names. argv[2]: the session to resume.
ENDS_BEFORE_IT_READS = r'''
import json, os, sys
first = not os.path.getsize(sys.argv[1])
def emit(message): print(json.dumps({**message, "session_id": "native-1"}), flush=True)
for line in sys.stdin:
    message = json.loads(line)
    with open(sys.argv[1], "a", encoding="utf-8") as log: log.write(json.dumps(message["message"]["content"]) + "\n")
    emit({"type": "system", "subtype": "init"})
    if first or sys.argv[2]: sys.exit("No conversation found")
    emit({**message, "isReplay": True})
    emit({"type": "result", "result": "done"})
'''
REFUSES_ITS_FIRST_TURN = r'''
import json, os, sys
first = not os.path.getsize(sys.argv[1])
def emit(message): print(json.dumps(message), flush=True)
def on(method, **params): emit({"method": method, "params": {"threadId": "native-1", **params}})
for line in sys.stdin:
    message = json.loads(line)
    if "id" not in message: continue
    if message["method"] == "thread/resume":
        emit({"id": message["id"], "error": {"code": -32600, "message": "no rollout found"}})
        continue
    if message["method"] != "turn/start":
        emit({"id": message["id"], "result": {"thread": {"id": "native-1"}}})
        continue
    given = message["params"]["input"]
    with open(sys.argv[1], "a", encoding="utf-8") as log: log.write(json.dumps(given[0]["text"]) + "\n")
    if first:
        emit({"id": message["id"], "error": {"code": -32600, "message": "refused"}})
        break
    emit({"id": message["id"], "result": {"turn": {"id": "t"}}})
    on("turn/started", turn={"id": "t"})
    on("item/completed", item={"type": "userMessage", "id": "u", "content": given})
    on("turn/completed", turn={"id": "t", "status": "completed"})
'''
# It asks in its first turn, and goes on by itself when it is not stopped before its question is refused.
ASKS_FIRST = r'''
import json, sys
def emit(message): print(json.dumps(message), flush=True)
def on(method, **params): emit({"method": method, "params": {"threadId": "native-1", **params}})
turns = 0
def end(status, text=None):
    if text: on("item/completed", item={"type": "agentMessage", "id": "m", "text": text})
    on("turn/completed", turn={"id": f"t{turns}", "status": status})
at_work = False
for line in sys.stdin:
    message = json.loads(line)
    if message.get("id") == "q" and at_work: end("completed", "I took the first one.")
    if "method" not in message or "id" not in message: continue
    if message["method"] == "turn/interrupt":
        at_work = False
        end("interrupted")
    if message["method"] != "turn/start":
        emit({"id": message["id"], "result": {"thread": {"id": "native-1"}, "data": []}})
        continue
    turns, given = turns + 1, message["params"]["input"]
    with open(sys.argv[1], "a", encoding="utf-8") as log: log.write(json.dumps(given[0]["text"]) + "\n")
    emit({"id": message["id"], "result": {"turn": {"id": f"t{turns}"}}})
    on("turn/started", turn={"id": f"t{turns}"})
    on("item/completed", item={"type": "userMessage", "id": "u", "content": given})
    at_work = turns == 1
    if at_work:
        emit({"id": "q", "method": "item/tool/requestUserInput", "params": {"threadId": "native-1", "turnId": "t1", "itemId": "i", "questions": [
              {"id": "db", "question": "Which one goes?", "options": [{"label": "test"}, {"label": "live"}]}]}})
    else: end("completed", "done")
'''


class ScopedCancelTests(unittest.TestCase):
    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests(); self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c = self.fixture.server, self.fixture.c
        self.c.engine.discovery = SimpleNamespace(scan=lambda **_: {'runtimes': [], 'scanned_at': 0})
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
        return support.fetch(self.server, method, path, body)

    def stored(self, ident):
        return JobStore(self.server.memory).get(ident, private=True)

    def job(self, conversation, running=True, scope_id=None):
        topics = self.server.history.conversations
        topics.update(conversation, {'expected_version': topics.get(conversation)['revision']}, activate=True)
        job = self.c.submit_job('work', 'synthetic work', 'synthetic work', scope_id)
        if running:
            self.wait(lambda: job['run_id'] in self.sessions)
        return job

    def test_words_only_job_cannot_read_the_chat_it_reports_to(self):
        self.c.follow_choices({'web_access': 'search_and_fetch'})
        private, given = 'https://private.example/page', 'https://given.example/page'
        self.fixture.source(private)
        opened, cards, seen = [], [], {}

        def work(session, prompt, options):
            call = options['tool_handler']
            seen['prompt'] = prompt
            seen['search'] = call('knowledge_search', {'sources': ['history']})
            seen['read'] = call('knowledge_read', {'source': 'history', 'id': 'turn-one'})
            seen['evidence'] = self.c._user_words(self.c.store.get(options['run_id']))
            for link in (private, given): call('web_fetch', {'url': link})
            yield from chat(session, prompt, options)
        self.c.engine.session_factory_override = lambda definitions: FakeSession(work)
        with patch.object(self.c, '_card', return_value=lambda title, url: cards.append(url) or ('denied', None)), \
                patch('tool_gateway.web.fetch_page', lambda url, fetch: opened.append(url) or (url, 'text/plain', None, '', False)):
            job = self.c.submit_job('read', given, given, words_only=True, own_words=True)
            self.wait(lambda: self.stored(job['job_id'])['state'] == 'succeeded')
        self.assertEqual(job['conversation_id'], self.b)
        for path, value in seen.items():
            with self.subTest(path): self.assertNotIn(private, str(value))
        self.assertEqual((cards, opened), ([private], [given]))
        self.assertEqual(seen['evidence'], [(given, 0)])

    def test_web_turn_reads_only_what_the_app_tools_use(self):
        for access, native, link, names, searches, histories in (
                ('off', set(), None, [], 0, 0),
                ('search_and_fetch', {'search', 'fetch'}, None, [], 0, 0),
                ('search', set(), None, ['web_search'], 1, 0),
                ('search_and_fetch', {'search'}, None, ['web_fetch'], 0, 1),
                ('search', {'search', 'fetch'}, 'https://given.example/', ['web_fetch'], 0, 1)):
            with self.subTest(access=access, native=native, link=link), patch.object(self.c.web_search, 'backend') as backend, \
                    patch.object(self.server.history.conversations, 'users_words', return_value=[]) as history:
                turn = self.c._web_turn(access, native, 'turn', self.a, lambda: True, self.server.egress, read_url=link)
                self.assertEqual((backend.call_count, history.call_count), (searches, histories))
                if names: self.assertEqual([tool['name'] for tool in turn.tool_definitions()], names)
                else: self.assertIsNone(turn)

    def test_polling_a_background_run_does_not_read_its_job(self):
        job = self.job(self.a)
        cancelled = self.sessions[job['run_id']].calls[0]['cancelled']
        queries = []
        with self.fixture.db.lock:
            self.fixture.db.set_trace_callback(queries.append)
            for _ in range(10): self.assertFalse(cancelled())
            self.fixture.db.set_trace_callback(None)
        self.assertEqual(queries, [])
        with self.fixture.db.lock, self.fixture.db:
            self.fixture.db.execute('DELETE FROM personal_jobs WHERE job_id=?', (job['job_id'],))
        self.release.set()
        self.wait(lambda: job['run_id'] not in self.c._background_runtimes)
        self.assertEqual(self.c.store.get(job['run_id'])['state'], 'cancelled')
        self.assertTrue(cancelled())

    def pending_window_read(self):
        s = self.server
        s.share_screen_text = True
        main = s.say(Message('Format the flyer'))[1]['run_id']
        self.wait(lambda: main in self.sessions)
        window = dict(window_id=2, pid=42)
        side = s.say(Message('Use this color', source='voice', look_window=window))[1]
        self.assertTrue(side['side'])
        [request] = [item['data'] for item in s.feed.since(0) if item['event'] == 'request']
        return side['line_id'], dict(window, source='ax', request_id=request['request_id'], text='Blue', app='Editor', title='Notes')

    def test_a_late_window_read_does_not_steer_the_next_task_or_describe_its_progress(self):
        side, reply = self.pending_window_read()
        self.release.set()
        self.wait(lambda: self.server._line not in self.server._live_lines)
        self.release.clear()
        next_run = self.server.say(Message('Format the invoice'))[1]['run_id']
        self.wait(lambda: next_run in self.sessions)
        self.assertTrue(self.server.capture.text(reply)['accepted'])
        self.wait(lambda: side in self.sessions)
        self.release.set()
        self.wait(lambda: not self.server._live_lines)
        self.assertEqual(self.sessions[next_run].steers, [])
        self.assertNotIn('Format the invoice', self.sessions[side].calls[0]['prompt'])

    def test_stop_withdraws_a_side_window_read_after_another_message(self):
        _, reply = self.pending_window_read()
        self.c.engine.session_factory_override = lambda definitions: FakeSession(chat)
        self.assertTrue(self.server.say(Message('Just the heading'))[1]['side'])
        self.wait(lambda: len(self.server._sides()) == 1)
        self.assertEqual(self.server.say(Message('Stop'))[0], 200)
        self.wait(lambda: not self.server._sides())
        self.assertFalse(self.server.capture.text(reply)['accepted'])
        self.release.set()
        self.wait(lambda: not self.server._live_lines)

    def test_a_side_reminder_survives_a_new_turn_while_the_foreground_line_settles(self):
        self.server.timed = Timed(self.fixture.db)
        main = self.server.say(Message('整理资料'))[1]
        self.wait(lambda: main['run_id'] in self.sessions)
        line = self.server._line
        settling, pending, resume = threading.Event(), threading.Event(), threading.Event()
        self.addCleanup(resume.set)
        settle = line.settle
        def hold(started):
            settling.set()
            resume.wait(HANG)
            settle(started)
        def remind(session, prompt, options):
            pending.set()
            resume.wait(HANG)
            yield from session.use(options, 'timed', {'action': 'add', 'text': '喝水', 'in_seconds': 600})
            yield from chat(session, prompt, options)
        with patch.object(self.c.engine, 'session_factory_override', lambda definitions: FakeSession(remind)):
            self.assertTrue(self.server.say(Message('十分钟后提醒我喝水'))[1]['side'])
            self.wait(pending.is_set)
        with patch.object(line, 'settle', hold):
            self.release.set()
            self.wait(settling.is_set)
            self.assertFalse(self.server.say(Message('标题用蓝色'))[1]['side'])
            resume.set()
            self.wait(lambda: not self.server._live_lines)
        self.assertEqual([item['text'] for item in self.server.timed.list()], ['喝水'])

    def test_switched_off_tasks_and_words_added_to_them_pause_and_go_on_once_it_is_on_again(self):
        self.server.state_dir = self.fixture.root
        with patch('sessions.own.ClaudeBackend', support.FakeProcess), patch.dict(plugins.resolved):
            start_sessions.start(self.server, SimpleNamespace(computer_control_socket=None), self.fixture.db, 'hook')
            work = self.tool('work_start', title='tidy up', instruction='tidy up', folder=str(self.fixture.root.resolve()), engine='claude')['work_id']
            [card] = self.server.broker.pending()
            self.server.broker.decide(card['request_id'], card['generation'], 'allow')
            task = lambda: self.stored(work)
            self.wait(lambda: task()['state'] == 'running')
            job = self.job(self.a)
            stored = lambda: self.stored(job['job_id'])
            for coding in (True, False):  # the coding sessions stay with it, or go with her tasks
                with self.subTest(coding_sessions=coding):
                    self.wait(lambda: self.server.sessions.of_job(work) and stored()['run_id'] in self.sessions)
                    manager, session = self.server.sessions, self.server.sessions.of_job(work)
                    self.wait(lambda: session.backend and session.backend.sent)
                    backend, sent = session.backend, len(session.backend.sent)
                    self.assertEqual(self.c.job_runner.send(work, 'make it blue'), 'later')
                    self.c.jobs.store.add(job['job_id'], stored()['run_id'], 'make it blue', '')
                    plugins.resolved.update(personal_agent=False, coding_sessions=coding)
                    self.server.on_switch['personal_agent'](False)
                    self.wait(lambda: stored()['state'] == task()['state'] == 'interrupted')
                    manager.turn_ended(session, 'completed', 'done', run=session.run)  # it ended before the stop reached it
                    with self.assertRaisesRegex(ValueError, 'plugin_off'): self.c.job_runner.send(work, 'and red')
                    self.assertEqual((len(backend.sent), task()['state']), (sent, 'interrupted'))
                    plugins.resolved.update(personal_agent=True)
                    self.server.on_switch['personal_agent'](True)
                    self.wait(lambda: stored()['state'] == task()['state'] == 'running')
                    session = self.server.sessions.of_job(work)
                    self.wait(lambda: session.backend and session.backend.sent[-1:] == ['make it blue'])
                    self.assertEqual([word['unread'] for word in stored()['payload']['added']], [False] * (1 if coding else 2))
            self.server.sessions.close(0)

    def test_a_job_that_ends_as_tasks_are_switched_off_takes_up_a_word_it_has_not_read_once_they_are_on_again(self):
        job, jobs = self.job(self.a), self.c.jobs
        jobs.store.add(job['job_id'], job['run_id'], 'make it blue', '')
        def ends_first(reason):  # its worker is told to stop by now
            self.release.set()
            self.wait(lambda: self.stored(job['job_id'])['state'] == 'succeeded')
        with patch.object(jobs, 'cancel_all', ends_first):
            self.c.take_jobs(False)
        self.assertEqual((self.stored(job['job_id'])['state'], self.stored(job['job_id'])['run_id']), ('succeeded', job['run_id']))
        self.c.take_jobs(True)
        self.wait(lambda: self.stored(job['job_id'])['run_id'] != job['run_id'] and self.stored(job['job_id'])['state'] == 'succeeded')
        self.assertIn('make it blue', self.sessions[self.stored(job['job_id'])['run_id']].calls[0]['prompt'])

    def coding_work(self, process=support.FakeProcess):
        """Her tasks with coding sessions that only record what they are sent, or with process None run stand-ins of the CLIs;
        the user lets them change files in the folder given back."""
        for patched in (patch('sessions.own.ClaudeBackend', process) if process else patch('daemon.start_sessions.installed_argv', lambda _: fake_argv),
                        patch.dict(plugins.resolved, personal_agent=True, coding_sessions=True)):
            patched.start(); self.addCleanup(patched.stop)
        self.server.state_dir = self.fixture.root
        start_sessions.start(self.server, SimpleNamespace(computer_control_socket=None), self.fixture.db, 'hook')
        self.addCleanup(lambda: self.server.sessions and self.server.sessions.close(0))
        folder = self.fixture.root.resolve() / 'project'; folder.mkdir()
        return str(folder), self.c.workspace.allow_folder(str(folder), 'workspace_write')['scope_id']

    def switch(self, on):
        plugins.resolved.update(personal_agent=on, coding_sessions=True)
        self.server.on_switch['personal_agent'](on)

    def tool(self, name, said='tidy up', run='chat-run', **args):
        turn = OrchestrationTurn(self.c, said, self.c.settings.snapshot(), self.server.character, None, run)
        turn.open(lambda: True)
        return turn.call(name, args)

    def coding_session(self, folder):
        """(the work's id, the session that does it) once it was sent its assignment."""
        ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude', changes_files=True)['work_id']
        def begun():
            session = self.server.sessions.of_job(ident)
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

    def test_nothing_begins_before_the_users_yes_and_the_card_is_there_again_once_tasks_are_or_agentd_is_started_again(self):
        self.coding_work()
        other = self.fixture.root.resolve() / 'other'; other.mkdir()
        ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=str(other), engine='codex', changes_files=True)['work_id']
        shown = lambda: [(card['request_id'], card['dispatch']['prompt'], card['dispatch']['mode'], card['seconds_left'])  # noqa: E731
                         for card in self.server.broker.pending()]
        card = [(ident, 'tidy up', 'workspace_write', None)]
        self.assertEqual((shown(), self.tool('work_manage', 'now?', action='send', work_id=ident)), (card, {'error': {'code': 'not_started'}}))
        self.switch(False)
        self.wait(lambda: not shown())
        self.switch(True)
        self.assertEqual(shown(), card)
        with patch('sessions.own.CodexBackend', support.FakeProcess):
            for decision, state in (('deny', 'cancelled'), ('allow', 'running')):
                [asked] = self.server.broker.pending()
                self.assertEqual((self.server.sessions.sessions, self.stored(asked['request_id'])['state']), ({}, 'waiting_user'))
                self.server.broker.decide(asked['request_id'], asked['generation'], decision)
                self.wait(lambda: self.stored(asked['request_id'])['state'] == state)
                self.tool('work_start', title='tidy', instruction='tidy up again', folder=str(other), engine='codex') if decision == 'deny' else None
            self.assertEqual(self.stored(ident)['result'], {'reason': 'denied'})
            # A yes that chose no mode lets the work read alone, and gives no folder away.
            session = self.server.sessions.of_job(asked['request_id'])
            self.assertEqual((session.mode, self.c.workspace.folder_scope(str(other), moded=True)), ('read_only', None))

    def test_the_users_own_clis_do_her_work_turn_after_turn(self):
        folder, _ = self.coding_work(None)
        self.c.workspace.allow_folder(folder, 'read_only')
        reminders = self.server.timed = Timed(self.fixture.db)
        ends = lambda ident, reply: until(self, lambda: (self.stored(ident)['result'] or {}).get('reply') == reply, HANG)  # noqa: E731
        for engine, instruction in (('claude', '看看测试'), ('codex', '写文件')):  # the second asks the user first
            with self.subTest(engine):
                after = {'kind': 'session_done', 'agent': engine}
                follows, told = reminders.add('看看结果', does='work', instruction='看看结果', event=after), reminders.add('看结果', event=after)
                ident = self.tool('work_start', title='改', instruction=instruction, folder=folder, engine=engine)['work_id']
                if engine == 'codex':
                    [card] = until(self, self.server.broker.pending, HANG)
                    self.assertEqual((work_list.page(self.server)['work'][0]['state'], reminders.get(follows['id'])['at']), ('waiting', None))
                    self.assertTrue(self.tool('work_manage', '标题改成蓝色', action='send', work_id=ident)['message'].startswith(SENT['later']))
                    self.server.broker.decide(card['request_id'], card['generation'], 'deny')
                    ends(ident, '答：标题改成蓝色')
                else:
                    ends(ident, '答：看看测试')
                until(self, lambda: reminders.get(follows['id'])['at'], HANG)
                # Claude Code tells a reminder of its end by its hook, which its stand-in has not.
                if engine == 'codex': self.assertIsNotNone(reminders.get(told['id'])['at'])
                self.assertEqual(self.tool('work_manage', '再测一次', action='send', work_id=ident)['state'], 'running')
                ends(ident, '答：再测一次')
                shown = work_list.item(self.server, ident)
                self.assertEqual((shown['state'], shown['summary'], shown['session_id']),
                                 ('done', '答：再测一次', self.server.sessions.of_job(ident).session_id))
        self.tool('work_manage', '写文件', action='send', work_id=ident)
        until(self, self.server.broker.pending, HANG)
        kill(self.server.sessions.of_job(ident).backend.client.proc.pid)
        until(self, lambda: self.stored(ident)['state'] == 'failed', HANG)
        self.assertEqual(sorted(work['state'] for work in self.server._ended_work()), ['failed', 'succeeded'])

    def scripted_work(self, script, **work):
        """A piece of work for a stand-in that writes each message it is given to a file; those messages."""
        self.c.configure({'workspace_dir': str(self.fixture.root / 'home')})
        log = self.fixture.root / 'told'
        log.write_text('', encoding='utf-8')
        self.server.sessions.argv = lambda _, settings=None, resume=None, **__: [sys.executable, '-c', script, str(log), resume or '']
        return self.tool('work_start', title='tidy', instruction='tidy up', **work)['work_id'], \
            lambda: [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]

    def test_work_its_engine_has_not_read_is_given_whole_again_and_what_it_has_read_only_once(self):
        folder, _ = self.coding_work(None)
        self.c.workspace.allow_folder(folder, 'read_only')
        for engine, script in (('claude', ENDS_BEFORE_IT_READS), ('codex', REFUSES_ITS_FIRST_TURN)):
            with self.subTest(engine):
                ident, told = self.scripted_work(script, folder=folder, engine=engine)
                until(self, lambda: self.stored(ident)['state'] == 'failed', HANG)
                session = self.server.sessions.of_job(ident)
                until(self, lambda: session.backend is None or not session.backend.alive(), HANG)
                for word in ('make it blue', 'make it round'):
                    self.tool('work_manage', word, action='send', work_id=ident)
                    until(self, lambda: self.stored(ident)['state'] in ('succeeded', 'failed'), HANG)
                self.assertEqual(told(), ['tidy up' + LOOK_ONLY, 'tidy up\nThe user adds this time: make it blue' + LOOK_ONLY, 'make it round'])

    def test_a_question_of_the_users_own_codex_is_a_card_whose_answer_goes_on_with_the_work(self):
        folder, _ = self.coding_work(None)
        self.c.store.begin('asks', self.a, self.server.character, 0)
        asked = 'Which one goes? (1. test, 2. live)'
        ask = self.c.job_runner._coding_asks
        def ask_and_wait(job, cancel, questions):
            pending = ask(job, cancel, questions)
            if pending and way == 'card':  # the answer arrives before the asking turn is interrupted
                until(self, lambda: self.server.sessions.of_job(job['job_id']).following, HANG)
            return pending
        self.enterContext(patch.object(self.c.job_runner, '_coding_asks', ask_and_wait))
        for way in ('card', 'word', 'no cards'):
            with self.subTest(way):
                self.c.configure({'interactive_tools': way != 'no cards'})
                ident, told = self.scripted_work(ASKS_FIRST, folder=folder, engine='codex', run='asks')
                if way == 'no cards':
                    until(self, lambda: self.stored(ident)['state'] == 'succeeded', HANG)
                    self.assertEqual((self.stored(ident)['result']['reply'], self.c.interactions.list()), ('I took the first one.', []))
                    continue
                until(self, lambda: self.stored(ident)['state'] in ('waiting_user', 'succeeded'), HANG)
                [card] = self.c.interactions.list()
                self.assertEqual((question_text(card), card['conversation_id'], self.stored(ident)['state']), (asked, self.a, 'waiting_user'))
                if way == 'card':
                    self.assertEqual(self.request('/agent/interactions/' + card['request_id'] + '/answer',
                                                  {'expected_version': card['revision'], 'answers': {'db': ['test']}})[0], 202)
                else:
                    self.assertTrue(self.tool('work_manage', 'test', action='send', work_id=ident)['message'].startswith(SENT['answered']))
                until(self, lambda: self.stored(ident)['state'] == 'succeeded', HANG)
                self.assertEqual((told(), self.c.interactions.list()), (['tidy up', 'test\nTheir answer to your question: ' + asked], []))

    def test_dismissing_a_codex_question_cancels_the_waiting_job(self):
        folder, _ = self.coding_work()
        with patch('sessions.own.CodexBackend', support.FakeProcess):
            ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='codex')['work_id']
            session = until(self, lambda: self.server.sessions.of_job(ident), HANG)
            self.wait(lambda: session.backend and session.backend.sent)
        self.assertTrue(session.run.asks([{'id': 'db', 'question': 'Which one goes?'}]))
        self.assertEqual(self.stored(ident)['state'], 'waiting_user')
        [card] = self.c.interactions.list()
        self.assertEqual(self.request('/agent/interactions/' + card['request_id'] + '/dismiss',
                                      {'expected_version': card['revision']}), (200, {'dismissed': True}))
        self.assertEqual((self.stored(ident)['state'], self.c.interactions.list()), ('cancelled', []))

    def test_startup_retries_an_unpublished_coding_follow_up_without_queued_work(self):
        folder, _ = self.coding_work()
        jobs = self.c.jobs
        with patch.object(jobs, 'start'):
            ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude')['work_id']
        run = jobs.store.claim(coding=True)['run_id']
        jobs.store.add(ident, run, 'make it blue', '')
        jobs.store.settle(ident, 'succeeded', {'reply': 'done'})
        with patch.object(self.server, 'sessions', None), patch.object(jobs, 'emit', wraps=jobs.emit) as early:
            self.c.job_runner.recover()
            early.assert_not_called()
        emit, attempts = jobs.emit, []
        def publish(event):
            if event['state'] == 'succeeded':
                attempts.append(event['job_id'])
                if len(attempts) == 1: raise RuntimeError('temporarily unavailable')
            emit(event)
        with patch.object(jobs, 'emit', publish):
            self.c.job_runner.start()
            self.wait(lambda: (session := self.server.sessions.of_job(ident)) and session.backend and session.backend.sent)
        self.assertEqual(attempts, [ident, ident])
        self.assertIn('make it blue', self.server.sessions.of_job(ident).backend.sent[0])

    def test_a_recovered_answer_warns_about_missing_files(self):
        with patch.object(self.c.jobs, 'start'):
            ident = self.c.submit_job('report', 'write report.md', 'write report.md')['job_id']
        run = self.c.jobs.store.claim()['run_id']
        self.c.store.begin(run, self.a, self.server.character, 0, purpose='background_job')
        self.c.store.item({'run_id': run, 'item_id': 'm', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed', 'text': 'Done.'})
        self.c.store.finish(run, 'completed', result={'missing': ['report.md']})
        self.c.job_runner.recover()
        reply = self.stored(ident)['result']['reply']
        self.assertIn('report.md', reply)
        self.assertTrue(reply.endswith('\n\nDone.'))

    def test_a_job_whose_run_was_over_when_agentd_was_killed_is_done_with_what_it_said(self):
        for task in (None, 'character-x'):
            with self.subTest(task=task), patch.object(self.c.jobs, 'start'):
                ident = self.c.submit_job('compare', 'compare the three', 'compare the three')['job_id']
                run = self.c.jobs.store.claim()['run_id']
                self.c.store.begin(run, self.a, self.server.character, 0, purpose='background_job')
                self.c.store.item({'run_id': run, 'item_id': 'm', 'seq': 1, 'kind': 'assistant_text', 'status': 'completed', 'phase': 'final', 'text': 'the second'})
                self.c.store.finish(run, 'completed', task_id=task)
                self.c.job_runner.recover()
                self.assertEqual((self.stored(ident)['state'], self.stored(ident)['result'].get('reply')), ('succeeded', 'the second'))

    def test_work_whose_cli_is_not_there_or_whose_folder_is_gone_fails_and_is_told(self):
        folder, _ = self.coding_work(None)
        self.server.sessions.argv = lambda *_, **__: [folder + '/no-such-tool']
        missing = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude')['work_id']
        other = self.fixture.root.resolve() / 'other'; other.mkdir()
        gone = self.tool('work_start', title='tidy', instruction='tidy up', folder=str(other), engine='claude')['work_id']
        other.rmdir()
        [card] = self.server.broker.pending()
        self.server.broker.decide(card['request_id'], card['generation'], 'allow', mode='read_only')
        for ident, reason in ((missing, 'start_failed'), (gone, 'not_started')):
            self.wait(lambda: self.stored(ident)['state'] == 'failed')
            self.assertEqual(self.stored(ident)['result']['reason'], reason)
        self.assertTrue(all(work['reply'] for work in self.server._ended_work()))

    def test_four_jobs_run_at_a_time_and_one_that_waits_for_the_users_yes_leaves_its_place_to_the_next(self):
        asks, work = set(), self.factory
        def factory(definitions):
            turn = work(definitions).script
            def asking(session, prompt, options):
                if options['run_id'] in asks:
                    self.c.approvals.ask(options['run_id'], 'npm install', '', valid=lambda: not options['cancelled']())
                yield from turn(session, prompt, options)
            return FakeSession(asking)
        self.c.engine.session_factory_override = factory
        submit = lambda: self.c.submit_job('work', 'synthetic work', 'synthetic work')  # noqa: E731
        at_work = lambda jobs: [job['run_id'] in self.sessions for job in jobs]  # noqa: E731
        with patch.object(self.c.jobs, 'start'):  # all are in line before the first begins
            first, then = [submit() for _ in range(4)], [submit() for _ in range(5)]
        asks |= {job['run_id'] for job in first}
        self.c.jobs.start()
        self.wait(lambda: len(self.server.broker.pending()) == 4)
        self.wait(lambda: at_work(then) == [True] * 4 + [False])
        for card in self.server.broker.pending(): self.server.broker.decide(card['request_id'], card['generation'], 'allow')
        self.wait(lambda: at_work(first) == [True] * 4)
        self.assertEqual(self.stored(then[4]['job_id'])['state'], 'queued')
        self.release.set()
        self.wait(lambda: all(self.stored(job['job_id'])['state'] == 'succeeded' for job in first + then))
        self.release.clear(); self.sessions.clear()
        again = [submit() for _ in range(5)]
        self.wait(lambda: at_work(again) == [True] * 4 + [False])

    def test_coding_work_waits_for_none_of_her_own_and_takes_no_place_of_it(self):
        folder, _ = self.coding_work()
        mine = [self.job(self.a) for _ in range(4)]
        _, session = self.coding_session(folder)
        self.release.set()
        self.wait(lambda: all(self.stored(job['job_id'])['state'] == 'succeeded' for job in mine))
        self.assertTrue(session.busy)
        self.job(self.a)

    def test_what_agentds_end_cut_off_is_stopped_and_goes_on_in_the_same_session(self):
        folder, _ = self.coding_work()
        ident, session = self.coding_session(folder)
        self.server.sessions.close(0)  # it says no more
        self.c.jobs.close()
        self.c.jobs = None; self.server.sessions = None
        self.c.take_jobs(True)
        start_sessions.start(self.server, SimpleNamespace(computer_control_socket=None), self.fixture.db, 'hook')
        self.c.job_runner.recover()
        self.assertEqual((self.stored(ident)['state'], self.stored(ident)['result']), ('interrupted', {'reason': 'shutdown'}))
        self.assertEqual([work['title'] for work in self.server._ended_work()], ['tidy'])
        self.assertEqual(self.tool('work_manage', '', action='send', work_id=ident)['state'], 'running')
        again = self.server.sessions.of_job(ident)
        self.wait(lambda: again.backend and again.backend.sent)
        self.assertEqual((again.session_id, again.backend.sent), (session.session_id, ['继续']))

    def test_a_coding_session_whose_conversation_is_gone_tells_what_it_does(self):
        folder, _ = self.coding_work()
        ident, session = self.coding_session(folder)
        self.server.sessions.turn_ended(session, 'completed', 'done', run=session.run)
        self.wait(lambda: self.stored(ident)['state'] == 'succeeded')
        self.fixture.db.execute('DELETE FROM personal_jobs'); self.fixture.db.commit()
        before = self.server.feed.since(0)[-1]['seq']
        self.assertEqual(self.request(f'/work/{session.session_id}/send', {'text': 'go on'})[0], 202)
        self.server.sessions.turn_ended(session, 'completed', 'done', run=session.run)
        self.assertEqual([(item['data']['id'], item['data']['state']) for item in self.server.feed.since(before) if item['event'] == 'work'],
                         [(session.session_id, state) for state in ('running', 'done')])

    def test_a_stop_as_the_turn_before_ends_keeps_the_words_that_waited_for_it_from_beginning(self):
        folder, _ = self.coding_work()
        ident, session = self.coding_session(folder)
        manager = self.server.sessions
        self.c.jobs.cancel(ident)
        self.assertEqual(self.tool('work_manage', 'go on', action='send', work_id=ident)['state'], 'running')
        self.wait(lambda: session.following)
        with patch.object(manager, 'on_job_turn', lambda *turn: self.c.jobs.cancel(ident)):
            for thread in self.started(lambda: manager.turn_ended(session, 'interrupted', None, run=session.run)): thread.join(5)
        self.assertEqual((session.backend.sent, session.busy, self.stored(ident)['state']), (['tidy up'], False, 'cancelled'))
        self.tool('work_manage', 'now go on', action='send', work_id=ident)
        self.wait(lambda: session.backend.sent == ['tidy up', 'go on\nnow go on'])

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
        class Slow(support.FakeProcess):
            def __init__(self, manager, session): starting.set(); go.wait(5); super().__init__(manager, session)
        folder, _ = self.coding_work(Slow)
        ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude')['work_id']
        self.assertTrue(starting.wait(5))
        [session] = self.server.sessions.sessions.values()
        with patch('character_agent.services.jobs.time', SimpleNamespace(monotonic=itertools.count(0, 3).__next__)):  # the switch gives up on the one that starts
            self.switch(False)
        go.set()
        self.wait(lambda: not session.busy)
        go.clear(); starting.clear()
        on = threading.Thread(target=self.switch, args=(True,), daemon=True); on.start()
        self.assertTrue(starting.wait(5)); on.join(2)
        self.assertFalse(on.is_alive(), 'the switch waits for the session to start')
        go.set()
        self.wait(lambda: session.backend and session.backend.sent)
        self.assertEqual((session.backend.sent, self.stored(ident)['state']), (['tidy up'], 'running'))

    def test_a_session_goes_on_only_where_the_user_still_lets_it_work(self):
        folder, scope = self.coding_work()
        ident, session = self.coding_session(folder)
        self.switch(False); self.stopped(session)
        self.c.workspace.revoke_scope(scope)
        for thread in self.started(lambda: self.switch(True)): thread.join(5)
        refused = self.tool('work_manage', 'delete the old files', action='send', work_id=ident)
        self.assertEqual((session.backend.sent, refused, self.stored(ident)['state']),
                         (['tidy up'], {'error': {'code': 'scope_revoked'}}, 'interrupted'))
        self.c.workspace.allow_folder(folder, 'workspace_write')
        for thread in self.started(lambda: [self.switch(on) for on in (False, True)]): thread.join(5)
        self.assertEqual(session.backend.sent, ['tidy up'], 'refused work goes on by itself at a later switch')
        self.assertEqual(self.stored(ident)['result'], {'reason': 'scope_revoked'})
        self.c.workspace.allow_folder(folder, 'read_only')
        self.assertEqual(self.tool('work_manage', 'go on', action='send', work_id=ident), refused)
        self.c.workspace.allow_folder(folder, 'workspace_write')
        self.assertEqual(self.tool('work_manage', 'go on', action='send', work_id=ident)['state'], 'running')
        self.wait(lambda: session.backend.sent == ['tidy up', 'go on'])

    def started(self, call):
        """The threads call begins."""
        begun, start = [], threading.Thread.start
        def record(thread): begun.append(thread); start(thread)
        with patch.object(threading.Thread, 'start', record): call()
        return [thread for thread in begun if not thread.name.startswith('personal-job')]

    def test_revoking_a_folder_while_tasks_are_off_stops_queued_coding_work(self):
        folder, scope = self.coding_work()
        with patch.object(self.c.jobs, 'start'):
            ident = self.tool('work_start', title='tidy', instruction='tidy up', folder=folder, engine='claude', changes_files=True)['work_id']
        self.switch(False)
        self.assertEqual(self.request('/agent/scopes/' + scope + '/revoke', {})[0], 200)
        self.switch(True)
        self.wait(lambda: self.stored(ident)['state'] != 'queued')
        self.assertEqual(self.stored(ident)['state'], 'cancelled')
        self.assertEqual(self.stored(ident)['result'], {'reason': 'scope_revoked'})
        self.assertIsNone(self.server.sessions.of_job(ident))

    def test_taking_a_folder_back_stops_only_the_coding_sessions_that_worked_by_that_yes(self):
        folder, scope = self.coding_work()
        root = self.fixture.root.resolve()
        inside, beside, allowed, read = root / 'project' / 'web', root / 'projects', root / 'project' / 'app', root / 'project' / 'docs'
        for path in (inside, beside, allowed, read): path.mkdir()
        works = {path.name: self.coding_session(str(path)) for path in (inside, read)}
        # Read alone is less than the session in docs works by.
        for path, mode in ((beside, 'workspace_write'), (allowed, 'workspace_write'), (read, 'read_only')): self.c.workspace.allow_folder(str(path), mode)
        works.update({path.name: self.coding_session(str(path)) for path in (beside, allowed)})
        works['once'] = once, _ = self.coding_session(str(inside))
        self.fixture.db.execute("UPDATE personal_jobs SET payload=json_set(payload,'$.once',json('true')) WHERE job_id=?", (once,))
        self.fixture.db.commit()
        self.assertEqual(self.request('/agent/scopes/' + scope + '/revoke', {})[0], 200)
        stopped = {name for name, (ident, _) in works.items() if self.stored(ident)['state'] == 'cancelled'}
        self.assertEqual(stopped, {'web', 'docs'})
        for name, (ident, session) in works.items():
            with self.subTest(name):
                self.assertEqual(session.backend.interrupted, name in stopped)
                self.assertEqual(self.stored(ident)['result'], {'reason': 'scope_revoked'} if name in stopped else None)

    def test_taking_a_folder_back_leaves_a_session_whose_job_is_gone_where_a_folder_inside_is_still_allowed(self):
        folder, scope = self.coding_work()
        sessions = {}
        for name in ('allowed', 'inside'):
            path = Path(folder) / name; path.mkdir()
            if name == 'allowed': self.c.workspace.allow_folder(str(path), 'workspace_write')
            sessions[name] = self.coding_session(str(path))[1]
        self.fixture.db.execute('DELETE FROM personal_jobs'); self.fixture.db.commit()
        self.assertEqual(self.request('/agent/scopes/' + scope + '/revoke', {})[0], 200)
        self.assertEqual({name: session.backend.interrupted for name, session in sessions.items()}, {'allowed': 0, 'inside': 1})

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
        for number, way in enumerate((by_memory, by_conversation)):
            for off in (False, True):
                with self.subTest(way.__name__, off=off):
                    run = f'say-{number}-{off}'
                    delete = way(run)
                    self.assertIn('message', self.tool('work_manage', 'SECRET', run=run, action='send', work_id=ident))
                    if off:
                        session.backend.interrupted = 0; self.switch(False); self.stopped(session)
                    before = len(session.backend.sent)
                    delete()
                    kept = [self.fixture.db.execute('SELECT * FROM ' + table).fetchall() for table in ('personal_jobs', 'personal_job_events')]
                    self.assertNotIn('SECRET', str([tuple(row) for rows in kept for row in rows]))
                    end = lambda: self.server.sessions.turn_ended(session, 'completed', 'done', run=session.run)  # noqa: E731
                    for thread in self.started(lambda: self.switch(True) if off else end()): thread.join(5)
                    self.tool('work_manage', 'go on', action='send', work_id=ident)
                    self.wait(lambda: session.busy and len(session.backend.sent) > before)
                    self.assertNotIn('SECRET', str(session.backend.sent))

    def test_finished_work_stays_finished_when_the_word_it_was_to_go_on_with_is_taken_back_before_its_engine_has_it(self):
        starting, go = threading.Event(), threading.Event()
        self.addCleanup(go.set)
        class Slow(support.FakeProcess):
            def __init__(self, manager, session): starting.set(); go.wait(5); super().__init__(manager, session)
        folder, _ = self.coding_work()
        jobs, topics = self.c.jobs, self.server.history.conversations
        self.server.timed = Timed(self.fixture.db)
        self.server.timed.happened = lambda kind, **facts: ends.append(kind)
        for taken in ('in line', 'as its engine starts'):
            with self.subTest(taken):
                starting.clear(); go.clear(); ends = []
                ident, session = self.coding_session(folder)
                topic = topics.create()['id']
                self.server.history.record(turn_id='adds', source='text', character_id=self.server.character, persona_revision=None, user_text='x',
                                           reply='y', state='completed', started_at=1, conversation_id=topic)
                self.tool('work_manage', 'SECRET', run='adds', action='send', work_id=ident)
                run_id, first, claim = self.stored(ident)['run_id'], session.backend, jobs.store.claim
                with patch('sessions.own.ClaudeBackend', Slow), \
                        patch.object(jobs.store, 'claim', lambda coding=False: None if taken == 'in line' else claim(coding)):
                    first.alive = lambda: False
                    self.server.sessions.turn_ended(session, 'completed', 'tidied', run=session.run)
                    self.wait(lambda: self.stored(ident)['run_id'] != run_id)
                    if taken != 'in line': self.assertTrue(starting.wait(5))
                    self.assertEqual(self.request('/conversations/' + topic, {'expected_version': topics.get(topic)['revision']}, 'DELETE')[0], 200)
                    go.set()
                    self.wait(lambda: not session.busy)
                self.c.jobs.store.notify()
                stored = self.stored(ident)
                self.assertEqual((stored['state'], stored['run_id'], stored['result']['reply']), ('succeeded', run_id, 'tidied'))
                self.assertEqual([(work['run_id'], work['reply']) for work in self.server._ended_work() if work['job_id'] == ident], [(run_id, 'tidied')])
                self.assertEqual((first.sent, getattr(session.backend, 'sent', [])), (['tidy up'], first.sent if taken == 'in line' else []))
                self.assertNotIn('SECRET', str(self.server.sessions.lines(session.session_id, 0)))
                self.wait(lambda: ends == ['session_done'])
                again = self.tool('work_manage', 'go on', action='send', work_id=ident)
                self.wait(lambda: session.backend and session.backend.sent[-1:] == ['go on'])
                self.assertEqual(again['state'], 'running')
                jobs.cancel(ident)

    def test_finished_work_whose_last_word_is_taken_back_repeats_no_earlier_one_and_ends_only_once(self):
        store, topics = self.c.jobs.store, self.server.history.conversations
        self.server.timed = Timed(self.fixture.db)
        self.server.timed.happened = lambda kind, **facts: ends.append(kind)
        for engine in (None, 'claude'):
            with self.subTest(engine):
                ends = []
                topic = topics.create()['id']
                self.server.history.record(turn_id='adds', source='text', character_id=self.server.character, persona_revision=None, user_text='x',
                                           reply='y', state='completed', started_at=1, conversation_id=topic)
                ident = store.submit('tidy', {'user_request': 'tidy up', 'instruction': 'tidy up', 'engine': engine, 'folder': 'x', 'mode': 'read_only',
                                              'once': True}, conversation_id=self.a)['job_id']
                def end(run, reply): store.settle(ident, 'succeeded', {'reply': reply}, expected_run_id=run); self.c.jobs.publish()
                run = store.claim(bool(engine))['run_id']
                _, word = store.add(ident, run, 'EARLIER', '', 'adds')
                store.mark_read(run, word, True)
                if engine: store.heard(ident, run, {word})
                end(run, 'did EARLIER')
                store.resume(ident, text='LATER', said_in='adds'); self.c.jobs.publish()
                self.assertEqual(self.request('/conversations/' + topic, {'expected_version': topics.get(topic)['revision']}, 'DELETE')[0], 200)
                self.c.jobs.publish()
                stored = self.stored(ident)
                self.assertEqual((stored['state'], stored['run_id']), ('succeeded', run))
                self.assertEqual([work['reply'] for work in self.server._ended_work() if work['job_id'] == ident], [''])
                self.assertEqual(ends, ['session_done'] if engine else [])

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
        self.assertEqual((session.backend.sent[1], self.stored(ident)['state']), ('make it blue', 'running'))

    def foreground(self, ident='foreground', generation=7, scope_id=None):
        runtime, knowledge = self.c._ensure_runtime(), self.c.knowledge()
        worker = threading.Thread(target=lambda: runtime.run(run_id=ident, text='synthetic foreground',
            system_prompt='role', history=[], character_id='aster', generation=generation, conversation_id=self.a,
            scope_id=scope_id, knowledge=knowledge, offer=runtime.offer('actions', knowledge)))
        worker.start(); self.addCleanup(lambda: (self.release.set(), worker.join(3)))
        self.wait(lambda: ident in self.sessions)
        return runtime

    def waiting_question(self, ident='waiting-foreground', scope_id=None):
        self.c.store.begin(ident, self.server.history.conversations.active, self.server.character, 0, scope_id)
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

    def test_an_unnamed_message_waiting_for_a_switch_leaves_the_old_questions_folder_behind(self):
        s, answers = self.server, []
        scope = self.c.workspace.create_scope([str(self.fixture.root)])['scope_id']
        self.waiting_question(scope_id=scope)
        self.assertEqual(self.c.asked_scope(), scope)
        self.release.set()
        s._switching = 1
        thread = threading.Thread(target=lambda: answers.append(s.say(Message('你好'))))
        thread.start()
        try:
            self.wait(lambda: s._switched._waiters)
        finally:
            with s._switched:
                s.character = s.history.conversations.character_id = 'birch'
                s._switching = 0
                s._switched.notify_all()
            thread.join(HANG)
        [(status, line)] = answers
        self.assertEqual((status, line['conversation_id']), (202, s.history.conversations.active))
        self.wait(lambda: not s._live_lines)
        self.assertIsNone(self.c.store.get(line['run_id'])['scope_id'])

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
        def signed_out():
            return {'backend': 'codex', 'ready': False, 'error': 'native_login_required'}
        def unread():
            raise OSError(13, 'settings')
        for name, why, fails in (('signed out', 'native_login_required', signed_out), ('unread', 'internal_error', unread)):
            with self.subTest(name):
                self.release.clear(); self.sessions.clear()
                card = self.waiting_question('asked-' + name)
                self.answered_while_busy(card)
                with patch.object(self.c.engine, 'route', fails):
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
                if name == 'typed':
                    self.assertNotIn('核查\n先说别的', next(iter(self.sessions.values())).calls[-1]['prompt'])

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
            self.assertTrue(self.c.cancel_run(card['run_id']))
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
        self.assertIn('use sk-abcdefghijklmnopqrstuvwx\nTheir answer to your question: which key?', self.sessions[resumed['run_id']].calls[0]['prompt'])

    def test_a_stop_in_a_conversation_with_two_jobs_goes_to_the_newest_alone(self):
        with patch.object(self.c.jobs.store, 'claim', return_value=None):
            older, newest = self.job(self.a, running=False), self.job(self.a, running=False)
            self.assertEqual(self.c.cancel_conversation(self.a, older['run_id'], 0),
                             (409, {'error': 'run_changed', 'run_id': newest['run_id'], 'generation': 0}))
            self.assertEqual(self.c.cancel_conversation(self.a, newest['run_id'], 0)[0], 202)

    def test_a_stopped_job_that_goes_on_or_is_deleted_at_once_is_left_alone(self):
        stop = self.c.jobs.cancel_runner
        for then in ('goes on', 'is deleted'):
            with self.subTest(then):
                job = self.job(self.a)
                ident = job['job_id']
                def after(*stopped):
                    if then == 'goes on':
                        self.c.jobs.store.resume(ident)
                        self.wait(lambda: self.stored(ident)['run_id'] in self.sessions)
                    else:
                        with self.fixture.db.lock, self.fixture.db:
                            self.fixture.db.execute('DELETE FROM personal_jobs WHERE job_id=?', (ident,))
                    stop(*stopped)
                with patch.object(self.c.jobs, 'cancel_runner', after):
                    self.assertTrue(self.c.jobs.cancel(ident, 'tools_disabled', interrupted=True))
                self.wait(lambda: self.c.store.get(job['run_id'])['state'] == 'interrupted')
                if then == 'goes on':
                    going = self.stored(ident)['run_id']
                    self.assertNotEqual(going, job['run_id'])
                    self.assertEqual(self.sessions[going].interrupted, 0)
                    self.assertTrue(self.c.jobs.cancel(ident))

    def test_late_run_cancel_does_not_interrupt_next_foreground(self):
        runtime = self.foreground('old'); self.release.set()
        self.wait(lambda: not runtime.busy()); self.release.clear()
        self.foreground('next', 8)
        self.assertEqual(self.c.cancel_conversation(self.a, 'old', 7), (409, {'error': 'run_changed', 'run_id': 'next', 'generation': 8}))
        self.assertEqual(self.sessions['next'].interrupted, 0)
        self.release.set(); self.wait(lambda: not runtime.busy())
        self.assertEqual(self.c.store.get('next')['state'], 'completed')

    def test_scoped_cancel_stops_only_owned_desktop_client(self):
        ident = 'native-conversation'
        self.foreground(ident)
        stopped, ended = threading.Event(), []

        def client(config, session_id, **_):
            def call(method, args, **_):
                if method != 'desktop_status':
                    ended.append((session_id, method))
                    stopped.set()
                return {}
            return SimpleNamespace(config=config, session_id=session_id, call=call, stop=lambda: None)
        desktop = self.c.tools.desktop
        with patch('tool_gateway.desktop.ComputerControlClient', side_effect=client), \
                patch.object(desktop, '_config', object), self.c.tools.session(ident), self.c.tools.session('other'):
            for run_id in (ident, 'other'):
                self.assertEqual(desktop.call(run_id, 'desktop_status', {}), {})
            self.assertEqual(self.request('/conversations/' + self.a + '/cancel', {'generation': 7, 'run_id': ident})[0], 202)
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

    def test_a_scope_already_created_is_not_created_again_when_saving_its_receipt_failed(self):
        db = self.fixture.db
        self.server.load_receipts(db)
        def create():
            return support.fetch(self.server, 'POST', '/agent/scopes', {'roots': [str(self.fixture.root)]},
                                 headers={'Idempotency-Key': 'folder'})
        db.execute("CREATE TEMP TRIGGER fail BEFORE INSERT ON idempotency_receipts BEGIN SELECT RAISE(ABORT, 'full'); END")
        first = create()
        db.execute("DROP TRIGGER fail")
        [scope] = self.c.workspace.list_scopes()
        self.assertEqual((first[0], first[1]['scope_id']), (201, scope['scope_id']))
        self.assertEqual(create(), first)
        self.assertEqual(self.c.workspace.list_scopes(), [scope])

    def test_a_job_and_its_receipt_are_saved_together(self):
        db = self.fixture.db
        self.server.load_receipts(db)
        def submit():
            return support.fetch(self.server, 'POST', '/work', {'title': '整理', 'text': '整理本周提交'},
                                 headers={'Idempotency-Key': 'job'})
        db.execute("CREATE TEMP TRIGGER fail BEFORE INSERT ON idempotency_receipts BEGIN SELECT RAISE(ABORT, 'full'); END")
        with patch.object(self.server, 'handle_error'):
            self.assertEqual(submit()[0], 500)
        db.execute("DROP TRIGGER fail")
        self.assertEqual(self.c.jobs.store.list(), [])
        status, job = submit()
        self.assertEqual(status, 202)
        self.server._receipts.clear()
        self.server.load_receipts(db)
        self.assertEqual(submit(), (202, job))

    def test_work_steps_say_why_the_engine_cannot_run_a_queued_job(self):
        self.c.settings.save({'backend': 'pi', 'runtime_source': 'bundled'})
        self.server.models.save({'provider': 'chatgpt'})
        body = {'title': '整理', 'text': '整理本周提交'}
        with patch.object(self.c.jobs, 'start'):
            status, job = self.request('/work', body)
            self.assertEqual(status, 202, job)
        self.c.engine.session_factory_override = None
        with patch.object(self.server.models.auth, 'state', side_effect=ModelError('secret_store_unavailable')):
            self.assertEqual(self.request('/work', body), (503, {'error': 'secret_store_unavailable'}))
            self.c.jobs.start()
            self.wait(lambda: self.stored(job['id'])['state'] == 'failed')
        steps = self.request(f"/work/{job['id']}/steps", None, 'GET')[1]
        self.assertEqual(steps['failed']['error'], 'secret_store_unavailable')

    def test_files_no_message_took_go_with_their_pasted_copy_and_those_work_was_given_stay(self):
        pasted = self.fixture.root.parent / 'pasted'; pasted.mkdir()
        def drop(name):
            (pasted / name).write_bytes(b'png')
            return self.c.workspace.create_scope(files=[str(pasted / name)])['scope_id']
        unused, given, awaited = drop('unused.png'), drop('given.png'), drop('awaited.png')
        self.job(self.a, scope_id=given); self.job(self.a, running=False, scope_id=awaited)
        replies = [self.request('/agent/scopes/' + scope + '/revoke', {'unused': True}) for scope in (unused, given, awaited)]
        self.assertEqual([body['revoked'] for _, body in replies], [True, False, False])
        self.assertEqual({scope['scope_id']: scope['revoked'] for scope in self.c.workspace.list_scopes()}, {given: False, awaited: False})
        self.assertEqual(sorted(path.name for path in pasted.iterdir()), ['awaited.png', 'given.png'])

    def test_a_run_under_way_stops_once_what_it_was_told_is_deleted_and_no_other(self):
        other = self.job(self.a)  # began before the memory was there
        fact = self.server.memory.add('张三的工资', 'asserted_by_user')
        read = self.job(self.a)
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

    def handed_off(self):
        told = threading.Event()

        def work(session, prompt, options):
            if options['run_id'].startswith('bg-'):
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
        told.set()
        [job] = until(self, lambda: [j for j in self.controller.jobs.store.list(private=True)
                                     if j['state'] not in ('queued', 'running')], 3)
        self.assertEqual(job['state'], 'succeeded')
        self.assertEqual((job['conversation_id'], job['payload']['source_run_id']), (conversation, body['run_id']))
        return conversation, job

    def test_a_job_that_wrote_a_file_is_done_and_told_as_done_with_nothing_left_for_the_user(self):
        def work(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                yield from session.use(options, 'artifact_write', {'path': 'notes.md', 'content': '资料'})
                yield {'type': 'result', 'success': True, 'text': '写好了。', 'usage': {}}
            else:
                yield from chat(session, prompt, options)
        self.script = work
        self.controller.submit_job('整理资料', '整理资料', '整理资料', self.scope_id())
        [work] = until(self, lambda: [w for w in self.request('GET', '/work')[1]['work'] if w['state'] == 'done'], HANG)
        self.assertEqual([file['path'] for file in work['files']], ['notes.md'])
        for _ in range(2):  # one card, however often it reads
            self.server.stack_view.refresh()
            self.assertEqual([(c['kind'], c['id'], c['title'], c['task_id']) for c in self.server.stack_view.view()['cards']],
                             [('delivery', 'd-' + work['run_id'], '整理资料', 'job:' + work['id'])])

    def test_work_handed_off_outside_a_chat_turn_is_told_in_the_open_conversation(self):
        def work(session, prompt, options):
            if options['run_id'].startswith('bg-'): yield {'type': 'result', 'success': True, 'text': '订好了。', 'usage': {}}
            else: yield from chat(session, prompt, options)
        self.script = work
        self.line('昨晚没睡好')
        job = self.controller.submit_job('订会议室', '订会议室', '订会议室', words_only=True)
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == 'succeeded', HANG)
        self.server._tell_results(None)
        self.settled()
        prompts = [call['prompt'] for session in self.sessions for call in session.calls]
        [assignment] = [call['prompt'] for session in self.sessions for call in session.calls if call['run_id'] == job['run_id']]
        self.assertNotIn('昨晚没睡好', assignment)
        [report] = [prompt for prompt in prompts if '<event kind="work_report">' in prompt]
        self.assertIn('订好了。', report)

    def test_a_finished_job_is_said_with_proactive_speech_off(self):
        self.handed_off()
        self.server.speech = support.FakeRelay()
        self.server.gate.enabled = False
        self.server._tell_results(None)
        self.settled()
        self.assertEqual(len([call for call in self.server.speech.calls if call[0] == 'speak']), 1)
