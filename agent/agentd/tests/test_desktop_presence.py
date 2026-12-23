"""Desktop contract through the authenticated API and both hook providers."""
import json
import unittest

import test_server
from sessions.events import normalize_codex


class DesktopPresenceTests(unittest.TestCase):
    setUp = test_server.ServerTest.setUp
    tearDown = test_server.ServerTest.tearDown
    request = test_server.ServerTest.request
    hook = test_server.ServerTest.hook
    log = test_server.ServerTest.log

    def codex_log(self, name, session, **extra):
        """A Codex event as its session log gives it: Codex has no hook."""
        payload = {'hook_event_name': name, 'session_id': session, 'cwd': '/w', **extra}
        self.server.observe_agent_event(normalize_codex(payload), payload, logged=True)
        self.server.presence_feed.poke()

    def test_private_endpoint_and_both_providers(self):
        for token in (None, test_server.HOOK, test_server.EVENTS):
            self.assertEqual(self.request('GET', '/desktop/presence', token=token)[0], 401)
        self.log('UserPromptSubmit', session='a', prompt='private prompt')
        self.codex_log('UserPromptSubmit', 'b', prompt='private prompt')
        self.codex_log('PreToolUse', 'b', tool_name='Bash', tool_input={'command': 'make SECRET_COMMAND'})
        status, value = self.request('GET', '/desktop/presence')
        self.assertEqual(status, 200)
        sessions = {s['id']: s for s in value['sessions']}
        self.assertEqual(sessions['claude:a']['state'], 'thinking')
        self.assertEqual(sessions['codex:b']['state'], 'running_tool')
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
        self.assertIn(card.request_id, {r['id'] for r in events[-1]['pending']['approvals']})
        self.assertNotIn('titled', json.dumps(events[:-1]))

    def test_a_session_with_a_pending_approval_needs_you_and_shows_only_a_clipped_summary(self):
        for session in ('a', 'b'):
            self.log('UserPromptSubmit', session=session, prompt='x')
        broker = self.server.broker
        self.addCleanup(broker.cancel_all)
        card = broker.open('claude', 'a', 'Edit', tool_summary='  safe\n ' + 's' * 100, window=90,
                           content_preview='PRIVATE_FILE_CONTENTS', cwd='/PRIVATE_PATH')
        other = broker.open('codex', 'a', 'Bash', window=90)
        value = self.request('GET', '/desktop/presence')[1]
        sessions = {s['id']: s for s in value['sessions']}
        self.assertEqual((sessions['claude:a']['approvals'], sessions['claude:a']['status']), ([card.request_id], 'needs_you'))
        self.assertEqual((sessions['claude:b']['approvals'], sessions['claude:b']['status']), ([], 'running'))
        titles = {r['id']: r['title'] for r in value['pending']['approvals']}
        self.assertEqual(titles[card.request_id], ('Edit: safe ' + 's' * 100)[:80])
        self.assertIn(other.request_id, titles)
        self.assertNotIn('PRIVATE_', json.dumps(value['pending']))


if __name__ == '__main__': unittest.main()
