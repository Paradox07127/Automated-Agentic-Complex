"""Work she handed over that ended is told once, in the work's own conversation; her voice only where the moment allows it."""
import datetime
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.harness.transport import HarnessError  # noqa: E402
from personal.rituals import Rituals  # noqa: E402
from support import HANG, until, user  # noqa: E402
import test_character_agent_integration as integration  # noqa: E402
import test_server  # noqa: E402


class WorkReportCase(integration.IntegrationFixture):
    def setUp(self):
        super().setUp()
        self.server._stopped.set(); self.server._ticker.join(2)  # each test ticks by hand
        self.server.gate.enabled = True
        self.server.gate.user = user
        self.speech = self.server.speech = test_server.FakeRelay()
        self.reports = []  # the prompts of the turns that tell a result

        def work(session, prompt, options):
            if 'background_assignment' in prompt:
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
            marker = self.server._schedules_waiting()
            if marker is not None: self.server._schedules_due(marker)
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
            if (marker := self.server._schedules_waiting()) is not None: self.server._schedules_due(marker)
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


class CodingReportTests(WorkReportCase):
    """Work Codex or Claude Code did for her."""

    def setUp(self):
        super().setUp()
        self.server.share_agent_sessions = True
        self.server.sync_privacy()
        self.server.sessions = SimpleNamespace(last_text=Mock(return_value='SESSION-WORDS'), sessions={}, own_id=lambda ident: ident,
                                               close=lambda *args: None)
        self.addCleanup(setattr, self.server, 'sessions', None)

    def task(self, state='succeeded', **attrs):
        self.conversation = self.server.history.conversations.active
        self.server.tasks.create('task-1', 'codex', str(self.inputs), '修 HostLink 断线', 'read_only', requested_by={
            'kind': 'agent', 'character_id': self.server.character, 'conversation_id': self.conversation, 'run_id': None})
        for step in ('approved', 'running'):
            self.server.tasks.transition('task-1', step)
        self.server.tasks.transition('task-1', state, **attrs)

    def end(self, kind='dispatch_done'):
        self.server.announce({'kind': kind, 'level': 'P1', 'headline': 'codex 做完了', 'origin': 'task-1', 'session_id': None,
                              'project': str(self.inputs), 'detail': None, 'ts': 1.0})

    def test_each_end_is_told_once_and_the_headline_is_not_said_beside_it(self):
        self.task(); self.end(); self.tick()
        self.assertEqual((len(self.told(self.conversation)), self.said()), (1, '整理好了，看 notes.md。'))
        self.assertIn('SESSION-WORDS', self.reports[0])
        self.server.tasks.transition('task-1', 'running')
        self.server.tasks.transition('task-1', 'succeeded'); self.end(); self.tick()
        self.assertEqual(len(self.told(self.conversation)), 2)
        self.server._reported_tasks.clear(); self.server._reports_marker = None  # a new process
        self.tick()
        self.assertEqual(len(self.told(self.conversation)), 2)

    def test_a_result_waits_for_days_and_what_ended_before_an_update_is_not_told_again(self):
        self.task()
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
        self.task()
        self.server.share_agent_sessions = False
        self.end(); self.tick()
        self.assertEqual((self.told(self.conversation), self.reports), (['「修 HostLink 断线」做完了，结果在任务页'], []))

    def test_no_word_of_a_session_the_user_hides_reaches_a_model(self):
        self.task()
        with patch.object(self.server, '_session_hidden', side_effect=lambda row: row['cwd'] == str(self.inputs)):
            self.end(); self.tick()
        self.assertEqual((self.told(self.conversation), self.reports), (['「修 HostLink 断线」做完了，结果在任务页'], []))

    def test_she_says_to_ask_again_for_a_task_that_never_started(self):
        self.server.sessions.last_text.return_value = None
        self.task('failed', result={'reason': 'not_started'})
        self.end('dispatch_failed'); self.tick()
        self.assertIn('没能启动它，请再交代一次', self.reports[0])

    def test_a_task_a_restart_cut_off_is_told(self):
        self.task('waiting_user')
        self.server.tasks.transition('task-1', 'interrupted', reason='restart')
        self.end('task_interrupted'); self.tick()
        self.assertEqual(len(self.told(self.conversation)), 1)


if __name__ == '__main__':
    unittest.main()
