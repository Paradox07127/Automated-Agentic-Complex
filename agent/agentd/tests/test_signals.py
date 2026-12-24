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
from sessions.registry import Registry  # noqa: E402
from support import NO_LOG, NO_SEMANTIC, user  # noqa: E402

T0 = datetime.datetime(2026, 11, 2, 12).timestamp()


class SignalsTest(unittest.TestCase):
    def setUp(self):
        self.now, self.posts, self.presence = T0, [], 'present'
        self.gate = Gate(enabled=True, spawn=lambda fn: fn())
        self.registry = Registry(clock=lambda: self.now)
        self.signals = Signals(self.gate, NS(post=lambda data: self.posts.append(data), log=NO_LOG), self.registry,
                               semantic=NO_SEMANTIC, language=lambda: 'zh-Hans', egress=EgressPolicy(), sessions=NS(own_id=lambda sid: sid),
                               presence=lambda: self.presence,
                               allowed=lambda row: True, pending=lambda: [],
                               clock=lambda: self.now)

    def hook(self, name, sid='A', **body):
        event = normalize_claude({'hook_event_name': name, 'session_id': sid, 'cwd': '/work/Endfield', **body},
                                 now=self.now)
        event.request_id = body.get('request_id')
        self.signals.on_hook(event, body)
        self.registry.ingest(event)
        after = self.registry.sessions.get(event.key)
        return self.signals.on_transition(after.to_dict() if after else None, event)

    def failed(self, sid='A'):
        self.hook('UserPromptSubmit', sid)
        self.hook('PostToolUseFailure', sid, tool_name='Bash', tool_input={'command': 'swift test'},
                  error='Exit code 1\nExecuted 12 tests, with 3 failures (0 unexpected)')
        return self.hook('Stop', sid)

    def test_category_and_thought_mutes_and_context_gates(self):
        for name, hold in (('session', lambda: self.gate.set_muted({'session'})), ('thought', lambda: self.gate.set_muted({'thought'})),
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
        self.now += 5
        self.signals.tick(self.now)
        self.assertEqual([post['reason'] for post in self.posts], ['signal.approval_wait'])

    def away(self, away):
        self.presence = 'away' if away else 'present'
        self.gate.user = lambda: user(presence=self.presence, stage='offstage' if away else 'normal')
        if not away:
            self.gate.wake('stage_normal')

    def test_while_the_user_types_a_signal_shows_at_once(self):
        self.gate.user = lambda: user(typing=True)
        self.failed()
        self.assertEqual([post['reason'] for post in self.posts], ['signal.check_failed'])

    def test_of_two_sessions_that_ended_while_the_user_was_away_only_the_newest_is_told(self):
        for again, posts in ((None, ['claude:B']), ('B', []), ('A', ['claude:B'])):
            with self.subTest(again=again):
                self.setUp()
                self.away(True)
                self.failed('A')
                self.failed('B')
                if again:  # a new prompt makes what ended before it old news
                    self.hook('UserPromptSubmit', again)
                self.away(False)
                self.signals.returned()
                self.assertEqual([post['session_id'] for post in self.posts], posts)

    def test_an_approval_that_waited_while_the_user_was_away_is_told_unless_the_welcome_named_it(self):
        for told, posts in (((), ['signal.approval_wait']), (('claude:A',), [])):
            with self.subTest(told=told):
                self.setUp()
                self.away(True)
                self.hook('UserPromptSubmit')
                self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
                self.now += 95
                self.signals.tick(self.now)
                self.assertEqual(self.posts, [])
                self.away(False)
                self.signals.returned(told)
                for _ in range(2):
                    self.now += 5
                    self.signals.tick(self.now)
                self.assertEqual([post['reason'] for post in self.posts], posts)

    def test_a_session_that_ended_while_the_user_was_away_is_told_once(self):
        for told, posts in (((), ['signal.check_failed']), (('claude:B',), ['signal.check_failed']), (('claude:A',), [])):
            with self.subTest(told=told):
                self.setUp()
                self.away(True)
                self.failed()
                self.assertEqual(self.posts, [])
                self.away(False)
                self.signals.returned(told)
                self.now += 5
                self.signals.tick(self.now)
                self.assertEqual([post['reason'] for post in self.posts], posts)

    def test_tests_that_keep_failing_are_told_once_until_they_pass(self):
        self.failed()
        self.gate.user_turn()
        self.failed()
        self.assertEqual([post['reason'] for post in self.posts], ['signal.check_failed'])
        self.hook('UserPromptSubmit')
        self.hook('PostToolUse', tool_name='Bash', tool_input={'command': 'swift test'}, tool_response='Executed 12 tests')
        self.hook('Stop')
        self.now += 3600
        self.failed()
        self.assertEqual([post['reason'] for post in self.posts], ['signal.check_failed'] * 2)

    def test_only_a_turn_that_ended_in_an_error_is_told_as_stopped(self):
        self.hook('UserPromptSubmit')
        for _ in range(3):
            self.now += 4
            self.hook('PostToolUseFailure', tool_name='Bash', tool_input={'command': 'ls x'}, error='no such file')
        self.assertEqual(self.posts, [])
        self.hook('StopFailure', error='rate_limit')
        self.assertEqual([post['reason'] for post in self.posts], ['signal.session_error'])

    def test_a_done_line_never_quotes_a_secret_from_the_assistant_message(self):
        self.hook('UserPromptSubmit')
        self.now += 600
        self.hook('Stop', last_assistant_message='sk-test-1234567890abcdefghij 已经配好。')
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 Endfield 已完成：[已遮蔽:密钥] 已经配好。')


class FakeSemantic:
    """SemanticService.run as the finder sees it: waiting runs while the run waits for its slot, before valid is checked."""

    def __init__(self):
        self.calls, self.waiting = [], None

    def reply(self):
        return 'zh-Hans'

    def run(self, purpose, instructions, evidence, *, valid=lambda: True, **_):
        self.waiting()
        if not valid():
            raise ValueError('semantic_cancelled')
        self.calls.append(evidence)
        return {'run_id': 'semantic-1', 'value': {'found': False}, 'backend': 'codex', 'model': 'fake-model'}


class WorkSignalsTest(unittest.TestCase):
    def setUp(self):
        self.now, self.posts, self.allowed = T0, [], True
        self.summaries = []
        self.worklog = NS(sessions_on=lambda day: [s for s in self.summaries if s['day'] == day],
                          generation=0, character=lambda: 'test')
        self.gate = Gate(enabled=True)
        self.client = FakeSemantic()
        self.signals = Signals(self.gate, NS(post=self.posts.append, log=NO_LOG), NS(snapshot=lambda now: {'sessions': []}),
                               worklog=self.worklog, semantic=self.client, language=lambda: 'zh-Hans', egress=EgressPolicy(), presence=lambda: 'present',
                               allowed=lambda row: self.allowed, clock=lambda: self.now, spawn=lambda fn: fn())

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

    def test_repeat_summaries_are_not_sent_once_consent_changes_while_queued(self):
        def revoke():
            self.allowed = False
        for change, sent in ((lambda: None, 1), (revoke, 0)):
            with self.subTest(change=change):
                self.setUp()
                self.repeat_data()
                self.client.waiting = change
                self.tick(6 * 3600)
                self.assertEqual((len(self.client.calls), self.posts), (sent, []))
