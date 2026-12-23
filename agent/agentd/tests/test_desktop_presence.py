"""Desktop contract through the authenticated API and both hook providers."""
import json
import unittest

import test_server
from sessions.events import normalize_codex
from observation.desktop_presence import snapshot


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
        self.assertEqual(sessions['codex:b']['activity'], '工具执行中')
        self.assertEqual((sessions['codex:b']['tool'], sessions['codex:b']['target']), ('Bash', 'make'))
        encoded = json.dumps(value)
        for private in ('private prompt', 'SECRET_COMMAND', 'tool_input', 'last_line'):
            self.assertNotIn(private, encoded)

    def test_session_title_is_its_first_prompt_kept_only_with_typed_text(self):
        self.server.share_typed_text = True
        self.log('UserPromptSubmit', session='a', prompt='  修一下\n  构建 ' + 'x' * 100)
        self.log('UserPromptSubmit', session='a', prompt='second prompt')
        self.codex_log('PreToolUse', 'b', cwd='/work/orbit', tool_name='Bash')
        titles = lambda: {s['id']: s['title'] for s in snapshot(self.server)['sessions']}  # noqa: E731
        self.assertEqual(titles(), {'claude:a': ('修一下 构建 ' + 'x' * 100)[:60], 'codex:b': 'orbit'})
        self.server.share_typed_text = False  # revoked: the kept title is no longer shown
        self.assertEqual(titles(), {'claude:a': 'w', 'codex:b': 'orbit'})
        self.log('UserPromptSubmit', session='c', prompt='not kept')
        self.server.share_typed_text = True
        self.assertEqual(titles()['claude:c'], 'w')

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
