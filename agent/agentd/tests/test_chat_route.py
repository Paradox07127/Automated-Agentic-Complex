"""Topic quotes, and cancellation through /say."""
from pathlib import Path
import sys
import threading
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import test_character_agent_semantic as fixture
from test_character_agent_runtime import FakeSession, chat
from test_plugin_routes import request
from support import HANG


class ChatRouteTests(unittest.TestCase):
    def setUp(self):
        fixture.SemanticTests.setUp(self)
        self.server.server_port = 48810
        self.script = chat

    tearDown = fixture.SemanticTests.tearDown

    def factory(self, definitions):
        self.definitions.append(definitions)
        session = FakeSession(lambda *args: self.script(*args))
        self.sessions.append(session)
        return session

    def test_quote_uses_only_the_named_topics_displayed_words(self):
        s = self.server
        self.assertEqual(s.say('first question')[0], 202)
        self.wait_settled()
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
            release.wait(HANG)
            yield from chat(session, prompt, options)

        self.script = answer
        status, body = self.server.say('hi')
        self.assertTrue(started.wait(HANG))
        try:
            self.c.cancel_conversation(self.server.history.conversations.active, body['run_id'], body['generation'])
            self.assertTrue(release.wait(.2))
        finally:
            release.set()
            self.wait_settled()

    def wait_settled(self):
        deadline = time.monotonic() + HANG
        while self.server._live_lines and time.monotonic() < deadline:
            time.sleep(.005)
        self.assertFalse(self.server._live_lines)


if __name__ == '__main__':
    unittest.main()
