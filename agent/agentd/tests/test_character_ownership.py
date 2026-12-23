"""Character-owned topics and shared or private user facts at their product boundaries."""
import threading
import unittest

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

    def test_deleting_a_role_s_topic_after_a_switch_leaves_the_new_role_s(self):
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
        status, prepared = server.prepare_switch('birch')
        self.assertEqual(status, 200)
        server.memory.character_came('aster')  # as the start of agentd notes it
        self.assertEqual(server.commit_switch(prepared['switch_id'])[0], 200)
        self.assertEqual([[server.memory.was_there(role)(at, at + 1) for at in (1, server.clock())] for role in ('aster', 'birch')], [[True, False], [False, True]])
        self.assertEqual(request(server, 'DELETE', path, body), (200, {'deleted': True}))
        self.assertIsNone(self.c.store.get('aster'))
        self.assertIsNone(self.c.memory_journal.get('aster'))
        self.assertNotIn('targetword', str(server.trace.turn(traces['aster'], with_text=True)))
        self.assertEqual(self.topics('birch')['conversations'][0]['id'], retained['id'])
        self.assertEqual(len(server.history.search('retainedword', 'birch', 5)), 1)
        self.assertIsNotNone(self.c.store.get('birch'))
        self.assertIsNotNone(self.c.memory_journal.get('birch'))
        self.assertIn('retainedword', str(server.trace.turn(traces['birch'], with_text=True)))
        self.assertEqual([row['text'] for row in server.memory.active()], ['independent fact'])
        with self.assertRaisesRegex(ValueError, 'conversation_not_active'):
            self.c.store.begin('late-run', target['id'], 'aster', 1)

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
            profile = knowledge.profile(limit=12, max_chars=4000)
            related = knowledge.related_facts('tea', set(), limit=5, max_chars=4000)
            for rows in (profile, related):
                self.assertEqual({row['id'] for row in rows}, expected)
            self.server.set_character(cid)
            turn = self.c.prepare('prompt-' + cid, 'tea', threading.Event(), self.server.turn_generation,
                                  'text', {'remember': True, 'history': -1})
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
