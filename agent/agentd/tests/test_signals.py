from concurrent.futures import ThreadPoolExecutor
import datetime
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace as NS

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain.egress import EgressPolicy  # noqa: E402
from character.gate import Gate  # noqa: E402
from character.signals import Signals  # noqa: E402
from sessions.events import normalize_claude  # noqa: E402
from sessions.registry import SESSION_TTL, Registry  # noqa: E402
from support import NO_LOG, NO_SEMANTIC, user  # noqa: E402
from character.thoughts import HOLD, Thoughts  # noqa: E402
from test_thoughts import SILENT, FakeSemantic as Model  # noqa: E402

T0 = datetime.datetime(2026, 11, 2, 12).timestamp()


class SignalsTest(unittest.TestCase):
    def setUp(self):
        self.now, self.posts, self.presence = T0, [], 'present'
        self.gate, self.model = Gate(enabled=True, clock=lambda: self.now), Model()
        self.model.replies = [SILENT] * 999
        self.registry = Registry(clock=lambda: self.now)
        self.thoughts = Thoughts(self.gate, lambda event, data: self.posts.append(data), self.model, log=NO_LOG, egress=EgressPolicy(),
                                 sessions=lambda: self.registry.snapshot(self.now), clock=lambda: self.now, spawn=lambda fn: fn())
        self.signals = Signals(self.gate, self.thoughts, self.registry,
                               semantic=NO_SEMANTIC, language=lambda: 'zh-Hans', egress=EgressPolicy(), sessions=NS(own_id=lambda sid: sid),
                               presence=lambda: self.presence, read_turn=lambda ident, until: None,
                               allowed=lambda row: True, pending=lambda: [],
                               clock=lambda: self.now)

    def hook(self, name, sid='A', **body):
        event = normalize_claude({'hook_event_name': name, 'session_id': sid, 'cwd': '/work/Endfield', **body},
                                 now=self.now)
        event.request_id = body.get('request_id')
        self.signals.on_hook(event, body)
        before = self.registry.sessions.get(event.key)
        was = before and before.state
        self.registry.ingest(event)
        after = self.registry.sessions.get(event.key)
        self.signals.on_transition(after.to_dict() if after else None, event, was)

    def ticks(self, seconds):
        for _ in range(seconds):
            self.now += 1
            self.signals.tick(self.now)
            self.thoughts.tick()

    def reasons(self):
        return [post['reason'] for post in self.posts]

    def failed(self, sid='A'):
        self.hook('UserPromptSubmit', sid)
        self.hook('PostToolUseFailure', sid, tool_name='Bash', tool_input={'command': 'swift test'},
                  error='Exit code 1\nExecuted 12 tests, with 3 failures (0 unexpected)')
        self.hook('Stop', sid)

    def test_a_mute_and_a_moment_that_is_not_for_it_hold_a_session_back(self):
        for name, hold in (('session', lambda: self.gate.set_muted({'session'})),
                           ('focus', lambda: setattr(self.gate, 'focus', True)),
                           ('meeting', lambda: setattr(self.gate, 'user', lambda: user('meeting'))),
                           ('fullscreen', lambda: setattr(self.gate, 'user', lambda: user(fullscreen=True)))):
            with self.subTest(name):
                self.setUp()
                hold()
                self.failed()
                self.assertEqual(self.posts, [])

    def test_approval_wait_silent_while_quiet_and_posts_after(self):
        self.gate.dnd = True
        self.hook('UserPromptSubmit')
        self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
        self.now += 95
        self.signals.tick(self.now)
        self.assertEqual(self.posts, [])
        self.gate.dnd = False
        self.ticks(1)
        self.assertEqual(self.reasons(), ['approval_wait'])

    def test_her_words_and_the_reply_name_a_session_by_its_title(self):
        self.hook('UserPromptSubmit', 'B')
        self.hook('UserPromptSubmit')
        self.registry.set_title(('claude', 'A'), '修上传断线', named=True)
        self.registry.set_title(('claude', 'B'), '继续')
        self.ticks(1600)
        post, other = (next(post for post in self.posts if post['session_id'] == 'claude:' + sid) for sid in 'AB')
        self.assertIn('修上传断线', post['text'])
        self.assertIn('修上传断线', post['reply'])
        self.assertIn('Endfield', other['text'])  # what the user wrote is no name

    def test_a_held_reminder_does_not_follow_a_replacement_approval(self):
        self.gate.focus = True
        self.hook('UserPromptSubmit')
        self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
        self.ticks(95)
        self.hook('PostToolUse', tool_name='Bash', tool_input={'command': 'swift test'}, exit_code=0)
        self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'npm test'})
        self.gate.focus = False
        self.ticks(5)
        self.assertEqual(self.posts, [])
        self.ticks(90)
        self.assertEqual(self.reasons(), ['approval_wait'])
        self.assertIn('npm', self.posts[0]['text'])

    def away(self, away):
        self.presence = 'away' if away else 'present'
        self.gate.user = lambda: user(presence=self.presence, stage='offstage' if away else 'normal')

    def test_each_session_that_fails_while_she_plays_cards_is_told_after_the_game(self):
        self.gate.at_table = lambda: True
        self.failed('A')
        self.failed('B')
        self.thoughts.back(HOLD + 7)  # a short absence during the game
        self.ticks(1000)
        self.assertEqual(self.posts, [])
        self.gate.at_table = lambda: False
        self.ticks(30)
        self.assertEqual(len(self.posts), 2, self.posts)

    def test_what_waited_for_the_end_of_the_game_is_no_news_long_after_it(self):
        for away, told in ((False, []), (True, ['check_failed'])):  # away: it waits for the return as ever
            with self.subTest(away=away):
                self.setUp()
                self.gate.at_table = lambda: True
                self.failed()
                self.ticks(1000)
                self.gate.at_table, self.gate.dnd = lambda: False, True
                self.away(away)
                self.ticks(int(HOLD) + 5)
                self.gate.dnd = False
                self.away(False)
                if away:
                    self.thoughts.back(HOLD + 7)
                self.ticks(5)
                self.assertEqual(self.reasons(), told)

    def test_after_a_dozen_finished_turns_an_approval_that_waits_is_still_told(self):
        for n in range(12):
            self.hook('UserPromptSubmit', str(n))
            self.now += 600
            self.hook('Stop', str(n), last_assistant_message='好了。')
        self.hook('UserPromptSubmit')
        self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
        self.ticks(100)
        self.assertEqual(self.reasons(), ['turn_done'] * 12 + ['approval_wait'])

    def test_a_session_that_waits_is_told_once_by_the_model_or_after_a_while_in_ready_made_words(self):
        for replies, reasons in (([SILENT], ['approval_wait']), ([], ['needs_input'])):
            self.setUp()
            self.model.replies = replies
            self.hook('UserPromptSubmit')
            self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
            self.ticks(200)
            self.assertEqual((self.reasons(), len(self.model.calls)), (reasons, 1))

    def test_while_the_user_types_a_signal_shows_at_once(self):
        self.gate.user = lambda: user(typing=True)
        self.failed()
        self.assertEqual(self.reasons(), ['check_failed'])

    def test_of_two_sessions_that_ended_while_the_user_was_away_only_the_newest_is_told(self):
        for again, posts in ((None, ['claude:B']), ('B', ['claude:A']), ('A', ['claude:B'])):
            with self.subTest(again=again):
                self.setUp()
                self.away(True)
                self.failed('A')
                self.now += 1
                self.failed('B')
                if again:  # a new prompt makes what ended before it old news
                    self.now += 1
                    self.hook('UserPromptSubmit', again)
                self.ticks(int(HOLD) + 5)
                self.assertEqual(self.posts, [])
                self.away(False)
                self.thoughts.back(HOLD + 7)
                self.ticks(20)
                self.assertEqual([post['session_id'] for post in self.posts], posts)

    def test_what_the_welcome_named_is_not_told_again(self):
        def approval():
            self.hook('UserPromptSubmit')
            self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
        for happens in (approval, self.failed):
            with self.subTest(happens):
                self.setUp()
                self.away(True)
                happens()
                self.ticks(900)
                self.away(False)
                self.model.replies = []
                self.thoughts.back(901)
                self.ticks(20)
                self.assertEqual(self.reasons(), ['back'])

    def test_a_scripted_welcome_leaves_the_session_error_to_be_told(self):
        self.away(True)
        self.hook('UserPromptSubmit')
        self.hook('StopFailure', error='rate_limit')
        self.ticks(900)
        self.away(False)
        self.thoughts.greeting = lambda: '欢迎回来。'
        self.model.error = ValueError('model_unavailable')
        self.thoughts.back(901)
        self.ticks(5)
        self.assertEqual(self.reasons(), ['back', 'session_error'])
        self.assertIn('限流', self.posts[1]['text'])

    def test_an_expired_failure_does_not_silence_the_next_failure(self):
        self.gate.focus = True
        self.failed()
        self.ticks(int(HOLD) + 1)
        self.gate.focus = False
        self.ticks(1)
        self.assertEqual(self.posts, [])
        self.failed()
        self.assertEqual(self.reasons(), ['check_failed'])

    def test_a_pass_only_clears_its_own_failure_in_the_turn(self):
        self.hook('UserPromptSubmit')
        self.registry.set_title(('claude', 'A'), '修上传断线', named=True)
        for command, code in (('swift test', 1), ('pytest', 1), ('pytest', 0)):
            self.hook('PostToolUse', tool_name='Bash', tool_input={'command': command}, exit_code=code)
        self.hook('Stop')
        self.assertEqual(self.reasons(), ['check_failed'])
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 修上传断线 的 swift test 测试没通过')

    def test_tests_that_keep_failing_are_told_once_until_they_pass(self):
        self.failed()
        self.now += 60
        self.failed()
        self.assertEqual(self.reasons(), ['check_failed'])
        self.hook('UserPromptSubmit')
        self.hook('PostToolUse', tool_name='Bash', tool_input={'command': 'swift test'}, tool_response='Executed 12 tests')
        self.hook('Stop')
        self.now += 3600
        self.failed()
        self.assertEqual(self.reasons(), ['check_failed'] * 2)

    def test_only_a_turn_that_ended_in_an_error_is_told_as_stopped(self):
        self.hook('UserPromptSubmit')
        for _ in range(3):
            self.now += 4
            self.hook('PostToolUseFailure', tool_name='Bash', tool_input={'command': 'ls x'}, error='no such file')
        self.assertEqual(self.posts, [])
        self.hook('StopFailure', error='rate_limit')
        self.assertEqual(self.reasons(), ['session_error'])

    def test_only_a_known_turn_is_told_as_done_after_a_long_silence(self):
        self.hook('UserPromptSubmit')
        self.now += SESSION_TTL + 1
        self.signals.tick(self.now)
        self.assertEqual(self.registry.snapshot()['sessions'], [])
        self.hook('Stop', 'B', last_assistant_message='好了。')
        self.assertEqual(self.posts, [])
        self.hook('Stop', last_assistant_message='好了。')
        self.assertEqual(self.reasons(), ['turn_done'])

    def test_a_done_line_never_quotes_a_secret_from_the_assistant_message(self):
        self.hook('UserPromptSubmit')
        self.now += 600
        self.hook('Stop', last_assistant_message='sk-test-1234567890abcdefghij 已经配好。')
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 Endfield 已完成：[已遮蔽:密钥] 已经配好。')

    def test_a_done_line_adds_only_what_the_turn_at_the_stop_tells(self):
        for language, files, checks, left, expected in (
                ('zh-Hans', 5, ['passed', 'passed'], 2, '改了 5 个文件，测试通过，还剩 2 项'),
                ('en', 1, ['passed', 'unknown'], 1, '1 file changed, 1 item left'),
                ('en', 2, ['failed', 'passed'], 3, '2 files changed, tests did not pass, 3 items left'),
                ('ja', 0, [], 2, '残り 2 件'),
                ('zh-Hans', 0, ['unknown'], 0, '')):
            with self.subTest(language=language, checks=checks):
                self.setUp()
                self.signals.language = lambda: language
                self.signals.read_turn = lambda ident, until: {
                    'started_at': self.now - 600, 'files': list(range(files)), 'checks': [{'result': result} for result in checks], 'left': list(range(left))}
                self.hook('UserPromptSubmit')
                self.now += 600
                self.hook('Stop', last_assistant_message='OK. Next.')
                self.assertEqual(self.posts[0]['text'].split('OK.')[1].strip(' 。.'), expected)

    def test_a_turn_whose_prompt_the_log_does_not_tell_is_not_told_with_the_facts_of_an_earlier_one(self):
        before = self.now - 3600
        self.signals.read_turn = lambda ident, until: {'started_at': before, 'files': ['a.py'], 'checks': [], 'left': []}
        self.hook('UserPromptSubmit')
        self.now += 600
        self.hook('Stop', last_assistant_message='修好了。')
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 Endfield 已完成：修好了。')

    def test_a_session_that_ends_without_a_stop_is_not_kept(self):
        self.hook('UserPromptSubmit')
        self.hook('SessionEnd')
        self.assertEqual(self.signals._turns, {})

    def test_a_turn_without_an_end_outlives_its_session_but_not_by_more_than_a_day(self):
        self.hook('UserPromptSubmit')
        self.now += SESSION_TTL * 3
        self.signals.tick(self.now)
        self.assertIn(('claude', 'A'), self.signals._turns)
        self.now += 86400
        self.signals.tick(self.now)
        self.assertEqual(self.signals._turns, {})

    def test_a_done_turn_does_not_read_its_transcript_when_it_cannot_be_told(self):
        for name, block in (
                ('disabled', lambda: setattr(self.gate, 'enabled', False)),
                ('muted', lambda: self.gate.set_muted({'session'})),
                ('unloaded', lambda: setattr(self.thoughts, 'loaded', lambda: False)),
                ('hidden', lambda: setattr(self.gate, 'user', lambda: user(stage='offstage', hidden=True)))):
            with self.subTest(name):
                self.setUp()
                reads = []
                self.signals.read_turn = lambda ident, until: reads.append((ident, until))
                block()
                self.hook('UserPromptSubmit')
                self.now += 600
                self.hook('Stop', last_assistant_message='修好了。')
                self.assertEqual(reads, [])

    def test_an_unreadable_turn_keeps_the_original_done_line(self):
        reads = []
        self.signals.read_turn = lambda ident, until: reads.append((ident, until))
        self.hook('UserPromptSubmit')
        self.now += 600
        self.hook('Stop', last_assistant_message='修好了。')
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 Endfield 已完成：修好了。')
        self.assertEqual(reads, [('claude:A', self.now)])

    def test_a_new_prompt_can_arrive_while_the_log_is_read_and_cancels_the_done_line(self):
        def read(ident, until):
            self.now += 1
            pool.submit(self.hook, 'UserPromptSubmit').result(timeout=3)
            return {'started_at': T0, 'files': ['main.py'], 'checks': [], 'left': []}
        self.signals.read_turn = read
        self.hook('UserPromptSubmit')
        self.now += 600
        with ThreadPoolExecutor(1) as pool:
            self.hook('Stop', last_assistant_message='修好了。')
        self.assertEqual(self.posts, [])

    def test_a_done_line_keeps_periods_inside_the_first_sentence(self):
        for sentence, rest in (('Updated main.py to v1.2 in 0.5 seconds.', ' Tests passed.'),
                               ('修好了。', '测试通过。'), ('直した！', '次に進む。')):
            self.hook('UserPromptSubmit')
            self.now += 600
            self.hook('Stop', last_assistant_message=sentence + rest)
            self.assertEqual(self.posts[-1]['text'], 'Claude Code 在 Endfield 已完成：' + sentence)


class WorkSignalsTest(unittest.TestCase):
    def setUp(self):
        self.now, self.posts, self.allowed = T0, [], True
        self.summaries = []
        self.worklog = NS(sessions_on=lambda day: [s for s in self.summaries if s['day'] == day],
                          generation=0, character=lambda: 'test')
        self.gate = Gate(enabled=True)
        self.client = Model()
        self.client.replies = ['{"found": false}'] * 9
        self.signals = Signals(self.gate, NS(tell=self.posts.append, log=NO_LOG), NS(snapshot=lambda now: {'sessions': []}),
                               worklog=self.worklog, semantic=self.client, language=lambda: 'zh-Hans', egress=EgressPolicy(), presence=lambda: 'present',
                               allowed=lambda row: self.allowed, clock=lambda: self.now, read_turn=None, spawn=lambda fn: fn())

    def tick(self, seconds=0):
        self.now += seconds
        self.signals.tick(self.now)

    def repeat_data(self):
        self.summaries = [dict(id=ident, day=day, title='整理日报', body={}, state='completed',
                               agent='claude', session_key=ident)
                          for ident, day in (('a', '2026-10-31'), ('b', '2026-11-01'), ('c', '2026-11-02'))]

    def test_a_brief_switched_off_as_the_repeat_check_reads_it_ends_the_check(self):
        self.repeat_data()
        def off(*args, **options): self.signals.worklog = None
        self.gate.check = off
        self.tick(6 * 3600)
        self.assertEqual(self.client.calls, [])

    def test_the_repeat_check_of_the_day_waits_for_an_engine_that_is_away(self):
        self.repeat_data()
        self.client.queued, self.client.error = lambda: setattr(self.client, 'waits', 'rate_limited'), ValueError('rate_limited')
        self.tick(6 * 3600)
        self.tick(60)
        self.assertEqual(len(self.client.calls), 1)
        self.client.waits, self.client.queued = None, lambda: None
        self.tick(60)
        self.tick(60)
        self.assertEqual(len(self.client.calls), 2)

    def test_repeat_summaries_are_not_sent_once_consent_changes_while_queued(self):
        def revoke():
            self.allowed = False
        for change, sent in ((lambda: None, 1), (revoke, 0)):
            with self.subTest(change=change):
                self.setUp()
                self.repeat_data()
                self.client.queued = change
                self.tick(6 * 3600)
                self.assertEqual((len(self.client.calls), self.posts), (sent, []))

    def test_a_repeat_hidden_while_queued_waits_for_the_character_to_return(self):
        self.repeat_data()
        self.client.queued = lambda: setattr(self.gate, 'user', lambda: user(stage='offstage', hidden=True))
        self.tick(6 * 3600)
        self.assertEqual(self.client.calls, [])
        self.gate.user, self.client.queued = user, lambda: None
        self.tick(60)
        self.tick(60)
        self.assertEqual(len(self.client.calls), 1)
