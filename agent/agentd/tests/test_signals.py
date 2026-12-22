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
from support import NO_LOG, NO_SEMANTIC  # noqa: E402
from test_check_result import SWIFT  # noqa: E402

T0 = datetime.datetime(2026, 11, 2, 12).timestamp()


class SignalsTest(unittest.TestCase):
    def setUp(self):
        self.now, self.posts = T0, []
        self.gate = Gate(enabled=True)
        self.registry = Registry(clock=lambda: self.now, coalesce=0)
        self.presence, self.allowed, self.pending = 'present', True, []
        self.own = NS(own_id=lambda sid: 'own:A' if sid == 'owned' else sid)
        self.away = False
        self.signals = Signals(self.gate, NS(post=lambda data: self.posts.append(data), log=NO_LOG), self.registry,
                               semantic=NO_SEMANTIC, egress=EgressPolicy(), sessions=self.own, presence=lambda: self.presence,
                               allowed=lambda row: self.allowed, pending=lambda: self.pending,
                               clock=lambda: self.now, absent=lambda: self.away)

    def leave(self):
        self.away, self.presence = True, 'away'

    def back(self):
        """user_now's return."""
        self.away, self.presence = False, 'present'
        self.signals.returned()

    def hook(self, name, sid='A', **body):
        event = normalize_claude({'hook_event_name': name, 'session_id': sid, 'cwd': '/work/Endfield', **body},
                                 now=self.now)
        event.request_id = body.get('request_id')
        before = self.registry.sessions.get(event.key)
        was = before.state if before else None
        self.signals.on_hook(event, body)
        self.registry.ingest(event)
        after = self.registry.sessions.get(event.key)
        return self.signals.on_transition(was, after.to_dict() if after else None, event)

    def failed(self, sid='A'):
        self.hook('UserPromptSubmit', sid)
        self.hook('PostToolUseFailure', sid, tool_name='Bash', tool_input={'command': 'swift test'}, **SWIFT)
        return self.hook('Stop', sid)

    def test_no_glance_for_other_tools_her_own_sessions_or_while_quiet(self):
        looked = []
        self.signals.look = looked.append
        self.hook('PreToolUse', tool_name='Bash', tool_input={'command': 'open -a Notes', 'app': 'Notes'})
        self.hook('PreToolUse', tool_name='mcp__computer-use__screenshot', tool_input={})
        self.hook('PreToolUse', tool_name='mcp__computer-use__request_access', tool_input={'apps': ['Notes']})
        self.hook('PreToolUse', tool_name='mcp__other__app_click', tool_input={'app': 'Notes'})
        self.hook('PreToolUse', 'owned', tool_name='mcp__computer-use__app_click', tool_input={'app': 'Notes'})
        self.registry.set_quiet(True)
        self.hook('PreToolUse', tool_name='mcp__computer-use__app_click', tool_input={'app': 'Notes'})
        self.assertEqual(looked, [])

    def test_category_and_thought_mutes_and_context_gates(self):
        for mute in ('session', 'thought'):
            with self.subTest(mute=mute):
                self.setUp()
                self.gate.set_muted({mute})
                self.failed()
                self.assertEqual(self.posts, [])
        for flag in ('focus', 'meeting', 'fullscreen'):
            with self.subTest(flag=flag):
                self.setUp()
                setattr(self.gate, flag, True)
                self.failed()
                self.assertEqual(self.posts, [])

    def test_approval_wait_silent_while_quiet_and_posts_after(self):
        self.gate.meeting_manual = True
        self.hook('UserPromptSubmit')
        self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'swift test'})
        self.now += 95
        self.signals.tick(self.now)
        self.assertEqual(self.posts, [])
        self.gate.meeting_manual = False
        self.now += 5
        self.signals.tick(self.now)
        self.assertEqual([post['reason'] for post in self.posts], ['signal.approval_wait'])

    def test_away_approval_is_dropped_if_stale_on_return(self):
        self.leave()
        self.hook('UserPromptSubmit')
        self.hook('PermissionRequest', tool_name='Bash', tool_input={'command': 'ls'})
        self.now += 90
        self.signals.tick(self.now)
        self.now += 30
        self.back()
        self.signals.tick(self.now)
        self.assertEqual(self.posts, [])

    def test_reset_drops_the_held_signal_and_the_failures_seen(self):
        self.gate.typing = True
        self.failed()
        self.signals.reset()
        self.gate.typing = False
        self.now += 5
        self.signals.tick(self.now)
        self.assertEqual(self.posts, [])
        self.failed()
        self.signals.reset()
        self.gate.user_turn()
        self.failed()
        self.assertEqual(len(self.posts), 2)

    def test_away_holds_only_newest_and_rechecks_consent(self):
        self.leave()
        self.failed('A')
        self.now += 5
        self.failed('B')
        self.assertEqual(self.posts, [])
        self.back()
        self.signals.tick(self.now)
        self.assertEqual([p['session_id'] for p in self.posts], ['claude:B'])
        self.now += 5
        self.signals.tick(self.now)
        self.assertEqual(len(self.posts), 1)
        self.leave()
        self.failed('C')
        self.allowed = False
        self.now += 5
        self.back()
        self.signals.tick(self.now)
        self.assertEqual(len(self.posts), 1)

    def test_a_done_line_never_quotes_a_secret_from_the_assistant_message(self):
        self.hook('UserPromptSubmit')
        self.now += 600
        self.hook('Stop', last_assistant_message='sk-test-1234567890abcdefghij 已经配好。')
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 Endfield 已完成：[已遮蔽:密钥] 已经配好。')

    def test_a_long_done_sentence_is_said_whole(self):
        sentence = '渲染管线的材质、描边、泛光、阴影和抗锯齿都已经迁到新的统一着色器框架上，两个平台的截图对比全部通过，没有新的回归。'
        self.hook('UserPromptSubmit')
        self.now += 600
        self.hook('Stop', last_assistant_message=sentence + '下一步再看性能。')
        self.assertEqual(self.posts[0]['text'], 'Claude Code 在 Endfield 已完成：' + sentence)

    def test_failed_long_turn_has_no_done_message_and_signals_keep_their_daily_cap(self):
        for i in range(13):
            self.failed(str(i))
        self.assertEqual(len(self.posts), 12)
        self.hook('UserPromptSubmit', 'long')
        self.now += 600
        self.hook('PostToolUseFailure', 'long', tool_name='Bash', tool_input={'command': 'swift test'}, **SWIFT)
        self.hook('Stop', 'long', last_assistant_message='结束了。')
        self.assertFalse(any(p['reason'] == 'signal.turn_done' for p in self.posts))


class WorkSignalsTest(unittest.TestCase):
    def setUp(self):
        from test_repeat_finder import FakeSemantic
        self.now, self.posts, self.presence, self.allowed = T0, [], 'present', True
        self.cards = [dict(id='task-A', title='修渲染', status='active', next_step='检查材质', last_at=T0 - 25 * 3600)]
        self.linked, self.summaries, self.rows, self.jobs = [], [], [], []
        self.worklog = NS(tasks=lambda statuses: [c for c in self.cards if c['status'] in statuses],
                          sessions_for_task=lambda ident: self.linked,
                          sessions_on=lambda day: [s for s in self.summaries if s['day'] == day],
                          generation=0, character=lambda: 'test')
        self.gate = Gate(enabled=True)
        self.client = FakeSemantic()
        self.away = False
        self.signals = Signals(self.gate, NS(post=self.posts.append, log=NO_LOG), NS(snapshot=lambda now: {'sessions': self.rows}),
                               worklog=self.worklog, semantic=self.client, egress=EgressPolicy(), presence=lambda: self.presence,
                               allowed=lambda row: self.allowed, clock=lambda: self.now, spawn=lambda fn: fn(),
                               absent=lambda: self.away)

    leave, back = SignalsTest.leave, SignalsTest.back

    def tick(self, seconds=0):
        self.now += seconds
        self.signals.tick(self.now)

    def repeat_data(self):
        self.cards = []
        self.summaries = [dict(id=ident, day=day, title='整理日报', body={}, state='completed',
                               agent='claude', session_key=ident)
                          for ident, day in (('a', '2026-10-31'), ('b', '2026-11-01'), ('c', '2026-11-02'))]

    def test_task_and_thought_mutes(self):
        self.tick()
        for mute in ('task', 'thought'):
            self.gate.set_muted({mute})
            self.tick(300)
            self.assertEqual(self.posts, [])

    def test_after_less_on_a_repeat_the_daily_repeat_check_asks_no_model(self):
        self.repeat_data()
        self.assertTrue(self.gate.admit('repeat', 'P2', key='r', subject='earlier', value=1.0)[0])
        self.gate.feedback('r', 'less')
        self.tick()
        self.tick(6 * 3600)
        self.assertEqual((self.client.calls, self.posts), ([], []))

    def test_a_repeat_found_across_a_reset_is_dropped(self):
        self.repeat_data()
        self.signals.spawn = self.jobs.append
        self.tick(6 * 3600)
        self.signals.reset()
        self.jobs.pop()()
        self.assertEqual(self.posts, [])

    def test_repeat_summaries_are_not_sent_once_consent_or_reset_changes_while_queued(self):
        def revoke():
            self.allowed = False
        for change in (revoke, lambda: self.signals.reset()):
            with self.subTest(change=change):
                self.setUp()
                self.repeat_data()
                self.client.waiting = change
                self.tick(6 * 3600)
                self.assertEqual((self.client.calls, self.posts), ([], []))

    def test_repeat_second_attempt_is_not_sent_after_consent_is_revoked(self):
        self.repeat_data()
        self.client.answer['what'] = 'checking the vendor sheet'  # not the reply language: a second attempt follows

        def revoke_after_first():
            if self.client.calls:
                self.allowed = False
        self.client.waiting = revoke_after_first
        self.tick(6 * 3600)
        self.assertEqual((len(self.client.calls), self.posts), (1, []))

    def test_repeat_late_result_after_delete_or_character_switch_is_dropped(self):
        for change in ('delete', 'switch'):
            with self.subTest(change=change):
                self.setUp()
                self.repeat_data()
                self.signals.spawn = self.jobs.append
                self.tick(6 * 3600)
                self.assertEqual(len(self.jobs), 1)
                if change == 'delete':
                    self.worklog.generation += 1
                else:
                    self.worklog.character = lambda: 'other'
                self.jobs.pop()()
                self.assertEqual(self.posts, [])
