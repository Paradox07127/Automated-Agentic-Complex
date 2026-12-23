"""Character-owned topics and shared or private user facts at their product boundaries."""
import sqlite3
import threading
import unittest
from unittest.mock import patch

import test_character_agent_semantic as semantic
from test_plugin_routes import request


class OwnershipTest(unittest.TestCase):
    setUp = semantic.SemanticTests.setUp
    tearDown = semantic.SemanticTests.tearDown
    factory = semantic.SemanticTests.factory
    findings = semantic.SemanticTests.findings

    def topics(self, character):
        code, body = request(self.server, 'GET', '/conversations?character=' + character)
        self.assertEqual(code, 200)
        return body

    def test_each_character_keeps_her_own_active_topic(self):
        a = request(self.server, 'POST', '/conversations', {'title': 'A'})[1]
        before = self.c._ensure_runtime()
        self.server._live_lines.add(threading.Event())
        code, b = request(self.server, 'POST', '/conversations', {'character_id': 'birch', 'title': 'B'})
        self.assertEqual(code, 201)
        request(self.server, 'POST', '/conversations', {'character_id': 'birch', 'title': 'B2'})
        generation = self.server.history_generation
        self.assertEqual(request(self.server, 'POST', '/conversations/' + b['id'] + '/activate',
                                 {'expected_version': b['revision']})[0], 200)
        for character, topic, other in [('aster', a, b), ('birch', b, a)]:
            body = self.topics(character)
            self.assertEqual(body['character'], character)
            self.assertEqual({r['character_id'] for r in body['conversations']}, {character})
            self.assertNotIn(other['id'], [r['id'] for r in body['conversations']])
            self.assertEqual([r['id'] for r in body['conversations'] if r['active']], [topic['id']])
        self.assertEqual(request(self.server, 'GET', '/conversations?character=missing'),
                         (404, {'error': 'unknown_character'}))
        path = '/conversations/' + b['id']
        code, archived = request(self.server, 'PUT', path, {'expected_version': b['revision'] + 1, 'archived': True})
        self.assertEqual(code, 200)
        self.assertFalse(archived['active'])
        self.assertIn(archived, self.topics('birch')['conversations'])
        self.assertEqual(request(self.server, 'DELETE', path, {'expected_version': archived['revision']})[0], 200)
        self.assertEqual(self.server.history_generation, generation)
        self.assertIs(self.c._ensure_runtime(), before)

    def test_pending_deletion_survives_a_role_switch_without_affecting_the_new_role(self):
        from traces.trace_store import TraceStore
        server = self.server
        server.trace = TraceStore(self.db, server.registry.epoch, lock=server.history.lock)
        topics = {}
        traces = {}
        for role, marker in (('aster', 'targetword'), ('birch', 'retainedword')):
            topic = server.history.conversations.create(title=role, character_id=role)
            topics[role] = topic
            server.history.record(turn_id=role, source='text', character_id=role, persona_revision='1',
                user_text=marker, reply=marker, state='completed', started_at=1, conversation_id=topic['id'])
            traces[role] = server._open_trace(role, 1, 'text', marker, detached=True)['trace_id']
            self.c.store.begin(role, topic['id'], role, 1)
            self.c.store.finish(role, 'completed')
            self.c.memory_journal.turn(role, marker, 'pi', 'test', role, {}).open(lambda: True)
        server.memory.add('independent fact', 'asserted_by_user', manual=True)
        target, retained = topics['aster'], topics['birch']
        path, body = '/conversations/' + target['id'], {'expected_version': target['revision']}
        with server._switch_lock, server._write_lock:
            server.history.conversations.begin_delete(target['id'], body, runs=self.c.store)
        status, prepared = server.prepare_switch('birch')
        self.assertEqual(status, 200)
        self.assertEqual(server.commit_switch(prepared['switch_id'])[0], 200)
        self.assertIsNone(self.c.store.get('aster'))
        self.assertIsNone(self.c.memory_journal.get('aster'))
        self.assertNotIn('targetword', str(server.trace.turn(traces['aster'], with_text=True)))
        self.assertEqual(request(server, 'DELETE', path, body), (200, {'deleted': True}))
        self.assertEqual(self.topics('birch')['conversations'][0]['id'], retained['id'])
        self.assertEqual(len(server.history.search('retainedword', skip_recent=0)), 1)
        self.assertIsNotNone(self.c.store.get('birch'))
        self.assertIsNotNone(self.c.memory_journal.get('birch'))
        self.assertIn('retainedword', str(server.trace.turn(traces['birch'], with_text=True)))
        self.assertEqual([row['text'] for row in server.memory.active()], ['independent fact'])
        with self.assertRaisesRegex(ValueError, 'conversation_not_active'):
            self.c.store.begin('late-run', target['id'], 'aster', 1)

    def test_background_submission_cannot_recreate_a_deleted_owner(self):
        topic = self.server.history.conversations.list()[0]
        body = {'expected_version': topic['revision']}
        submit = self.c.jobs.store.submit

        def delete_before_insert(*args, **kwargs):
            self.assertEqual(kwargs['conversation_id'], topic['id'])
            self.assertEqual(request(self.server, 'DELETE', '/conversations/' + topic['id'], body),
                             (200, {'deleted': True}))
            return submit(*args, **kwargs)

        with patch.object(self.c.jobs.store, 'submit', side_effect=delete_before_insert):
            with self.assertRaisesRegex(ValueError, 'schedule_conversation_unavailable'):
                self.c.submit_job('Late title', 'Late request', 'Late instruction', config=self.c.settings.snapshot())
        self.assertEqual(self.c.jobs.store.list(), [])

    def test_jobs_and_history_keep_their_owners(self):
        semantic.SemanticTests.source(self)
        job = {'job_id': 'birch-job', 'payload': {'user_request': 'read', 'character_id': 'birch'},
               'updated_at': 2, 'result': {}, 'state': 'succeeded'}
        with patch.object(self.c.jobs.store, 'results_since', return_value=[job]):
            batch = self.pipeline.sources()
            self.assertEqual([r['kind'] for r in batch], ['conversation'])
            self.pipeline.run_once()
            self.assertEqual(self.pipeline.sources()[0]['character_id'], 'birch')

    def test_failed_switch_leaves_old_topic_and_runtime(self):
        server = self.server
        runtime = self.c._ensure_runtime()
        old = (server.character, server.mouth, server.history.conversations.active)
        status, prepared = server.prepare_switch('birch')
        self.assertEqual(status, 200)
        with patch.object(server.history, 'window', side_effect=sqlite3.OperationalError('read failed')):
            self.assertEqual(server.commit_switch(prepared['switch_id'])[0], 500)
        self.assertEqual((server.character, server.mouth, server.history.conversations.active), old)
        self.assertIs(self.c.runtime, runtime)
        self.assertFalse(runtime._closed)

    def test_switch_keeps_its_commit_when_retiring_the_old_runtime_fails(self):
        server = self.server
        runtime = self.c._ensure_runtime()
        self.addCleanup(runtime.close)
        original_topic = server.history.conversations.active
        _, opened = request(server, 'POST', '/character/prepare', {'id': 'birch'})
        body = {'switch_id': opened['switch_id']}
        with patch.object(runtime, 'close', side_effect=OSError('isolated runtime close failure')) as close:
            done = request(server, 'POST', '/character/commit', body)
            self.assertEqual(done, (200, {'id': 'birch', 'character_generation': 1}))
            self.assertEqual(request(server, 'POST', '/character/commit', body), done)
            close.assert_called_once()
        self.assertIsNone(self.c.runtime)
        self.assertEqual(request(server, 'POST', '/character/abort', body), (409, {'error': 'committed', 'id': 'birch'}))
        self.assertNotEqual(server.history.conversations.active, original_topic)
        self.assertIsNot(self.c._ensure_runtime(), runtime)
        self.assertEqual(self.c.runtime.conversation_id, server.history.conversations.active)

    def test_late_record_trace_and_receipt_stay_in_old_topic(self):
        from traces.trace_store import TraceStore
        s = self.server
        s.trace = TraceStore(self.db, 1, lock=s.history.lock)
        topic = s.history.conversations.active
        trace = s._open_trace('old', 0, 'text', 'earlier')
        trace['conversation_id'] = topic
        s._cut_lines['old'] = ({'role': 'user', 'content': 'earlier'}, [], [], topic)
        s.set_character('birch')
        s._record(trace, 'text', 'earlier', '', 'cancelled', 1)
        s._cancel_acked(trace)
        s._settle('old', 'heard')
        rows = s.history.conversations.turns(topic)['turns']
        # The page keeps the reply the row was written with; her model reads what was heard (raw_reply).
        self.assertEqual([(r['character_id'], r['state'], r['reply'], r['raw_reply']) for r in rows],
                         [('aster', 'interrupted', '', 'heard')])
        self.assertFalse(s.mouth.history)
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM trace_events WHERE kind='cancel.acked' AND turn_id='old'").fetchone())

    def test_absent_character_cannot_receive_messages(self):
        a = request(self.server, 'POST', '/conversations', {'title': 'A'})[1]
        self.server.set_character('birch')
        self.assertEqual(request(self.server, 'POST', '/conversations/' + a['id'] + '/messages', {'text': 'hello'}),
                         (409, {'error': 'character_not_present', 'character_id': 'aster'}))

    def test_prompt_and_read_routes_respect_memory_ownership(self):
        for scope, text in [('character', 'tea is our nickname'), ('shared', 'tea is my preference')]:
            turn = self.c.memory_journal.turn(scope, 'remember ' + text, 'codex', 'fixture', 'aster', {})
            turn.open(lambda: True)
            args = {'operation': 'add', 'kind': 'preference', 'text': text, 'evidence_quote': text}
            if scope == 'character':
                args['scope'] = scope
            self.assertEqual(turn.call('memory_propose', args).get('outcome'), 'stored')
            turn.finish('completed')
        private, shared = self.server.memory.active()
        self.server.memory.correct(private['fact_id'], 'tea is our secret nickname')
        for cid, expected in [('aster', {private['fact_id'], shared['fact_id']}), ('birch', {shared['fact_id']})]:
            knowledge = self.c.knowledge(character_id=cid)
            profile = knowledge.call('personal_profile', {})['items']
            related = knowledge.related_facts('tea', set(), limit=5, max_chars=4000)
            for rows in (profile, related):
                self.assertEqual({row['id'] for row in rows}, expected)
            self.server.set_character(cid)
            turn = self.c.prepare('prompt-' + cid, 'tea', threading.Event(), self.server.turn_generation,
                                  'text', {'remember': True, 'reset': -1})
            self.assertIsNone(turn.error)
            # The profile is in the system prompt, the related facts in the turn's material.
            call = self.sessions[-1].calls[-1]
            prompt = call['system_prompt'] + call['prompt']
            self.assertIn(shared['text'], prompt)
            self.assertEqual('tea is our secret nickname' in prompt, cid == 'aster')
        for route in ('/memory', '/memory/export'):
            for owner, expected in [('shared', shared), ('aster', private)]:
                facts = request(self.server, 'GET', route + '?owner=' + owner)[1]['facts']
                self.assertEqual([(r['fact_id'], r['owner']) for r in facts],
                                 [(expected['fact_id'], None if owner == 'shared' else owner)])
