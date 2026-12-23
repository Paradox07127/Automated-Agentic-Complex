"""Desktop contract through the authenticated API and both hook providers."""
import json
from pathlib import Path
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import test_server
from sessions.approvals import ApprovalBroker
from sessions.events import normalize_codex
from character_agent.services.interactions import InteractionService
from character_agent.services.jobs import JobStore
from character_agent.services.store import RunStore
from character.focus import Focus
from personal.commitments import Commitments
from personal.memory import Memory
from infra.store import open_store
from sessions.tasks import TaskLedger
from observation.desktop_presence import snapshot
from voice.voice_provider import NoVoice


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


class PendingPresenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=Path(__file__).parent)
        self.addCleanup(self.tmp.cleanup)
        self.now = 1800000000.
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.addCleanup(self.store.close)
        self.db = open_store(Path(self.tmp.name) / 'domain.sqlite')
        self.addCleanup(self.db.close)
        self.interactions = InteractionService(self.store, clock=lambda: self.now)
        self.jobs = JobStore(Memory(self.db), clock=lambda: self.now)
        self.broker = ApprovalBroker(clock=lambda: self.now - 1700000000)
        self.server = SimpleNamespace(
            registry=SimpleNamespace(snapshot=lambda: {'sessions': []}, activity='relax', mood=None,
                                     cv=threading.RLock(), desktop_retired={}, desktop_seen={}),
            sessions=None, character='aster', character_state=lambda: {'character_id': 'aster'},
            character_agent=SimpleNamespace(store=self.store, interactions=self.interactions,
                                            jobs=SimpleNamespace(store=self.jobs)), reply_language_code=lambda: 'zh-Hans',
            broker=self.broker, tasks=TaskLedger(self.db),
            commitments=Commitments(self.db, clock=lambda: self.now), _mouth_lock=threading.Lock(), rituals=None,
            focus=Focus(clock=lambda: self.now), consent=SimpleNamespace(snapshot=lambda: ({'typed_text': True}, 1)),
            _streaming_lines=0, thoughts=None, voice=NoVoice(), muted=False, observation_paused=lambda: False,
            interaction=SimpleNamespace(proactive_speech=True), gate=SimpleNamespace(enabled=True), attention=None,
            _session_hidden=lambda row: False)
        self.server.registry.titles = dict

    def rows(self, *rows):
        """Registry rows (Session.to_dict) from (name, state, since, extra) tuples."""
        self.server.registry.snapshot = lambda: {'sessions': [
            {'source': 'claude', 'session_id': name, 'display_session': 'claude:' + name, 'cwd': '/w',
             'effective_state': state, 'since': since, 'pending_approvals': [], 'tool_name': None,
             'tool_category': None, 'tool_target': None, 'last_tool_name': None, 'last_tool_target': None,
             'outcomes': [], 'observed_at': since, **extra} for name, state, since, extra in rows]}

    def test_session_with_a_pending_approval_needs_you_and_lists_only_its_own(self):
        self.rows(('a', 'running_tool', self.now - 1, {}), ('b', 'thinking', self.now - 2, {}))
        mine = [self.broker.open('claude', 'a', 'Bash', window=90), self.broker.open('claude', 'a', 'Edit', window=90)]
        other = self.broker.open('codex', 'a', 'Bash', window=90)
        value = snapshot(self.server, now=self.now)
        sessions = {s['id']: s for s in value['sessions']}
        self.assertEqual(sorted(sessions['claude:a']['approvals']), sorted(c.request_id for c in mine))
        self.assertEqual(sessions['claude:a']['status'], 'needs_you')
        self.assertEqual((sessions['claude:b']['approvals'], sessions['claude:b']['status']), ([], 'running'))
        self.assertIn(other.request_id, [r['id'] for r in value['pending']['approvals']])

    def test_pending_approval_exposes_only_tool_and_clipped_card_summary(self):
        with patch('sessions.approvals.time.time', return_value=self.now):
            card = self.broker.open('claude', 'one', 'Edit', tool_summary='  safe\n ' + 's' * 100,
                                    content_preview='PRIVATE_FILE_CONTENTS',
                                    dispatch={'prompt': 'PRIVATE_TOOL_INPUT'}, cwd='/PRIVATE_PATH')
        value = snapshot(self.server, now=self.now)['pending']
        self.assertEqual(value['approvals'], [{'id': card.request_id, 'generation': card.generation,
                         'title': ('Edit: safe ' + 's' * 100)[:80], 'since': self.now}])
        self.assertNotIn('PRIVATE_', json.dumps(value))


if __name__ == '__main__': unittest.main()
