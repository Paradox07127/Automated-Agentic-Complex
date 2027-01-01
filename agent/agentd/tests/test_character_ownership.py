"""Character-owned topics and shared or private user facts at their product boundaries."""
import json
import time
import unittest
from unittest.mock import patch

import test_character_agent_semantic as semantic
from daemon.line import Line
from infra import plugins
from character_agent.services.memory_service import MemoryTurn
from support import fetch


class OwnershipTest(unittest.TestCase):
    setUp = semantic.SemanticTests.setUp
    tearDown = semantic.SemanticTests.tearDown
    factory = semantic.SemanticTests.factory
    findings = semantic.SemanticTests.findings
    seen = semantic.SemanticTests.seen

    def topics(self, character):
        code, body = fetch(self.server, 'GET', '/conversations?character=' + character)
        self.assertEqual(code, 200)
        return body

    def test_each_character_keeps_her_own_active_topic(self):
        a = fetch(self.server, 'POST', '/conversations', {'title': 'A'})[1]
        before = self.c._ensure_runtime()
        self.server._live_lines.add(Line(self.server))
        code, b = fetch(self.server, 'POST', '/conversations', {'character_id': 'birch', 'title': 'B'})
        self.assertEqual(code, 201)
        fetch(self.server, 'POST', '/conversations', {'character_id': 'birch', 'title': 'B2'})
        self.assertEqual(fetch(self.server, 'POST', '/conversations/' + b['id'] + '/activate',
                                 {'expected_version': b['revision']})[0], 200)
        for character, topic, other in [('aster', a, b), ('birch', b, a)]:
            body = self.topics(character)
            self.assertEqual(body['character'], character)
            self.assertEqual({r['character_id'] for r in body['conversations']}, {character})
            self.assertNotIn(other['id'], [r['id'] for r in body['conversations']])
            self.assertEqual([r['id'] for r in body['conversations'] if r['active']], [topic['id']])
        self.assertEqual(fetch(self.server, 'GET', '/conversations?character=missing'),
                         (404, {'error': 'unknown_character'}))
        path = '/conversations/' + b['id']
        code, archived = fetch(self.server, 'PUT', path, {'expected_version': b['revision'] + 1, 'archived': True})
        self.assertEqual(code, 200)
        self.assertFalse(archived['active'])
        self.assertIn(archived, self.topics('birch')['conversations'])
        self.assertEqual(fetch(self.server, 'DELETE', path, {'expected_version': archived['revision']})[0], 200)
        self.assertIs(self.c._ensure_runtime(), before)

    def test_she_is_met_once_until_the_user_removes_her_and_who_was_there_before_the_update_is_met(self):
        server, memory = self.server, self.server.memory
        memory.set_setting('character_came', json.dumps([[0, 'birch']]))  # kept by the version before
        memory.character_came('aster')
        self.assertEqual([memory.met(cid) for cid in ('aster', 'birch')], [False, True])
        memory.meet('aster')
        self.assertEqual(server.forget_character('birch')[0], 200)
        self.assertEqual([memory.met(cid) for cid in ('aster', 'birch')], [True, False])

    def test_deleting_a_role_s_topic_after_a_switch_leaves_the_new_role_s(self):
        server = self.server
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
            self.c.store.keep_detail(role, {'user_input': marker, 'sources': []}, lambda: True)
        server.memory.add('independent fact', 'asserted_by_user')
        target, retained = topics['aster'], topics['birch']
        path, body = '/conversations/' + target['id'], {'expected_version': target['revision']}
        server.memory.character_came('aster')  # as the start of agentd notes it
        self.assertTrue(server.set_character('birch'))
        self.assertEqual([[server.memory.was_there(role)(at, at + 1) for at in (1, server.clock())] for role in ('aster', 'birch')], [[True, False], [False, True]])
        self.assertEqual(fetch(server, 'DELETE', path, body), (200, {'deleted': True}))
        self.assertIsNone(self.c.store.get('aster'))
        self.assertNotIn('targetword', str(server.trace.turn(traces['aster'], with_text=True)))
        self.assertEqual(self.topics('birch')['conversations'][0]['id'], retained['id'])
        self.assertEqual(len(server.history.search('retainedword', 'birch', 5)), 1)
        self.assertEqual(self.c.store.detail('birch')['detail']['user_input'], 'retainedword')
        self.assertIn('retainedword', str(server.trace.turn(traces['birch'], with_text=True)))
        self.assertEqual([row['text'] for row in server.memory.active()], ['independent fact'])
        with self.assertRaisesRegex(ValueError, 'conversation_not_active'):
            self.c.store.begin('late-run', target['id'], 'aster', 1)

    def test_a_task_of_hers_that_outlives_a_switch_does_not_read_what_the_next_one_saw(self):
        rest = {'inject': '', 'partial': False, 'sources': [], 'requires': []}
        own = self.server.worklog.put_day('day', time.strftime('%Y-%m-%d', time.localtime(time.time() - 86400)), {'headline': 'Wrote a letter', 'body': {}, **rest})
        seen = self.seen('Wrote a letter')
        self.enterContext(patch.object(self.c.observations, 'consented', return_value=True))
        hers = self.c.knowledge(character_id='aster')
        for source, ident in (('days', own), ('observations', seen)):
            self.assertEqual(hers.call('knowledge_read', {'source': source, 'id': ident})['id'], ident)
        self.server.set_character('birch')
        for read in hers.dependencies():
            with self.subTest(read['source']):
                self.assertTrue(hers.valid([read]))  # the task goes on with what she read before
        day = self.server.worklog.put_day('day', time.strftime('%Y-%m-%d'), {'headline': 'Planned a trip', 'body': {}, **rest})
        asked = {'query': 'trip', 'sources': ['days']}
        self.assertEqual([row['id'] for row in self.c.knowledge().call('knowledge_search', asked)['items']], [day])
        self.assertEqual(hers.call('knowledge_search', asked)['items'], [])
        self.assertEqual(hers.call('knowledge_read', {'source': 'days', 'id': day})['error']['code'], 'source_unavailable')
        for knowledge, code in ((self.c.knowledge(), 'source_unavailable'), (hers, 'source_not_permitted')):
            self.assertEqual(knowledge.call('observation_changes', {'observation_id': 'rec-1'})['error']['code'], code)

    def test_a_read_of_hers_during_a_switch_gives_nothing_the_next_one_saw(self):
        observations, server = self.c.observations, self.server
        self.enterContext(patch.object(observations, 'consented', return_value=True))
        now = time.time()
        with observations.lock, observations.db:
            observations.db.executemany("INSERT INTO observation_frames VALUES(?,?,?,'[]','k',?,'h',x'89504e47')",
                                        [(f'obs-{who}', who, now, json.dumps({'title': 'letter report'})) for who in ('aster', 'birch')])
        self.assertEqual([row['id'] for row in self.c.knowledge().call('knowledge_search', {'query': 'letter report', 'sources': ['observations']})['items']],
                         ['obs-aster'])
        for method, tool, args in (('search', 'knowledge_search', {'query': 'letter report', 'sources': ['observations']}),
                                   ('get', 'knowledge_read', {'source': 'observations', 'id': 'obs-birch'}),
                                   ('get', 'observation_changes', {'observation_id': 'obs-birch'}),
                                   ('get', 'observation_image', {'observation_id': 'obs-birch'})):
            with self.subTest(tool):
                hers, real = self.c.knowledge(), getattr(observations, method)

                def switched(*asked, **options):
                    if server.character == 'aster':
                        server.set_character('birch')
                    return real(*asked, **options)
                with patch.object(observations, method, switched):
                    result = hers.call(tool, args)
                self.assertEqual(server.character, 'birch')
                server.set_character('aster')
                self.assertNotIn('obs-birch', json.dumps(result))
                self.assertTrue(result.get('error') or result['items'] == [])
                self.assertEqual(hers.dependencies(), [])

    def test_a_service_of_hers_reads_no_brief_once_the_daily_brief_is_off(self):
        rest = {'inject': '', 'partial': False, 'sources': [], 'requires': []}
        day = self.server.worklog.put_day('day', time.strftime('%Y-%m-%d'), {'headline': 'Planned a trip', 'body': {}, **rest})
        hers, search, read = self.c.knowledge(), {'query': 'trip', 'sources': ['days']}, {'source': 'days', 'id': day}
        self.assertEqual([row['id'] for row in hers.call('knowledge_search', search)['items']], [day])
        self.assertTrue(hers.valid())
        with patch.dict(plugins.resolved, daily_brief=False):
            self.assertEqual(hers.call('knowledge_search', search)['items'], [])
            self.assertEqual(hers.call('knowledge_read', read)['error']['code'], 'source_not_permitted')
            self.assertEqual((hers.valid(), self.c.knowledge().valid(hers.dependencies())), (False, False))
        self.assertEqual(hers.call('knowledge_read', read)['id'], day)

    def test_prompt_and_read_routes_respect_memory_ownership(self):
        for scope, text in [('character', 'tea is our nickname'), ('shared', 'tea is my preference')]:
            turn = MemoryTurn(self.server.memory, scope, 'remember ' + text, 'aster')
            turn.open(lambda: True)
            args = {'operation': 'add', 'kind': 'preference', 'text': text, 'evidence_quote': text}
            if scope == 'character':
                args['scope'] = scope
            self.assertEqual(turn.call('memory_propose', args).get('outcome'), 'stored')
        private, shared = self.server.memory.active()
        self.server.memory.correct(private['fact_id'], 'tea is our secret nickname')
        for cid, expected in [('aster', {private['fact_id'], shared['fact_id']}), ('birch', {shared['fact_id']})]:
            knowledge = self.c.knowledge(character_id=cid)
            self.assertIn(shared['text'], knowledge.known())
            self.assertEqual({row['fact_id'] for row in knowledge.facts()}, expected)
            self.assertEqual({row['id'] for row in knowledge.call('knowledge_search', {'query': 'tea'})['items']}, expected)
            self.server.set_character(cid)
            turn = self.c.prepare('prompt-' + cid, 'tea', Line(self.server), self.server.turn_generation,
                                  'text', {'remember': True, 'trace_generation': -1})
            self.assertIsNone(turn.error)
            prompt = self.sessions[-1].calls[-1]['system_prompt']
            self.assertIn(shared['text'], prompt)
            self.assertEqual('tea is our secret nickname' in prompt, cid == 'aster')
        for route in ('/memory', '/memory/export'):
            for owner, expected in [('shared', shared), ('aster', private)]:
                facts = fetch(self.server, 'GET', route + '?owner=' + owner)[1]['facts']
                self.assertEqual([(r['fact_id'], r['owner']) for r in facts],
                                 [(expected['fact_id'], None if owner == 'shared' else owner)])
