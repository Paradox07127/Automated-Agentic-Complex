"""Desktop contract through the authenticated API and both hook providers."""
import json
from pathlib import Path
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import support
import test_server
from brain.egress import EgressPolicy
from infra.schema import load
from models.usage import PURPOSES
from observation.desktop_presence import TASKS, tool_kind
from sessions.events import normalize_codex
from tool_gateway.registry import BUILTIN

SCHEMA = load(Path(__file__).resolve().parents[3] / 'protocol/C6-agentd-api/schemas/desktop-presence.json')


class DesktopPresenceTests(unittest.TestCase):
    setUp = test_server.ServerTest.setUp
    tearDown = test_server.ServerTest.tearDown
    request = support.request
    hook = test_server.ServerTest.hook
    log = test_server.ServerTest.log

    def codex_log(self, name, session, **extra):
        """A Codex event as its session log gives it: Codex has no hook."""
        payload = {'hook_event_name': name, 'session_id': session, 'cwd': '/w', **extra}
        self.server.observe_agent_event(normalize_codex(payload), payload, logged=True)
        self.server.presence_feed.poke()

    def test_private_endpoint_and_both_providers(self):
        for token in (None, support.HOOK, support.EVENTS):
            self.assertEqual(self.request('GET', '/desktop/presence', token=token)[0], 401)
        self.log('UserPromptSubmit', session='a', prompt='private prompt')
        self.codex_log('UserPromptSubmit', 'b', prompt='private prompt')
        self.codex_log('PreToolUse', 'b', tool_name='Bash', tool_input={'command': 'make SECRET_COMMAND'})
        self.log('UserPromptSubmit', session='c', prompt='private prompt')
        self.log('Stop', session='c', last_assistant_message='private prompt')
        status, value = self.request('GET', '/desktop/presence')
        self.assertEqual(status, 200)
        self.assertEqual({s['id']: s['status'] for s in value['sessions']}, {'claude:c': 'done'})
        self.assertEqual(value['agent']['state'], 'working')
        encoded = json.dumps(value)
        for private in ('private prompt', 'SECRET_COMMAND', 'tool_input', 'last_line'):
            self.assertNotIn(private, encoded)

    def test_the_feed_carries_the_value_the_route_answers_and_keeps_only_the_newest(self):
        self.addCleanup(self.server.broker.cancel_all)
        for tool in ('Edit', 'Bash'):
            card = self.server.broker.open('claude', 'a', tool, tool_summary=tool + ' titled', window=90)
            self.server.presence_feed.check()
        events = [item['data'] for item in self.server.feed.since(0) if item['event'] == 'presence']
        volatile = lambda value: {k: v for k, v in value.items() if k not in ('seq', 'sampled_at')}  # noqa: E731
        self.assertEqual(volatile(events[-1]), volatile(self.request('GET', '/desktop/presence')[1]))
        self.assertEqual([r['title'] for r in events[-1]['pending']['approvals']], ['Bash: Bash titled', 'Edit: Edit titled'])
        self.assertNotIn('titled', json.dumps(events[:-1]))

    def test_a_desktop_on_which_nothing_changes_is_still_looked_at_for_a_visitor(self):
        with patch.object(self.server.visitor, 'presence') as looked:
            self.server.presence_feed.check()
            self.assertIsNone(self.server.presence_feed.check(), 'nothing changed')
        self.assertEqual(looked.call_count, 2)

    def test_a_dragon_visits_a_character_who_draws_in_ink_while_the_desktop_is_quiet(self):
        inked = SimpleNamespace(pack=SimpleNamespace(ink_clip='clip'))
        with patch.object(self.server.spatial, 'chooser', inked):
            self.assertTrue(self.server._visitor_welcome())
            self.server.gate.focus = True
            self.assertFalse(self.server._visitor_welcome())
        with patch.object(self.server.spatial, 'chooser', SimpleNamespace(pack=SimpleNamespace(ink_clip=None))):
            self.assertFalse(self.server._visitor_welcome())

    def test_what_brought_her_mood_about_is_told_but_nothing_the_user_said(self):
        why = lambda: self.request('GET', '/desktop/presence')[1]['role']['body']['mood_why']  # noqa: E731
        self.assertIsNone(why())
        self.server.mood.felt('failed')
        self.assertEqual(why(), 'failed')
        self.server.mood.reset()
        self.server.mood.felt('insult', 3)
        self.assertEqual((self.server.mood.word(), why()), ('down', None))

    def test_a_change_of_her_mood_is_sent_at_once(self):
        """The feed looks by itself only every 10 s."""
        moods = lambda: [item['data']['role']['body']['mood'] for item in self.server.feed.since(0)  # noqa: E731
                         if item['event'] == 'presence' and 'role' in item['data']]
        stopped = threading.Event()
        feed = threading.Thread(target=self.server.presence_feed.run, args=(stopped,), daemon=True)
        feed.start()
        self.addCleanup(feed.join, 5)
        self.addCleanup(self.server.presence_feed.poke)
        self.addCleanup(stopped.set)
        time.sleep(0.5)  # past the first look: the feed waits
        self.server.show_body('relax', 'down', 'normal')
        until = time.monotonic() + 3
        while moods() != ['down'] and time.monotonic() < until:
            time.sleep(0.05)
        self.assertEqual(moods(), ['down'])

    def test_her_activity_is_what_her_body_does_and_the_pose_of_a_busy_session_is_no_thinking(self):
        registry, spatial = self.server.registry, self.server.spatial
        activity = lambda: self.request('GET', '/desktop/presence')[1]['role']['body']['activity']  # noqa: E731
        for chosen, doing, shown in (('relax', None, None), ('think', None, 'accompany'), ('think', 'sit', 'accompany'),
                                     ('think', 'observe', 'observe'), ('relax', 'sit', 'sit'), ('sleep', 'sit', 'sleep')):
            with self.subTest(chosen=chosen, doing=doing):
                registry.set_activity(chosen, 'normal', 'normal')
                spatial.doing = lambda doing=doing: doing
                self.assertEqual(activity(), shown)

    def test_a_passing_reaction_does_not_show_her_mood_over_her_head_again(self):
        faces = lambda: [item['data']['face'] for item in self.server.feed.since(0) if item['event'] == 'mood']  # noqa: E731
        for chosen, mood in (('relax', 'low'), ('react', 'happy'), ('relax', 'low')):
            self.server.registry.set_activity(chosen, mood, mood)
            self.server.presence_feed.check()
        self.assertEqual(faces(), [])
        self.server.registry.set_activity('relax', 'normal', 'normal')
        self.server.presence_feed.check()
        self.assertEqual(len(faces()), 1, 'a real change still shows')

    def test_every_tool_of_hers_has_a_kind_the_desktop_knows(self):
        role = SCHEMA['properties']['role']['properties']
        known = set(role['tool']['enum'])
        # What asks the user is marked as waiting, not as work.
        self.assertEqual({name for name in BUILTIN if tool_kind(name) in ('other', None)}, {'ask_user'})
        for name in (*BUILTIN, 'Bash', 'commandExecution', 'mcp__files__open', 'unheard_of', None):
            self.assertIn(tool_kind(name), known, name)
        self.assertLessEqual(set(TASKS.values()), set(SCHEMA['properties']['tasks']['items']['enum']))

    def test_the_agents_at_work_are_told_by_name_and_number_and_one_that_waits_is_not(self):
        agents = lambda: self.request('GET', '/desktop/presence')[1]['agents']  # noqa: E731
        self.assertEqual(agents(), [])
        for session in ('a', 'b', 'c'):
            self.log('UserPromptSubmit', session=session, prompt='private prompt')
        self.log('PreToolUse', session='c', tool_name='AskUserQuestion', tool_input={})
        self.codex_log('UserPromptSubmit', 'd', prompt='private prompt')
        self.server.egress, self.server.share_agent_sessions = EgressPolicy(), True
        self.server.registry.set_title(('claude', 'a'), 'Test a@example.org', named=True)
        self.assertEqual(agents(), [
            {'agent': 'claude', 'sessions': 2, 'titles': [self.server.egress.observed('Test a@example.org')], 'session_id': None},
            {'agent': 'codex', 'sessions': 1, 'titles': [], 'session_id': 'codex:d'}])
        with patch.object(self.server, 'observation_paused', lambda: True):
            self.assertEqual([agent['titles'] for agent in agents()], [[], []], 'no name while nothing is watched')

    def test_the_features_at_work_are_told_while_they_run(self):
        tasks = lambda: self.request('GET', '/desktop/presence')[1]['tasks']  # noqa: E731
        self.assertEqual(tasks(), [])
        with patch.multiple(self.server, usage=SimpleNamespace(running=lambda: {'worklog_fast', 'worklog_deep', 'memory_extract'}),
                            motion=SimpleNamespace(generating=lambda: True), mocap=SimpleNamespace(analyzing=lambda: True)):
            self.assertEqual(tasks(), ['brief', 'capture', 'memory', 'motion'])
        with patch.object(self.server, 'usage', SimpleNamespace(running=lambda: set(PURPOSES))):
            self.assertEqual(tasks(), sorted(set(TASKS.values())))

    def test_a_game_and_a_dance_are_what_her_body_does(self):
        spatial = self.server.spatial
        activity = lambda: self.request('GET', '/desktop/presence')[1]['role']['body']['activity']  # noqa: E731
        for held in ('at_table', 'dancing', 'following'):
            with self.subTest(held), patch.object(type(spatial), held, lambda self: True):
                self.assertEqual(activity(), {'at_table': 'cards', 'dancing': 'dance', 'following': 'mimic'}[held])
        # Without a word from the shell or the renderer.
        spatial.follow(True)
        self.assertEqual((spatial.dancing(), activity()), (True, 'mimic'))
        spatial.follow(False)
        self.assertNotIn(activity(), ('mimic', 'dance'))

    def test_what_is_stuck_until_the_user_answers_is_counted_once(self):
        waiting = lambda: self.request('GET', '/desktop/presence')[1]['pending']['waiting']  # noqa: E731
        self.log('UserPromptSubmit', session='c', prompt='x')
        self.log('Stop', session='c')
        self.assertEqual(waiting(), 0, 'a finished session holds nothing up')
        self.log('UserPromptSubmit', session='a', prompt='x')
        self.addCleanup(self.server.broker.cancel_all)
        self.server.broker.open('claude', 'a', 'Edit', tool_summary='x', window=90)
        self.assertEqual(waiting(), 1, 'an approval and the session it holds are one')
        self.server.broker.open('agentd', 'd1', 'claude', tool_summary='x', kind='dispatch', window=90)
        self.log('PreToolUse', session='b', tool_name='AskUserQuestion', tool_input={})
        self.assertEqual(waiting(), 3, 'her own approval and another session that waits are one more each')

    def test_a_coding_session_that_goes_on_to_its_next_tool_publishes_nothing(self):
        self.codex_log('UserPromptSubmit', 'b', prompt='x')
        self.server.presence_feed.check()
        for tool in ('Bash', 'apply_patch'):
            self.codex_log('PreToolUse', 'b', tool_name=tool, tool_input={})
            self.assertIsNone(self.server.presence_feed.check())

    def test_a_session_with_a_pending_approval_needs_you_and_shows_only_a_clipped_summary(self):
        for session in ('a', 'b'):
            self.log('UserPromptSubmit', session=session, prompt='x')
        broker = self.server.broker
        self.addCleanup(broker.cancel_all)
        broker.open('claude', 'a', 'Edit', tool_summary='  safe\n ' + 's' * 100, window=90,
                           content_preview='PRIVATE_FILE_CONTENTS', cwd='/PRIVATE_PATH')
        broker.open('codex', 'a', 'Bash', window=90)
        value = self.request('GET', '/desktop/presence')[1]
        self.assertEqual({s['id']: s['status'] for s in value['sessions']}, {'claude:a': 'needs_you'})
        self.assertEqual({r['title'] for r in value['pending']['approvals']}, {('Edit: safe ' + 's' * 100)[:80], 'Bash:'})
        self.assertNotIn('PRIVATE_', json.dumps(value['pending']))
