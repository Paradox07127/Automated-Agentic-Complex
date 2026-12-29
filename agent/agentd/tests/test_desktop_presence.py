"""Desktop contract through the authenticated API and both hook providers."""
import json
import threading
import time
import unittest

import support
import test_server
from sessions.events import normalize_codex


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
