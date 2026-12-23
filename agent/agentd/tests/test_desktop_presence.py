"""Desktop contract through the authenticated API and both hook providers."""
import json
from pathlib import Path
import tempfile
import threading
import time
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
from brain.language import ReplyLanguage
from voice.voice_provider import NoVoice


def agent(setting='zh-Hans', **attrs):
    """A character agent double whose reply language setting is setting."""
    return SimpleNamespace(reply_language=ReplyLanguage(),
                           settings=SimpleNamespace(snapshot=lambda: {'reply_language': setting}), **attrs)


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

    def test_reset_and_shutdown_do_not_publish_old_presence(self):
        for field in ('resetting', 'closing'):
            setattr(self.server, field, True)
            try: self.assertEqual(self.request('GET', '/desktop/presence')[0], 503)
            finally: setattr(self.server, field, False)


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

    def test_proactive_speech_is_off_while_light_ai_is_off(self):
        from infra import plugins
        with patch.dict(plugins.resolved, {"light_ai": False}):
            self.assertFalse(snapshot(self.server)['proactive_speech'])
        with patch.dict(plugins.resolved, {"light_ai": True}):
            self.assertTrue(snapshot(self.server)['proactive_speech'])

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

    def test_pending_approval_since_is_the_same_on_every_snapshot(self):
        ticks = iter(range(1000))
        self.broker.clock = lambda: next(ticks) * 1e-6
        self.broker.open('claude', 'one', 'Edit', window=90)
        first, second = (snapshot(self.server, now=self.now)['pending']['approvals'][0]['since'] for _ in range(2))
        self.assertEqual(first, second)

    def test_pending_results_come_from_one_query_and_include_one_older_than_the_newest_hundred(self):
        from character_agent.services.deliveries import DeliveryService
        self.server.character_agent.deliveries = DeliveryService(Memory(self.db), self.store, self.server.tasks, self.jobs,
                                                                 validate_scope=lambda scope_id: None)
        with self.db:
            self.db.executemany('INSERT INTO personal_deliveries(delivery_id,canonical_task_id,run_id,character_id,generation,state,'
                'outcome,verification_source,title,payload,produced_at) VALUES(?,?,?,?,1,?,?,?,?,?,?)',
                [('d%03d' % i, 't%03d' % i, 'r%03d' % i, 'aster', 'viewed' if i == 200 else 'accepted', 'succeeded',
                  'unverified', 'Result', '{}', self.now - i) for i in range(250)])
        queries = []
        self.db.set_trace_callback(lambda sql: queries.append(sql) if 'personal_deliveries' in sql else None)
        try: value = snapshot(self.server, now=self.now)['pending']
        finally: self.db.set_trace_callback(None)
        self.assertEqual([r['id'] for r in value['results']], ['d200'])
        self.assertEqual(len(queries), 1)

    def test_pending_tasks_include_jobs_that_wait_for_the_user(self):
        states = {}
        for state in ('needs_review', 'interrupted', 'cancelled', 'failed'):
            self.now += 1
            job = self.jobs.submit('Task ' + state, {'user_request': 'PRIVATE_TRANSCRIPT'})
            self.jobs.settle(job['job_id'], state, from_states=('queued',))
            states[job['job_id']] = state
        value = snapshot(self.server, now=self.now)['pending']
        self.assertEqual(sorted((states[r['id']], r['state']) for r in value['tasks']),
                         [('interrupted', 'interrupted'), ('needs_review', 'needs_review')])

    def test_pending_results_count_viewed_but_undecided_deliveries(self):
        from character_agent.services.deliveries import DeliveryService
        deliveries = DeliveryService(Memory(self.db), self.store, self.server.tasks, self.jobs,
                                     validate_scope=lambda scope_id: None, clock=lambda: self.now)
        self.server.character_agent.deliveries = deliveries
        produced = {}
        for ident in ('kept', 'decided'):
            self.server.tasks.create(ident, 'character', self.tmp.name, 'Result ' + ident, 'workspace_write')
            for state in ('approved', 'running', 'returned', 'verifying', 'needs_review'):
                self.server.tasks.transition(ident, state)
            self.store.begin('run-' + ident, 'conversation', 'aster', 1, delivery_eligible=True)
            self.store.finish('run-' + ident, 'completed', task_id=ident, result={'artifacts': []})
            value = deliveries.produce('run-' + ident)
            produced[ident] = deliveries.receipt(value['delivery_id'], 'viewed', expected_revision=value['revision'],
                                                 generation=value['generation'])
        decided = produced['decided']
        deliveries.decide(decided['canonical_task_id'], decided['delivery_id'], 'accept',
                          expected_revision=decided['revision'], generation=decided['generation'])
        value = snapshot(self.server, now=self.now)['pending']
        self.assertEqual([(r['id'], r['state']) for r in value['results']],
                         [(produced['kept']['delivery_id'], 'viewed')])

    def at(self, days, hour, minute=0):
        """Epoch seconds at hour:minute local time, days after self.now's local day."""
        t = time.localtime(self.now)
        return time.mktime((t.tm_year, t.tm_mon, t.tm_mday + days, hour, minute, 0, 0, 0, -1))

    def test_pending_reminders_are_the_ones_due_today_and_the_overdue_triggered_ones_by_due_time(self):
        commitments = self.server.commitments
        self.now = self.at(0, 12)
        overdue = commitments.add('昨晚的提醒', self.at(-1, 20))
        rang = commitments.add('11 点的提醒', self.at(0, 11))
        delivered = commitments.add('10 点已送达', self.at(0, 10))
        cancelled = commitments.add('取消了', self.at(0, 9))
        self.assertEqual(len(commitments.due()), 4)
        commitments.fulfill(delivered['id'], None)
        commitments.cancel(cancelled['id'])
        later = commitments.add('下午组会', self.at(0, 15, 30))
        commitments.add('明早的提醒', self.at(1, 9))
        commitments.add('等 codex 做完', None, trigger={'kind': 'session_done', 'agent': 'codex'})
        value = snapshot(self.server, now=self.now)['pending']
        self.assertEqual(value['reminders'], [
            {'id': overdue['id'], 'text': '昨晚的提醒', 'due_at': self.at(-1, 20), 'state': 'triggered'},
            {'id': rang['id'], 'text': '11 点的提醒', 'due_at': self.at(0, 11), 'state': 'triggered'},
            {'id': later['id'], 'text': '下午组会', 'due_at': self.at(0, 15, 30), 'state': 'armed'}])
        self.assertEqual(value['reminders_more'], 0)


if __name__ == '__main__': unittest.main()
