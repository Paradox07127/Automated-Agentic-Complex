"""Topic quotes."""
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from support import HANG, until
from daemon.line import Message
from infra import plugins
import test_character_agent_semantic as fixture
from test_character_agent_runtime import FakeSession, chat
from support import fetch


class ChatRouteTests(unittest.TestCase):
    def setUp(self):
        fixture.SemanticTests.setUp(self)
        self.server.server_port = 48810

    tearDown = fixture.SemanticTests.tearDown

    def factory(self, definitions):
        self.definitions.append(definitions)
        self.sessions.append(FakeSession(chat))
        return self.sessions[-1]

    def test_a_follow_up_with_a_window_or_quote_still_answers_the_unread_request(self):
        s, prepare = self.server, self.c._prepare
        file = self.root.resolve() / 'timetable.txt'
        file.write_text('Paris 15:00', encoding='utf-8')
        scope = self.c.workspace.create_scope(files=[str(file)])['scope_id']
        for attachment in (dict(source='voice', look_window={'window_id': 42}),
                           dict(quote={'text': 'train times', 'app': 'Notes'})):
            with self.subTest(attachment):
                entered, release = threading.Event(), threading.Event()
                def slow(*args, **options):
                    entered.set()
                    release.wait(HANG)
                    return prepare(*args, **options)
                with patch.object(self.c, '_prepare', slow):
                    try:
                        self.assertEqual(s.say(Message('Find a train', scope_id=scope))[0], 202)
                        self.assertTrue(entered.wait(HANG))
                        self.assertEqual(s.say(Message('After noon', **attachment))[0], 202)
                    finally:
                        release.set()
                self.wait_settled()
                self.assertTrue(self.sessions[-1].calls[-1]['prompt'].endswith('Find a train\nAfter noon'))
                self.assertEqual(self.sessions[-1].calls[-1]['material'], [str(file)])
                self.assertEqual(s.window()[-1][1][0]['content'], 'Find a train\nAfter noon')

    def test_a_follow_up_does_not_take_over_a_folder_the_user_took_back_meanwhile(self):
        s, prepare = self.server, self.c._prepare
        file = self.root.resolve() / 'timetable.txt'
        file.write_text('Paris 15:00', encoding='utf-8')
        scope = self.c.workspace.create_scope(files=[str(file)])['scope_id']
        entered, release = threading.Event(), threading.Event()

        def slow(*args, **options):
            entered.set()
            release.wait(HANG)
            return prepare(*args, **options)
        with patch.object(self.c, '_prepare', slow):
            try:
                self.assertEqual(s.say(Message('Find a train', scope_id=scope))[0], 202)
                self.assertTrue(entered.wait(HANG))
                self.c.workspace.revoke_scope(scope)
                self.assertEqual(s.say(Message('After noon'))[0], 202)
            finally:
                release.set()
        self.wait_settled()
        self.assertTrue(self.sessions[-1].calls[-1]['prompt'].endswith('Find a train\nAfter noon'))
        self.assertFalse(self.sessions[-1].calls[-1].get('material'))

    def test_a_plugin_prompt_that_names_a_command_goes_to_the_model(self):
        s = self.server
        status, _ = s.say(Message('mute', remember=False, plugin='alice.translate.run'))
        self.assertEqual((status, s.muted), (202, False))
        self.wait_settled()
        self.assertTrue(self.sessions[-1].calls[-1]['prompt'].endswith('mute'))

    def test_a_turn_has_the_motion_model_load_while_she_thinks(self):
        s, loading = self.server, []
        s.motion = SimpleNamespace(settings=SimpleNamespace(backend='generated'), service_url='http://127.0.0.1:1', installed=None,
                                   prewarm=lambda driver: loading.append((driver, len(self.sessions))))
        with patch.dict(plugins.resolved, motion_generation=True):
            for busy in ('at_table', 'dancing'):  # no motion of a reply plays then
                with patch.object(s.spatial, busy, return_value=True):
                    self.assertEqual(s.say(Message('hello'))[0], 202)
                    self.wait_settled()
                self.assertEqual(loading, [], busy)
            asked = len(self.sessions)
            self.assertEqual(s.say(Message('hello'))[0], 202)
            self.wait_settled()
        self.assertEqual(loading, [('generated', asked)])

    def test_an_emote_does_not_change_the_language_she_answers_in(self):
        answers_in = lambda: self.c.reply_language.current('auto')  # noqa: E731
        great = {'id': 'great', 'sounds': [], 'intent': 'celebrate', 'emotion': 'happy'}
        with patch.object(self.c.settings, 'snapshot', lambda snapshot=self.c.settings.snapshot: {**snapshot(), 'reply_language': 'auto'}):
            for text, emote, language in (('Good evening to you', None, 'en'), ('太棒了', great, 'en'), ('太棒了', None, 'zh-Hans')):
                self.assertEqual(self.server.say(Message(text, emote=emote))[0], 202)
                self.wait_settled()
                self.assertTrue(self.sessions[-1].calls[-1]['prompt'].endswith(text))
                self.assertEqual(answers_in(), language)

    def test_quote_uses_only_the_named_topics_displayed_words(self):
        s = self.server
        self.assertEqual(s.say(Message('first question'))[0], 202)
        self.wait_settled()
        path = '/conversations/' + s.history.conversations.active + '/messages'
        ident = s.history.page()[0][0]['turn_id']
        for part, words in [('user', 'first question'), ('reply', 'Hello')]:
            status, body = fetch(s, 'POST', path, {'text': 'why?', 'quote_turn': {'turn_id': ident, 'part': part}})
            self.assertEqual(status, 202, body)
            self.wait_settled()
            prompt = self.sessions[-1].calls[-1]['prompt']
            self.assertIn(words, prompt.split('</observed_context>')[0])
            self.assertIn('"speaker": "' + ('user' if part == 'user' else 'aster') + '"', prompt)
            self.assertTrue(prompt.endswith('why?'))
            self.assertTrue(self.definitions[-1])
        topic = s.history.conversations.create()
        self.assertEqual(fetch(s, 'POST', '/conversations/' + topic['id'] + '/messages',
                                {'text': 'why?', 'quote_turn': {'turn_id': ident, 'part': 'reply'}}),
                         (400, {'error': 'invalid_quote_turn'}))

    def test_the_last_event_of_an_answer_or_a_stop_finds_the_topic_free(self):
        s, reads, going, stopped = self.server, [], threading.Event(), threading.Event()
        publish = s.feed.publish

        def read_after(event, data):
            item = publish(event, data)
            if event == 'conversation' or event == 'line' and data['final']:
                reads.append(fetch(s, 'GET', '/conversations')[1]['busy'])
            return item
        s.feed.publish = read_after
        self.assertEqual(s.say(Message('first question'))[0], 202)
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
        self.assertEqual(s.say(Message('second question'))[0], 202)
        self.assertTrue(going.wait(HANG))
        s.cancel_turn('client_cancel')
        until(self, lambda: reads, HANG)  # the page shows the stop at once, before the run has let go
        self.assertTrue(reads[-1])
        stopped.set()
        until(self, lambda: not reads[-1], HANG)

    def test_the_turn_being_answered_is_read_whole_until_it_ends(self):
        s, going, over = self.server, threading.Event(), threading.Event()
        self.assertEqual(s.say(Message('first question'))[0], 202)
        self.wait_settled()
        path = '/conversations/' + s.history.conversations.active + '/turns'

        def slow(session, prompt, options):
            answer = {'item_id': 'answer', 'kind': 'assistant_text', 'phase': 'final'}
            yield {'type': 'item', **answer, 'status': 'started'}
            for part in ('One, ', 'two'):
                yield {'type': 'text_delta', **answer, 'status': 'delta', 'text': part}
            going.set()
            over.wait(HANG)
        self.sessions[-1].script = slow
        line = s.say(Message('second question', source='voice'))[1]['line_id']
        self.assertTrue(going.wait(HANG))
        said = lambda: [i['data'] for i in s.feed.since(0) if i.get('event') == 'line' and i['data']['line_id'] == line]  # noqa: E731
        until(self, lambda: ''.join(d['text_delta'] for d in said()) == 'One, two', HANG)
        page = fetch(s, 'GET', path)[1]
        self.assertEqual([t['user_text'] for t in page['turns']], ['first question'])
        self.assertEqual([(r['turn_id'], r['user_text'], r['reply']) for r in page['running']], [(line, 'second question', 'One, two')])
        self.assertGreaterEqual(page['running'][0]['seq'], said()[-1]['seq'])
        s.cancel_turn('client_cancel')
        until(self, lambda: said()[-1]['final'], HANG)
        self.assertEqual(fetch(s, 'GET', path)[1]['running'], [])
        over.set()

    def wait_settled(self):
        until(self, lambda: not self.server._live_lines, HANG)
