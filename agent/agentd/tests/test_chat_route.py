"""Unified chat route, /chat/prewarm, topic quotes, and cancellation through /say."""
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.settings import RuntimeSettings
from traces.trace_store import TraceStore
import test_character_agent_semantic as fixture
from test_character_agent_runtime import FakeSession, chat
from test_runtime_routes import route
from test_plugin_routes import request


class ChatRouteTests(unittest.TestCase):
    def setUp(self):
        fixture.SemanticTests.setUp(self)
        self.server.trace = TraceStore(self.db, 1, lock=self.server.history.lock)
        self.server.server_port = 48810
        self.script = chat

    tearDown = fixture.SemanticTests.tearDown

    def factory(self, definitions):
        self.definitions.append(definitions)
        session = FakeSession(lambda *args: self.script(*args))
        session.prewarm = Mock()
        self.sessions.append(session)
        return session

    def say(self, text, **options):
        status, body = self.server.say(text, **options)
        self.assertEqual(status, 202, body)
        self.wait_settled()
        events = [e['data'] for e in self.server.feed.since(0) if e['event'] == 'line' and
                  e['data']['line_id'] == body['line_id']]
        self.assertTrue(events[-1]['final'])
        self.assertIsNone(events[-1]['error'])
        self.assertNotIn('route', body)
        self.assertTrue(all('route' not in e for e in events))
        row = self.db.execute("SELECT event FROM trace_events WHERE kind='turn.settled' AND turn_id=?",
                              (body['line_id'],)).fetchone()
        return events, json.loads(row[0])['attrs'].get('route')

    def test_runtime_reports_no_quick_route_and_refuses_one(self):
        self.assertNotIn('quick', self.c.public()['routes'])
        with self.assertRaisesRegex(ValueError, '^invalid_routes$'):
            RuntimeSettings.validate({'backend': 'codex', 'runtime_source': 'local',
                                      'routes': {'quick': route('claude', 'sonnet', 'high')}})

    def test_chat_reuses_session_and_feeds_memory(self):
        for i in range(5):
            events, selected = self.say('早上好 ' + str(i))
            self.assertEqual(selected, 'chat')
            self.assertEqual(''.join(e['text_delta'] for e in events), 'Hello')
        self.script = lambda *_: iter([{'type': 'result', 'success': True, 'final_text': json.dumps(self.reply)}])
        extracted = self.pipeline.run_once()
        self.assertEqual(extracted['state'], 'no_new_knowledge')
        request_text = self.c.memory_run_details(extracted['run_id'])['detail']['request']
        self.assertIn('早上好 0', request_text)
        self.assertIn('Hello', request_text)

    def test_prewarm_answers_on_every_kernel_and_all_but_acp_start_sessions(self):
        expected = json.loads((Path(__file__).resolve().parents[3] / 'protocol/C6-agentd-api/fixtures/chat-prewarm.json').read_text(encoding='utf-8'))
        self.assertEqual(request(self.server, 'POST', '/chat/prewarm', {}), (200, expected))
        # This fixture's Codex: the chat session, and the spare a side line takes.
        self.assertEqual([session.prewarm.call_count for session in self.sessions], [1, 1])
        self.c.configure({'backend': 'acp', 'runtime_source': 'local', 'acp_agent': 'goose'})
        self.c.prewarm()
        self.assertEqual(len(self.sessions), 2)
        for config in ({'backend': 'claude', 'runtime_source': 'local'}, {'backend': 'pi', 'runtime_source': 'bundled'}):
            with self.subTest(config['backend']):
                started = len(self.sessions)
                self.c.configure(config)
                for _ in range(2):
                    self.c.prewarm()
                self.assertEqual([session.prewarm.call_count for session in self.sessions[started:]], [2, 1])
        self.assertEqual([session.calls for session in self.sessions], [[]] * 6)

    def test_the_first_turn_after_prewarm_takes_over_the_warm_session(self):
        self.c.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.c.prewarm()
        self.say('早上好')
        self.assertEqual(len(self.sessions), 2)
        self.assertTrue(self.sessions[0].calls)
        self.assertTrue(self.sessions[0].tool_definitions)

    def test_a_codex_prewarm_is_the_session_the_first_typed_turn_runs_on(self):
        self.c.configure({'backend': 'codex', 'runtime_source': 'local'})
        self.c.prewarm()
        self.say('早上好')
        self.assertEqual(self.sessions[0].prewarm.call_count, 1)
        self.assertEqual([session for session in self.sessions if session.calls], [self.sessions[0]])

    def test_a_side_line_runs_on_the_spare_and_a_new_spare_replaces_it(self):
        self.c.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.c.prewarm()
        self.assertEqual(len(self.sessions), 2)
        spare = self.sessions[1]
        answer = self.c.prepare('side-1', '旁路对话', threading.Event(), self.server.turn_generation, 'text',
                                {'remember': True, 'reset': -1}, side=True)
        self.assertIsNone(answer.error)
        self.assertTrue(spare.calls)
        self.assertGreater(spare.closed, 0)
        deadline = time.monotonic() + 5
        while self.c._side_spare is None and time.monotonic() < deadline:
            time.sleep(.01)
        self.assertEqual(len(self.sessions), 3)
        replacement = self.sessions[2]
        self.assertEqual((replacement.prewarm.call_count, replacement.calls, replacement.closed), (1, [], 0))
        self.c.configure({'backend': 'codex', 'runtime_source': 'local'})
        self.assertGreater(replacement.closed, 0)
        self.assertIsNone(self.c._side_spare)

    def test_a_settings_change_retires_the_warm_session(self):
        self.c.configure({'backend': 'pi', 'runtime_source': 'bundled'})
        self.c.prewarm()
        self.c.configure({'backend': 'codex', 'runtime_source': 'local'})
        self.assertGreater(self.sessions[0].closed, 0)
        self.assertGreater(self.sessions[1].closed, 0)
        self.say('早上好')
        self.assertEqual(len(self.sessions), 3)

    def test_a_character_switch_closes_the_old_spare_and_prewarms_for_the_new_character(self):
        from daemon import main as daemon
        daemon.warm_chat(self.c).join(5)
        main, spare = self.sessions
        self.assertEqual(self.c._side_spare[1], 'aster')
        started, start = [], self.c.on_configured
        self.c.on_configured = lambda: started.append(start()) or started[-1]
        self.assertTrue(self.server.set_character('birch'))
        self.assertGreater(main.closed, 0)
        self.assertGreater(spare.closed, 0)
        self.assertEqual(len(started), 1)
        started[0].join(5)
        self.assertEqual([session.prewarm.call_count for session in self.sessions[2:]], [1, 1])
        self.assertIs(self.c.runtime._session, self.sessions[2])
        self.assertEqual(self.c._side_spare[1], 'birch')

    def test_claude_code_prewarms_at_agentd_start_and_again_after_a_character_switch(self):
        from daemon import main as daemon
        self.c.configure({'backend': 'claude', 'runtime_source': 'local'})
        daemon.warm_chat(self.c).join(5)
        self.assertEqual([session.prewarm.call_count for session in self.sessions], [1, 1])
        started, start = [], self.c.on_configured
        self.c.on_configured = lambda: started.append(start()) or started[-1]
        self.assertTrue(self.server.set_character('birch'))
        self.assertTrue(all(session.closed for session in self.sessions[:2]))
        started[0].join(5)
        self.assertEqual([session.prewarm.call_count for session in self.sessions[2:]], [1, 1])
        self.assertIs(self.c.runtime._session, self.sessions[2])
        self.assertEqual([session.calls for session in self.sessions], [[]] * 4)

    def test_a_character_switch_closes_the_runtime_her_own_lines_share(self):
        self.c.on_configured = None
        embodied = self.c._embodied = Mock()
        self.assertTrue(self.server.set_character('birch'))
        embodied.close.assert_called_once()
        self.assertIsNone(self.c._embodied)

    def test_a_conversation_reload_prewarms_the_retired_chat_runtime(self):
        self.c.prewarm()
        hooks = []
        self.c.on_configured = lambda: hooks.append(None)
        self.server.reload_conversation()
        self.assertGreater(self.sessions[0].closed, 0)
        self.assertEqual(hooks, [None])

    def test_a_spare_the_old_character_started_before_a_switch_is_not_kept_after_it(self):
        entered, release = threading.Event(), threading.Event()
        factory = self.c.session_factory_override

        def held(definitions):
            session = factory(definitions)
            if len(self.sessions) == 2:  # the spare the prewarm below starts for aster
                session.prewarm.side_effect = lambda: (entered.set(), release.wait(5))
            return session
        self.c.session_factory_override = held
        hooks = []
        self.c.on_configured = lambda: hooks.append(None)
        warm = threading.Thread(target=self.c.prewarm)
        warm.start()
        self.assertTrue(entered.wait(5))
        self.assertTrue(self.server.set_character('birch'))
        release.set()
        warm.join(5)
        old = self.sessions[1]
        self.assertIsNone(self.c._side_spare)
        self.assertGreater(old.closed, 0)
        self.assertEqual(hooks, [None])
        self.c.prewarm()
        self.assertEqual(self.c._side_spare[1], 'birch')

    def test_stale_prepare_never_replaces_runtime(self):
        runtime = self.c._ensure_runtime()
        self.c.prepare('old', 'hi', threading.Event(), self.server.turn_generation - 1, 'text', {'route': 'chat'})
        self.assertIs(self.c.runtime, runtime)
        self.assertFalse(runtime._closed)

    def test_quote_uses_only_the_named_topics_displayed_words(self):
        s = self.server
        self.say('first question')
        path = '/conversations/' + s.history.conversations.active + '/messages'
        ident = s.history.page()[0][0]['turn_id']
        for part, words in [('user', 'first question'), ('reply', 'Hello')]:
            status, body = request(s, 'POST', path, {'text': 'why?', 'quote_turn': {'turn_id': ident, 'part': part}})
            self.assertEqual(status, 202, body)
            self.wait_settled()
            prompt = self.sessions[-1].calls[-1]['prompt']
            self.assertIn(words, prompt.split('</observed_context>')[0])
            self.assertIn('"speaker": "' + ('user' if part == 'user' else 'aster') + '"', prompt)
            self.assertTrue(prompt.endswith('why?'))
            self.assertTrue(self.definitions[-1])
        topic = s.history.conversations.create()
        self.assertEqual(request(s, 'POST', '/conversations/' + topic['id'] + '/messages',
                                {'text': 'why?', 'quote_turn': {'turn_id': ident, 'part': 'reply'}}),
                         (400, {'error': 'invalid_quote_turn'}))

    def test_cancel_interrupts_chat_stream(self):
        started, release = threading.Event(), threading.Event()

        def answer(session, prompt, options):
            session.interrupt_hook = release.set
            started.set()
            release.wait(2)
            yield from chat(session, prompt, options)

        self.script = answer
        status, body = self.server.say('hi')
        self.assertTrue(started.wait(2))
        try:
            self.c.cancel_conversation(self.server.history.conversations.active, body['run_id'], body['generation'])
            self.assertTrue(release.wait(.2))
        finally:
            release.set()
            self.wait_settled()

    def test_question_reply_reads_chat_readiness_outside_switch_lock(self):
        topic = self.server.history.conversations.active
        run = 'asked'
        questions = [{'id': 'q', 'question': 'Which one?'}]
        self.c.store.begin(run, topic, self.server.character, 0)
        self.c.store.checkpoint(run, None, {'task_id': None, 'goal': 'original goal', 'scope_id': None,
            'dependencies': [], 'pending_tool': {'name': 'ask_user', 'tool_call_id': 'call', 'args': {'questions': questions}}})
        with self.assertRaisesRegex(ValueError, 'interaction_pending'):
            self.c.interactions.ask(run, questions, valid=lambda: True, character_id=self.server.character)
        card, = self.c.interactions.list()
        owned = []
        public = self.c.public

        def readiness(*args, **kwargs):
            owned.append(self.server._switch_lock._is_owned())
            return public(*args, **kwargs)

        with patch.object(self.c, 'public', side_effect=readiness):
            status, body = request(self.server, 'POST', '/conversations/' + topic + '/messages',
                {'reply_to': {'request_id': card['request_id'], 'revision': card['revision']}, 'answers': {'q': ['first']}})
            self.wait_settled()
        self.assertEqual(status, 200, body)
        self.assertEqual(body['state'], 'resumed')
        self.assertTrue(owned)
        self.assertFalse(any(owned))

    def wait_settled(self):
        deadline = time.monotonic() + 3
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(.005)
        self.assertFalse(self.server._live_lines)


class StartupPrewarmTests(unittest.TestCase):
    def test_agentd_prewarms_once_at_startup_and_again_after_each_settings_change(self):
        from daemon import main as daemon
        agent = SimpleNamespace(on_configured=None, prewarm=Mock(
            side_effect=[None, ValueError('runtime_changed'), ValueError('runtime_unavailable')]))
        daemon.warm_chat(agent).join(5)
        self.assertEqual(agent.prewarm.call_count, 1)
        with self.assertNoLogs(daemon.LOG):
            agent.on_configured().join(5)
        with self.assertLogs(daemon.LOG) as logged:
            agent.on_configured().join(5)
        self.assertIn('runtime_unavailable', logged.output[0])
        self.assertEqual(agent.prewarm.call_count, 3)


if __name__ == '__main__':
    unittest.main()
