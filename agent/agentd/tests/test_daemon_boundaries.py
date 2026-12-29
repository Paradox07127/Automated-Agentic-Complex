"""Consent, deletion and event ordering at the daemon's handler boundaries."""
import json
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import support
import control_panel
import test_character_agent_semantic as fixture
from daemon.line import Message
from api.handler import Handler
from observation.attention import AttentionStore
from observation.blacklist import Blacklist
from observation.capture import CaptureManager
from test_registry import claude


class DaemonBoundariesTest(unittest.TestCase):
    setUp = fixture.SemanticTests.setUp
    tearDown = fixture.SemanticTests.tearDown
    factory = fixture.SemanticTests.factory

    def handler(self, **query):
        handler = object.__new__(Handler)
        handler.server, handler.query, handler.headers = self.server, {key: [value] for key, value in query.items()}, {}
        handler.json = Mock()
        return handler

    def attention(self):
        blacklist = Blacklist(self.root / 'blacklist.json')
        self.server.attention = AttentionStore(':memory:', blacklist)
        self.addCleanup(self.server.attention.close)
        return blacklist

    def test_coding_routes_share_nothing_without_permission_or_during_quiet(self):
        self.attention()
        s = self.server
        s.registry.ingest(claude('UserPromptSubmit', time.time()))
        for allowed, reading in ((False, 'not_allowed'), (True, 'paused')):
            with self.subTest(reading=reading):
                s.share_agent_sessions = allowed
                if allowed:
                    s.set_quiet_until(s.clock() + 60)
                h = self.handler()
                h._coding_sessions()
                h.json.assert_called_once_with(200, {'reading': reading, 'sessions': []})
                h = self.handler()
                h._coding_session('claude:A')
                h.json.assert_called_once_with(404, {'error': 'unknown_session'})

    def test_coding_list_keeps_outcomes_and_tells_where_to_answer_without_opening_logs(self):
        lists = self.attention()
        s, now = self.server, time.time()
        s.share_agent_sessions = True
        s.registry.clock = lambda: now + 40
        for i, name in enumerate(('Stop', 'StopFailure', 'PermissionRequest', 'PreToolUse')):
            s.registry.ingest(claude(name, now + i, session=str(i), tool_name='AskUserQuestion' if i == 3 else 'Bash',
                                     agentd_origin={'pid': 123} if i == 2 else None))
        s.broker.open('claude', '2', 'Bash')
        self.addCleanup(s.broker.cancel_all)
        h = self.handler()
        with patch('sessions.transcript.find', side_effect=AssertionError):
            h._coding_sessions()
        status, body = h.json.call_args.args
        self.assertEqual((status, body['reading']), (200, 'on'))
        self.assertEqual([(v['id'], v['state'], v['waiting_in'], v['can_jump'], v['state_since']) for v in body['sessions']],
                         [('claude:3', 'awaiting_input', 'app', False, now + 3),
                          ('claude:2', 'awaiting_approval', 'desktop', True, now + 2),
                          ('claude:1', 'error', None, False, now + 1), ('claude:0', 'done', None, False, now)])
        h = self.handler(before='bad')
        h._coding_session('claude:2')
        h.json.assert_called_once_with(400, {'error': 'invalid_cursor'})
        lists.add('titles', '/a')
        h = self.handler()
        h._coding_session('claude:2')
        h.json.assert_called_once_with(404, {'error': 'unknown_session'})

    def test_sessions_list_gives_only_masked_names(self):
        self.attention()
        s = self.server
        s.share_agent_sessions = True
        for key in ('named', 'prompt'):
            s.registry.ingest(claude('UserPromptSubmit', time.time(), session=key))
            s.registry.set_title(('claude', key), 'a@example.org' if key == 'named' else 'private', named=key == 'named')
        h = self.handler()
        with patch.object(s, 'sessions', SimpleNamespace(native_ids=dict, sessions={})):
            h._sessions_list()
        self.assertEqual([r['title'] for r in h.json.call_args.args[1]['sessions']], [s.egress.observed('a@example.org'), None])

    def test_session_sharing_gates_prompt_storage_and_chat(self):
        self.attention()
        s = self.server
        s.share_typed_text = True
        for sharing, plugin in ((False, True), (True, False)):
            with self.subTest(sharing=sharing, plugin=plugin), patch.dict('infra.plugins.resolved', coding_sessions=plugin):
                s.share_agent_sessions = sharing
                marker = f'coding prompt marker {sharing}'
                s.observe_agent_event(claude('UserPromptSubmit', time.time()), {'prompt': marker}, logged=True)
                before = sum(len(session.calls) for session in self.sessions)
                status, reply = s.say(Message('How are things going?'))
                self.assertEqual(status, 202, reply)
                s._wait_for_closing_turns(time.monotonic() + 5)
                self.assertGreater(sum(len(session.calls) for session in self.sessions), before)
                request = self.sessions[-1].calls[-1]
                values = s.activity_db.execute('SELECT text FROM coding_entries').fetchall()
                self.assertEqual((marker in str(request), (marker,) in values), (False, False))

    def test_window_revocation_before_insert(self):
        s = self.server
        blacklist = self.attention()
        support.open_timeline(self, self.root / 'timeline.sqlite', blacklist, s)
        s.capture = CaptureManager(s.feed, blacklist, lambda: None, support.budget_store(self), share_text=True)
        s.privacy_config = self.root / 'privacy.json'
        policy = {'share_screen_text': True}
        s.privacy_config.write_text(json.dumps(policy), encoding='utf-8')
        insert = s.timeline.ingest

        def revoke(rows, *args, **options):
            self.assertEqual(rows[0]['tree']['text'], 'window marker')
            s.privacy_config.write_text(json.dumps({**policy, 'share_screen_text': False}), encoding='utf-8')
            s.sync_privacy()
            return insert(rows, *args, **options)

        with patch.object(s.timeline, 'ingest', revoke):
            self.handler()._timeline_post({'records': [{'ts': time.time(), 'kind': 'click',
                'app': 'Editor', 'tree': {'mode': 'full', 'text': 'window marker'}}]})
        self.assertEqual(s.timeline.db.execute('SELECT * FROM timeline').fetchall(), [])

    def test_deleting_a_conversation_preserves_personal_work(self):
        jobs = self.c.jobs.store
        job = jobs.submit('Draft', {})
        scope = self.c.workspace.create_scope([str(self.root)])['scope_id']
        with self.db:
            self.db.execute("INSERT INTO personal_deliveries(delivery_id,canonical_task_id,run_id,character_id,"
                            "generation,state,outcome,verification_source,title,payload,produced_at)"
                            " VALUES('result','task','done','aster',1,'produced','succeeded','automatic_checks',"
                            "'Report','{}',1)")
        delivery = self.db.execute('SELECT * FROM personal_deliveries').fetchall()
        status, result = self.server.say(Message('Search for the latest report'))
        self.assertEqual(status, 202, result)
        self.server._wait_for_closing_turns(time.monotonic() + 5)
        self.assertTrue(self.c.store.list())
        topics, h = self.server.history.conversations, self.handler()
        h.body = lambda: {'expected_version': topics.get(topics.active)['revision']}
        control_panel.delete(h, topics.active)
        h.json.assert_called_once_with(200, {'deleted': True})
        self.assertEqual(self.server.history.page()[0], [])
        self.assertEqual([run for run in self.c.store.list() if run['run_id'] != 'done'], [])
        self.assertEqual(jobs.get(job['job_id']), job)
        self.assertIsNotNone(self.c.workspace.get_scope(scope))
        self.assertEqual(self.db.execute('SELECT * FROM personal_deliveries').fetchall(), delivery)
