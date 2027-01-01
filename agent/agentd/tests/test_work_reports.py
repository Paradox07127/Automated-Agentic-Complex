"""Work she handed over that ended is told once, in the work's own conversation; her voice only where the moment allows it."""
from collections import deque
import contextlib
import datetime
import json
from pathlib import Path
import sqlite3
import sys
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.harness.transport import HarnessError  # noqa: E402
from character_agent.integration import CharacterAgentController  # noqa: E402
from character_agent.services.store import RunStore  # noqa: E402
from infra import paths  # noqa: E402
from personal.rituals import Rituals  # noqa: E402
import support
from support import HANG, clock_tick, until, user  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
import test_work_tools  # noqa: E402


class WorkReportCase(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        self.server._stopped.set(); self.server._ticker.join(2)  # each test ticks by hand
        self.server.gate.enabled = True
        self.server.gate.user = user
        self.speech = self.server.speech = support.FakeRelay()
        self.reports = []  # the prompts of the turns that tell a result

        def work(session, prompt, options):
            if options['run_id'].startswith('bg-'):
                yield {'type': 'result', 'success': True, 'text': '资料整理好了，写在 notes.md。', 'usage': {}}
            else:
                self.reports.append(prompt)
                yield {'type': 'result', 'success': True, 'text': '整理好了，看 notes.md。', 'usage': {}}
        self.script = work

    def tearDown(self):
        if self.controller.jobs: self.controller.jobs.close()
        super().tearDown()

    def job(self, title='整理资料', state='succeeded'):
        job = self.controller.submit_job(title, '帮我整理一下资料', '只读整理已授权资料')
        until(self, lambda: self.controller.jobs.store.get(job['job_id'])['state'] == state
              and self.controller.store.get(job['run_id'])['state'] != 'running', HANG)
        return self.controller.jobs.store.get(job['job_id'], private=True)

    def tick(self, times=3):
        for _ in range(times):
            marker = self.server._results_waiting()
            if marker is not None: self.server._tell_results(marker)
            until(self, lambda: not self.server._live_lines, HANG)

    def told(self, conversation):
        """The texts of the report lines recorded in a conversation."""
        turns = self.server.history.conversations.turns(conversation, limit=50)['turns']
        return [turn['reply'] for turn in turns if turn['turn_id'].startswith('report-')]

    def lines(self):
        return [item['data'] for item in self.server.feed.since(0)
                if item['event'] == 'line' and item['data']['line_id'].startswith('report-')]

    def said(self):
        return ''.join(call[2] for call in self.speech.calls if call[0] == 'speak')


class ReportRecoveryTests(unittest.TestCase):
    factory = test_work_tools.WorkToolTests.factory
    tick, told = WorkReportCase.tick, WorkReportCase.told

    def setUp(self):
        test_work_tools.WorkToolTests.setUp(self)
        self.jobs = self.controller.jobs.store
        self.conversation = self.server.history.conversations.active
        self.job = self.jobs.submit('整理资料', {'character_id': self.server.character}, conversation_id=self.conversation)
        self.jobs.settle(self.job['job_id'], 'succeeded', from_states=('queued',))
        self.server.character = 'somebody-else'

    def test_a_failed_scan_retries_without_another_job(self):
        with patch.object(self.jobs, 'results_since', side_effect=sqlite3.OperationalError), \
                self.assertRaises(sqlite3.OperationalError):
            self.tick()
        self.tick()
        self.assertEqual(self.told(self.conversation), ['「整理资料」做完了，结果在任务页'])

    def test_a_report_cannot_restore_a_deleted_conversation(self):
        write, topics = self.server._write_report, self.server.history.conversations

        def delete_first(*args):
            with self.server._write_lock:
                topics.delete(self.conversation, {'expected_version': topics.get(self.conversation)['revision']}, runs=self.server.runs)
            write(*args)

        with patch.object(self.server, '_write_report', delete_first):
            self.tick()
        self.assertEqual(self.db.execute('SELECT reply FROM history_turns').fetchall(), [])

    def test_a_saved_report_survives_a_failed_delivery_mark_once(self):
        with patch.object(self.jobs, 'told', side_effect=sqlite3.OperationalError), self.assertRaises(sqlite3.OperationalError):
            self.tick()
        self.server._reports_marker = None  # restart
        self.tick()
        self.assertEqual(self.told(self.conversation), ['「整理资料」做完了，结果在任务页'])
        self.assertIn('told_at', self.jobs.get(self.job['job_id'])['result'])

    def test_replaying_a_saved_background_reply_keeps_each_turn_once(self):
        runs = self.server.runs
        runs.finish('chat-run', 'completed')
        runs.keep_own_turns('chat-run', [{'run_id': 'chat-run', 'text': '查完了。'} for _ in range(2)])
        with patch.object(self.server.feed, 'publish', side_effect=SystemExit), self.assertRaises(SystemExit):
            self.server._tell_own_turns(deque(runs.own_turns()))
        pending = deque(runs.own_turns())
        while pending:
            self.server._tell_own_turns(pending)
        turns = self.server.history.conversations.turns(self.conversation)['turns']
        self.assertEqual([turn['reply'] for turn in turns], ['查完了。', '查完了。'])
        self.assertEqual(runs.own_turns(), [])

    def test_a_reply_after_the_run_ended_is_not_taken_for_the_one_told_before(self):
        runs = self.server.runs
        for text in ('先查了天气。', '又查了路况。'):
            runs.keep_own_turns('chat-run', [{'run_id': 'chat-run', 'text': text}])
            self.server._tell_own_turns(deque(runs.own_turns()))
            runs.finish('chat-run', 'completed')
        self.assertEqual([turn['reply'] for turn in self.server.history.conversations.turns(self.conversation)['turns']],
                         ['先查了天气。', '又查了路况。'])


class WorkReportTests(WorkReportCase):
    def test_the_first_greeting_of_the_day_comes_after_the_results_that_wait(self):
        self.server.gate.user = lambda: user(presence='away', stage='offstage')
        for title in ('整理资料', '查航班'): self.job(title)
        self.tick()
        self.server.gate.user, self.server._greeting_owed = user, True
        self.server.rituals = Rituals(self.server.memory.db, clock=lambda: datetime.datetime(2026, 10, 22, 8).timestamp(),
                                      memory=self.server.memory, character=lambda: self.server.character)
        for _ in range(4):
            self.server.greet_day()  # her last line may end just before this look
            if (marker := self.server._results_waiting()) is not None: self.server._tell_results(marker)
            until(self, lambda: not self.server._live_lines, HANG)
        ends = [item['data']['reason']['code'] for item in self.server.feed.since(0)
                if item['event'] == 'line' and item['data']['final'] and not item['data']['cancelled']]
        self.assertEqual(ends, ['work_report', 'work_report', 'ritual'])

    def test_a_result_is_written_once_whatever_the_moment_and_said_only_where_it_allows(self):
        def dnd(on): self.server.gate.dnd = on
        def mute(on): self.server.muted = on
        def moment(**now): return lambda on: setattr(self.server.gate, 'user', (lambda: user(**now)) if on else user)
        def elsewhere(on):
            if on: self.assertEqual(self.request('POST', '/conversations', {})[0], 201)
        for name, turn, said, quiet in (
                ('plain', lambda on: None, True, False),
                ('mute', mute, False, False),
                ('do not disturb', dnd, False, True),
                ('meeting', moment(doing='meeting'), False, True),
                ('hidden', moment(stage='offstage', hidden=True), False, True),
                ('another conversation', elsewhere, True, False)):
            with self.subTest(name):
                self.speech.calls.clear()
                conversation, before = self.server.history.conversations.active, len(self.lines())
                old = self.told(conversation)
                job = self.job()
                self.assertEqual(job['conversation_id'], conversation)
                turn(True)
                self.tick()
                turn(False)
                self.tick()
                self.assertEqual(self.told(conversation)[len(old):], ['整理好了，看 notes.md。'])
                self.assertEqual(bool(self.said()), said)
                self.assertEqual({line.get('quiet', False) for line in self.lines()[before:]}, {quiet})

    def test_a_result_is_told_beside_work_that_goes_on_and_leaves_that_work_alone(self):
        conversation, words = self.server.history.conversations.active, self.script
        for begun in (False, True):  # whether the reply under way has said a word
            with self.subTest(begun=begun), patch('daemon.rituals_glue.WORDS_OVER', .2):
                go, before = threading.Event(), len(self.told(conversation))
                self.addCleanup(go.set)
                self.job()
                def script(session, prompt, options):
                    if not prompt.endswith('整理照片'):
                        yield from words(session, prompt, options)
                        return
                    fields = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
                    yield {'type': 'item', **fields, 'status': 'started'}
                    if begun: yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '我看看。'}
                    go.wait(HANG)
                    yield {'type': 'text_delta', **fields, 'status': 'delta', 'text': '照片好了。'}
                    yield {'type': 'item', **fields, 'status': 'completed'}
                    yield {'type': 'result', 'success': True, 'text': '我看看。照片好了。' if begun else '照片好了。', 'usage': {}}
                self.script = script
                _, body = self.request('POST', '/say', {'text': '整理照片'})
                [main] = self.server._live_lines
                until(self, lambda: self.controller.busy() and (not begun or main.running['reply']), HANG)
                self.speech.calls.clear()
                generation = self.server.turn_generation
                def told():
                    if (marker := self.server._results_waiting()) is not None: self.server._tell_results(marker)
                    return len(self.told(conversation)) > before and self.server._live_lines == {main}
                until(self, told, HANG)
                self.assertEqual((self.server.turn_generation, main.stale(), self.controller.busy()), (generation, False, True))
                self.assertEqual('整理好了' in self.said(), not begun, 'a reply that has begun keeps her voice')
                go.set()
                until(self, lambda: not self.server._live_lines, HANG)
                self.assertIn('照片好了。', self.said())
                turn = self.server.history.conversations.turn(conversation, body['line_id'])
                self.assertEqual(turn['reply'], '我看看。照片好了。' if begun else '照片好了。')
                self.script = words

    def test_a_stop_word_while_a_result_is_worded_beside_her_work_ends_the_work_too(self):
        held, worded = threading.Event(), threading.Event()
        self.addCleanup(held.set)
        self.job()
        def script(session, prompt, options):
            if not prompt.endswith('整理照片'): worded.set()
            while not held.wait(.01) and not options['cancelled'](): pass
            yield {'type': 'result', 'success': True, 'text': '好了。', 'usage': {}}
        self.script = script
        with patch('daemon.rituals_glue.WORDS_OVER', .05):
            _, body = self.request('POST', '/say', {'text': '整理照片'})
            def told():
                if (marker := self.server._results_waiting()) is not None: self.server._tell_results(marker)
                return worded.is_set()
            until(self, told, HANG)
            self.assertEqual(self.request('POST', '/say', {'text': '停'}), (200, {'command': 'stop'}))
        until(self, lambda: not self.server._live_lines, HANG)
        self.assertEqual(self.controller.store.get(body['run_id'])['state'], 'cancelled')

    def test_a_result_of_a_character_who_left_is_written_in_her_conversation_and_said_by_nobody(self):
        conversation = self.server.history.conversations.active
        self.job()
        with patch.object(self.server, 'character', 'somebody-else'):
            self.tick()
        self.assertEqual(self.told(conversation), ['「整理资料」做完了，结果在任务页'])
        self.tick()
        self.assertEqual((len(self.told(conversation)), self.reports, self.said()), (1, [], ''))

    def test_a_result_no_model_can_tell_is_told_in_plain_words(self):
        conversation = self.server.history.conversations.active
        self.job()
        def refused(*_args):
            raise HarnessError('usage_limit')
            yield
        self.script = refused
        self.tick()
        self.assertEqual(self.told(conversation), ['「整理资料」做完了，结果在任务页'])
        self.assertEqual(self.said(), '「整理资料」做完了，结果在任务页')

    def test_work_the_restart_cut_off_is_told_and_work_the_user_stopped_is_not(self):
        conversation = self.server.history.conversations.active
        jobs = self.controller.jobs.store
        with patch.object(self.controller.jobs, 'start'):
            cut, stopped = (self.controller.submit_job(title, title, title) for title in ('整理资料', '别做了'))
        jobs.settle(cut['job_id'], 'interrupted', {'reason': 'process_restarted'}, from_states=('queued',))
        jobs.settle(stopped['job_id'], 'interrupted', {'reason': 'plugin_off'}, from_states=('queued',))
        self.tick()
        self.assertEqual(len(self.told(conversation)), 1)
        self.assertIn('cut off when the app restarted', self.reports[0])

    def test_a_result_waits_for_a_user_who_speaks_or_is_away_or_watches_a_film_and_is_said_then(self):
        conversation = self.server.history.conversations.active
        for number, now in enumerate((dict(user_speaking=True), dict(stage='offstage', presence='away'),
                                      dict(stage='offstage', presence='locked'),
                                      dict(doing='watching', stage='quiet', fullscreen=True)), 1):
            with self.subTest(str(now)):
                self.speech.calls.clear()
                self.job()
                self.server.gate.user = lambda: user(**now)
                self.tick()
                self.assertEqual((len(self.told(conversation)), self.said()), (number - 1, ''))
                self.server.gate.user = user
                self.tick()
                self.assertEqual((len(self.told(conversation)), self.said()), (number, '整理好了，看 notes.md。'))

    def test_a_user_who_leaves_while_she_words_a_result_hears_it_once_back(self):
        conversation, words = self.server.history.conversations.active, self.script
        self.job()
        def leaves(session, prompt, options):
            self.server.gate.user = lambda: user(stage='offstage', presence='away')
            yield from words(session, prompt, options)
        self.script = leaves
        self.tick()
        self.assertEqual((self.told(conversation), self.said()), ([], ''))
        self.script, self.server.gate.user = words, user
        self.tick()
        self.assertEqual((len(self.told(conversation)), self.said()), (1, '整理好了，看 notes.md。'))


    def test_a_chats_work_a_restart_cut_off_is_told_once_and_a_turn_that_only_talked_or_a_job_is_not(self):
        runs = self.server.runs
        for run_id in ('written', 'bg-job', 'chatted'):
            runs.begin(run_id, 'topic', self.server.character, 0)
            if run_id != 'chatted': runs.checkpoint(run_id, 'character-' + run_id, {'goal': '写周报'})
        for told in ([('task_interrupted', 'character-written')], []):  # the start after it, and the next
            seq = self.server.feed.seq
            self.server.runs = RunStore(paths.runs_db(self.root))
            self.addCleanup(self.server.runs.close)
            self.server.tell_cut_off()
            self.assertEqual([(item['data']['kind'], item['data']['origin']) for item in self.server.feed.since(seq) if item['event'] == 'announce'], told)


class CodingReportTests(WorkReportCase):
    """Work Codex or Claude Code did for her."""

    def setUp(self):
        super().setUp()
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.sessions = SimpleNamespace(last_text=Mock(return_value='SESSION-WORDS'), sessions={}, own_id=lambda ident: ident,
                                               close=lambda *args: None)
        self.addCleanup(setattr, self.server, 'sessions', None)

    def coding(self, state='succeeded', reply='SESSION-WORDS', reason=None):
        """Work of Codex as it ended."""
        jobs, self.conversation = self.controller.jobs.store, self.server.history.conversations.active
        self.work = jobs.submit('修 HostLink 断线', {'engine': 'codex', 'folder': str(self.inputs), 'mode': 'read_only', 'user_request': '修一下',
                                                  'instruction': '修一下', 'character_id': self.server.character}, conversation_id=self.conversation)
        self.ends(self.work, state, reply, reason)

    def ends(self, job, state='succeeded', reply='SESSION-WORDS', reason=None):
        self.controller.jobs.store.claim(coding=True)
        self.controller.jobs.ended(job['job_id'], job['run_id'], state, {'reply': reply, 'reason': reason})

    def test_each_end_is_told_once(self):
        self.coding(); self.tick()
        self.assertEqual((len(self.told(self.conversation)), self.said()), (1, '整理好了，看 notes.md。'))
        self.assertIn('SESSION-WORDS', self.reports[0]); self.assertIn('Codex', self.reports[0])
        again = self.controller.jobs.store.resume(self.work['job_id'], text='再改')
        self.ends(again); self.tick()
        self.assertEqual(len(self.told(self.conversation)), 2)
        self.server._reported_tasks.clear(); self.server._reports_marker = None  # a new process
        self.tick()
        self.assertEqual(len(self.told(self.conversation)), 2)

    def test_a_result_waits_for_days_and_what_ended_before_an_update_is_not_told_again(self):
        self.coding(); clock_tick()
        self.server.memory.set_setting('results_told_from', None)  # as the version before left it, which told this end without a mark
        self.controller.job_runner.recover()
        self.job('定时整理')
        clock = self.server.clock
        with patch.object(self.server, 'clock', lambda: clock() + 3 * 86400):
            self.tick()
            self.controller.job_runner.recover()  # the next start
            self.server._reported_tasks.clear(); self.server._reports_marker = None
            self.tick()
        self.assertEqual(len(self.told(self.conversation)), 1)
        self.assertIn('定时整理', self.reports[0])

    def test_without_the_session_permission_no_word_of_the_session_reaches_a_model(self):
        self.coding()
        self.server.share_agent_sessions = False
        self.tick()
        self.assertEqual((self.told(self.conversation), self.reports), (['「修 HostLink 断线」做完了，结果在任务页'], []))

    def test_no_word_of_a_session_the_user_hides_reaches_a_model(self):
        self.coding()
        with patch.object(self.server, '_session_hidden', side_effect=lambda row: row['cwd'] == str(self.inputs)):
            self.tick()
        self.assertEqual((self.told(self.conversation), self.reports), (['「修 HostLink 断线」做完了，结果在任务页'], []))

    def test_work_a_restart_cut_off_is_told_and_work_stopped_with_its_plug_in_is_not(self):
        for reason, told in (('process_restarted', 1), ('plugin_off', 1)):
            self.coding('interrupted', '', reason); self.tick()
            self.assertEqual(len(self.told(self.conversation)), told)


class OwnTurnTests(WorkReportCase):
    """What the engine says in a turn that no word of the user's began."""

    def ended(self, text, run_id, session=0):
        self.sessions[session].on_own_turn({'type': 'own_turn', 'run_id': run_id, 'text': text, 'model': 'm', 'usage': {'output_tokens': 5}, 'cost_usd': 0.5})

    def beat(self, times=3):
        for _ in range(times):
            if turns := self.controller.runtime.own_turns: self.server._tell_own_turns(turns)
            until(self, lambda: not self.server._live_lines, HANG)

    def own(self, conversation):
        return [turn['reply'] for turn in self.server.history.conversations.turns(conversation, limit=50)['turns'] if turn['turn_id'].startswith('own-')]

    def test_it_is_a_line_of_hers_told_once_in_its_conversation_and_the_session_goes_on(self):
        said, _ = self.line('把服务跑起来')
        conversation = self.server.history.conversations.active
        until(self, lambda: not self.server._live_lines, HANG)
        self.server.gate.user = lambda: user(presence='away', stage='offstage')
        self.ended('[emotion:happy]构建好了，没有报错。', said['line_id'])
        self.beat()
        self.assertEqual(self.own(conversation), [])
        self.server.gate.user = user
        self.beat()
        self.assertEqual((self.own(conversation), self.said().count('构建好了')), (['构建好了，没有报错。'], 1))
        self.line('接着做')
        self.assertEqual([len(session.calls) for session in self.sessions if session.calls], [2])
        self.assertNotIn('构建好了', self.sessions[0].calls[-1]['prompt'])
        self.assertEqual(self.server.usage.today()['cost_usd'], 0.5)

    def test_one_said_while_the_disk_is_full_is_not_said_again_and_leaves_once_there_is_room(self):
        said, _ = self.line('把服务跑起来')
        until(self, lambda: not self.server._live_lines, HANG)
        self.server.gate.user = lambda: user(presence='away', stage='offstage')
        self.ended('构建好了，没有报错。', said['line_id'])
        self.server.gate.user, turns = user, self.controller.runtime.own_turns
        stores = {self.server.runs.db, self.server.memory.db, self.server.history.db}
        for db in stores: db.execute('PRAGMA query_only=ON')
        for _ in range(3):
            with contextlib.suppress(sqlite3.OperationalError): self.beat(1)
            turns[0].pop('again', None)  # the wait before it is told again is over
        for db in stores: db.execute('PRAGMA query_only=OFF')
        self.assertEqual(self.said().count('构建好了'), 1)
        self.beat(1)
        self.assertEqual((len(turns), self.said().count('构建好了')), (0, 1))

    def test_one_only_written_while_the_disk_is_full_is_written_once_there_is_room(self):
        said, _ = self.line('把服务跑起来')
        conversation = self.server.history.conversations.active
        until(self, lambda: not self.server._live_lines, HANG)
        self.server.gate.dnd = True
        with patch.object(self.server.history, 'record', side_effect=sqlite3.OperationalError('database or disk is full')), \
                self.assertLogs('daemon.line', 'ERROR'):
            self.ended('构建好了，没有报错。', said['line_id'])
            self.beat()
        turns = self.controller.runtime.own_turns
        self.assertEqual((self.own(conversation), len(turns)), ([], 1))
        turns[0].pop('again')  # the wait before it is told again is over
        self.beat()
        self.assertEqual((self.own(conversation), len(turns)), (['构建好了，没有报错。'], 0))

    def restart(self):
        self.controller.close(); self.server.runs.close()
        self.server.runs = self.server.memory.runs = RunStore(paths.runs_db(self.root))
        self.addCleanup(self.server.runs.close)
        discovery = self.controller.engine.discovery
        self.controller = self.server.character_agent = CharacterAgentController(self.server, self.root, session_factory=self.factory)
        self.controller.engine.discovery = discovery
        self.controller.prewarm()

    def test_one_not_told_when_agentd_stops_is_told_once_after_the_next_start(self):
        for taken_back in (False, True):
            with self.subTest(taken_back=taken_back):
                said, _ = self.line('在后台查一下')
                conversation, before = self.server.history.conversations.active, len(self.own(self.server.history.conversations.active))
                until(self, lambda: not self.server._live_lines, HANG)
                self.server.gate.user = lambda: user(presence='away', stage='offstage')
                for text in ('查完了，一共三处。', '测试也过了。'): self.ended(text, said['line_id'], -1)
                self.beat()
                self.restart()
                self.beat()
                self.assertEqual(len(self.own(conversation)), before)
                if taken_back: self.server.runs.redact_items({said['line_id']})
                self.restart()
                self.server.gate.user = user
                self.beat()
                told = [] if taken_back else ['测试也过了。', '查完了，一共三处。']
                self.assertCountEqual(self.own(conversation)[:len(self.own(conversation)) - before], told)
                self.restart()
                self.beat()
                self.assertEqual(len(self.own(conversation)), before + len(told))
                self.assertNotIn('查完了', json.dumps(self.server.runs.get(said['line_id'])['result'], ensure_ascii=False))

    def test_work_beside_the_chat_outlives_a_change_of_the_settings_and_its_result_is_told(self):
        said, _ = self.line('在后台查一下')
        conversation = self.server.history.conversations.active
        until(self, lambda: not self.server._live_lines, HANG)
        [session] = [session for session in self.sessions if session.calls]
        session.at_work = True
        self.controller.configure({'effort': 'high'})
        self.line('先说别的')
        until(self, lambda: not self.server._live_lines, HANG)
        self.controller.configure({'approval_mode': 'all'})
        self.assertEqual((session.closed, session.left, session.approval_modes[-1:], len([s for s in self.sessions if s.calls])), (0, 1, ['all'], 2))
        self.server.gate.user = lambda: user(presence='away', stage='offstage')
        self.ended('查完了，一共三处。', said['line_id'], self.sessions.index(session))
        session.at_work = False
        self.controller.configure({'effort': 'low'})
        self.server.gate.user = user
        self.beat()
        self.assertEqual(self.own(conversation), ['查完了，一共三处。'])

    def test_work_of_a_session_that_read_coding_sessions_outlives_a_pause_and_its_results_are_told(self):
        said, _ = self.line('在后台查一下')
        conversation = self.server.history.conversations.active
        until(self, lambda: not self.server._live_lines, HANG)
        [session] = [session for session in self.sessions if session.calls]
        session.at_work = True
        self.controller.read_sessions.add(said['line_id'])
        self.server.gate.user = lambda: user(presence='away', stage='offstage')
        self.ended('查完了，一共三处。', said['line_id'], self.sessions.index(session))
        self.server.set_quiet_until(self.server.clock() + 60)
        self.server.set_quiet_until(None)
        self.ended('测试也过了。', said['line_id'], self.sessions.index(session))
        self.server.gate.user = user
        self.beat()
        self.assertCountEqual(self.own(conversation), ['查完了，一共三处。', '测试也过了。'])
        self.line('先说别的')
        self.assertEqual((len(session.calls), session.closed, session.left), (1, 0, 1))
        session.at_work = False

    def test_a_reply_under_way_is_interrupted_when_its_runtime_is_replaced(self):
        self.line('你好')
        until(self, lambda: not self.server._live_lines, HANG)
        old = self.controller.runtime
        session, old.active = old._kept.session, SimpleNamespace(run_id='run-x', cancel=threading.Event(), reason=None, interrupted=False)
        session.at_work = True
        self.controller._runtime_config = None
        self.controller._ensure_runtime()
        old.active = None
        self.assertEqual((session.interrupted > 0, session.left), (True, 1))

    def test_work_beside_the_chat_ends_when_the_user_stops_her_or_takes_back_what_it_knows(self):
        for name, end in (('stop', lambda said: self.server.stop_turn('client_cancel')), ('barge in', lambda said: self.server.cancel_turn('barge_in')),
                          ('taken back', lambda said: self.controller.runtime.renew({said['line_id']})),
                          ('folder taken back', lambda said: self.controller.runtime.leave_scope('its-folder', 'scope_revoked')),
                          ('web search off', lambda said: self.controller.follow_choices({'web_access': 'off'}))):
            for replaced in (False, True):
                with self.subTest(name, replaced=replaced):
                    self.controller.follow_choices({'web_access': 'search_and_fetch'}); self.controller.configure({'effort': 'low'})
                    before = len(self.sessions)
                    said, _ = self.line('PRIVATE 在后台查一下')
                    until(self, lambda: not self.server._live_lines, HANG)
                    session = next(s for s in reversed(self.sessions) if s.calls)
                    session.at_work, session.stopped_beside = True, 0
                    self.controller.runtime.reads('its-folder')
                    if replaced:
                        self.controller.configure({'effort': 'high'})
                        self.line('先说别的')
                        until(self, lambda: not self.server._live_lines, HANG)
                    end(said)
                    self.assertEqual(bool(session.stopped_beside or session.closed), name != 'barge in')
                    if name not in ('stop', 'barge in'):
                        self.ended('PRIVATE answer', said['line_id'], self.sessions.index(session))
                        self.assertFalse(self.controller.runtime and self.controller.runtime.own_turns)
                    session.at_work = False

    def test_its_card_stays_after_the_run_and_goes_when_the_engine_asks_no_more(self):
        said, _ = self.line('把服务跑起来')
        until(self, lambda: self.controller.store.get(said['run_id'])['state'] == 'completed', HANG)
        waits, answers = [True, True], []
        def ask(place):
            answers.append(self.controller._harness_permission({'run_id': said['run_id'], 'request_id': str(place), 'title': 'Bash: ls', 'kind': None,
                'raw_input': {'command': 'ls'}, 'options': [{'option_id': 'yes', 'kind': 'allow_once'}], 'beside': True,
                'asked': lambda: waits[place]}, 'claude', 'Claude Code'))
        for place, decide in enumerate((lambda card: self.server.broker.decide(card['request_id'], card['generation'], 'allow'),
                                        lambda card: waits.__setitem__(1, False))):
            asking = threading.Thread(target=ask, args=(place,)); asking.start()
            until(self, self.server.broker.pending, HANG)
            [card] = self.server.broker.pending()
            self.assertEqual(card['work']['run_id'], said['run_id'])
            decide(card)
            asking.join(HANG)
        self.assertEqual((answers, self.server.broker.pending()), (['yes', None], []))

    def test_one_from_words_the_user_took_back_is_not_told(self):
        said, _ = self.line('PRIVATE WORDS')
        conversation = self.server.history.conversations.active
        until(self, lambda: not self.server._live_lines, HANG)
        self.server.gate.user = lambda: user(presence='away', stage='offstage')
        self.ended('PRIVATE answer', said['line_id'])
        self.controller.runtime.renew({said['line_id']})
        self.ended('PRIVATE again', said['line_id'])
        self.server.gate.user = user
        self.beat()
        self.assertEqual((self.own(conversation), self.said().count('PRIVATE')), ([], 0))
