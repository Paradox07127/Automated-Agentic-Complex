"""Topic quotes."""
import threading
import unittest

from support import HANG, until
import test_character_agent_semantic as fixture
from test_character_agent_runtime import FakeSession, chat
from test_plugin_routes import request


class ChatRouteTests(unittest.TestCase):
    def setUp(self):
        fixture.SemanticTests.setUp(self)
        self.server.server_port = 48810

    tearDown = fixture.SemanticTests.tearDown

    def factory(self, definitions):
        self.definitions.append(definitions)
        self.sessions.append(FakeSession(chat))
        return self.sessions[-1]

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

    def test_the_last_event_of_an_answer_or_a_stop_finds_the_topic_free(self):
        s, reads, going, stopped = self.server, [], threading.Event(), threading.Event()
        publish = s.feed.publish

        def read_after(event, data):
            publish(event, data)
            if event == 'conversation' or event == 'line' and data['final']:
                reads.append(request(s, 'GET', '/conversations')[1]['busy'])
        s.feed.publish = read_after
        self.assertEqual(s.say('first question')[0], 202)
        self.wait_settled()
        until(self, lambda: reads and not reads[-1], HANG)

        def slow(session, prompt, options):
            answer = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **answer, 'status': 'started'}
            yield {'type': 'text_delta', **answer, 'status': 'delta', 'text': 'One'}
            going.set()
            stopped.wait(HANG)
        self.sessions[-1].script = slow
        reads.clear()
        self.assertEqual(s.say('second question')[0], 202)
        self.assertTrue(going.wait(HANG))
        s.cancel_turn('client_cancel')
        until(self, lambda: reads, HANG)  # the page shows the stop at once, before the run has let go
        self.assertTrue(reads[-1])
        stopped.set()
        until(self, lambda: not reads[-1], HANG)

    def wait_settled(self):
        until(self, lambda: not self.server._live_lines, HANG)
