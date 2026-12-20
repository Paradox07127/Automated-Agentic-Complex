"""Role execution, product interactions and C1 use the same bounded state view."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
import threading
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.embodiment import project
from character_agent.services.interactions import InteractionService
from character_agent.services.store import RunStore
from sessions.registry import Registry
import test_agent_item_stream as stream_fixture
from test_character_agent_runtime import FakeSession, chat


class EmbodimentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.interactions = InteractionService(self.store)
        self.now = time.time()
        self.registry = Registry(clock=lambda: self.now)

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def begin(self, ident='work', character='aster'):
        self.store.begin(ident, 'conversation', character, 7)
        self.store.event(ident, 'running', {'backend': 'codex'})

    def publish(self):
        focus = project(self.store, 'aster', self.now)
        self.registry.set_role_focus(focus, generation=12)
        return self.registry.intents[-1]

    def pending(self, ident='question', kind='question', expires=None, run='work', state='pending', data=None):
        # No user text is needed for state projection, even though real cards hold private content.
        with self.store.lock:
            self.store.db.execute('INSERT INTO character_interactions(request_id,run_id,kind,state,revision,data,'
                'created_at,expires_at,conversation_id) VALUES(?,?,?,?,1,?,?,?,?)',
                (ident, run, kind, state, json.dumps(data or {'question': 'PRIVATE QUESTION'}),
                 self.now, self.now + 60 if expires is None else expires, 'conversation'))
            self.store.db.commit()

    def test_parallel_tools_remain_running_until_the_last_receipt(self):
        self.begin()
        for name in ('a', 'b'):
            self.store.event('work', 'tool_started', {'tool': 'knowledge_search', 'tool_call_id': name})
        self.store.event('work', 'tool_finished', {'tool_call_id': 'a'})
        self.assertEqual(self.publish()['state'], 'running_tool')
        self.store.event('work', 'tool_finished', {'tool_call_id': 'b'})
        self.assertEqual(self.publish()['state'], 'thinking')

    def test_cancel_old_character_semantic_and_unverified_legacy_completion_do_not_celebrate(self):
        self.store.begin('maintenance', 'conversation', 'aster', 0)
        self.begin('other', 'cedar')
        self.assertIsNone(project(self.store, 'aster'))

        self.begin()
        self.store.finish('work', 'cancelled')
        self.assertEqual(self.publish()['state'], 'idle')
        self.store.finish('maintenance', 'completed')
        self.begin('old')
        self.store.finish('old', 'completed')
        self.store.event('old', 'completed', {})
        self.assertIsNone(project(self.store, 'aster'))

    def test_an_approval_card_names_its_tool_but_not_its_command(self):
        self.begin()
        self.pending(kind='approval', data={'preview': {'source': 'claude', 'title': 'Bash: rm -rf build'}})
        value = project(self.store, 'aster', self.now)
        self.assertEqual((value['state'], value['tool_name']), ('awaiting_approval', 'Bash'))
        self.assertNotIn('rm -rf', json.dumps(value))


class ProductEmbodimentTests(unittest.TestCase):
    setUp = stream_fixture.AgentItemStreamTests.setUp
    stop_server = stream_fixture.AgentItemStreamTests.stop_server
    events = stream_fixture.AgentItemStreamTests.events

    def deliver(self, run_id='run'):
        s = self.server
        trace = s._open_trace(run_id, s.turn_generation, 'text', 'Question', remember=True)
        trace['conversation_id'] = s._active_conversation()
        s._run_character_line(run_id, 'Question', threading.Event(), s.turn_generation, trace=trace, remember=True)

    def factory(self, definitions):
        def script(session, prompt, options):
            yield from session.use(options, 'knowledge_search', {'query': 'work'})
            yield from chat(session, prompt, options)
        return FakeSession(script)

    def test_both_backends_drive_body_and_ui_from_real_product_events(self):
        from observation.desktop_presence import snapshot
        for backend in ('pi', 'codex'):
            with self.subTest(backend=backend):
                self.controller.store.forget()
                self.controller.configure({'backend': backend, 'runtime_source': 'local'})
                start = self.server.registry.intent_seq
                self.deliver(backend)
                intents = [e for e in self.server.registry.intents_since(start) if e.get('run_id') == backend]
                self.assertIn('running_tool', [e['state'] for e in intents])
                self.assertEqual(intents[-1]['intent'], 'acknowledge')
                self.assertEqual(intents[-1]['outcome'], 'answered')
                role = snapshot(self.server)['role']
                self.assertEqual((role['state'], role['outcome']), ('done', 'answered'))
                self.assertEqual(role['run_id'], intents[-1]['run_id'])
                self.assertNotIn('synthetic-event-secret', json.dumps(intents))

    def test_presentation_failure_cannot_fail_successful_work_or_stop_ticker(self):
        with patch('character_agent.services.embodiment.project', side_effect=RuntimeError('private detail')):
            with self.assertLogs('character_agent.integration', level='WARNING') as logs:
                self.deliver()
            self.assertNotIn('private detail', str(logs.output))
            self.assertTrue(self.server._ticker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'completed')
        self.assertFalse(self.events('line')[-1].get('error'))
        self.controller.refresh_presentation()
        self.assertEqual(self.server.registry.focus()['state'], 'done')

    def test_actual_question_callback_and_answer_release_body_wait(self):
        def work(session, prompt, options):
            if not options.get('ask_user_result'):
                yield from session.use(options, 'ask_user', {'questions': [{'id': 'choice', 'question': 'Which output?'}]})
            yield from chat(session, prompt, options)
        self.controller.session_factory_override = lambda definitions: FakeSession(work)
        job = self.controller.submit_job('Report', 'Read my notes', 'Summarize the notes')
        deadline = time.monotonic() + 3
        while self.server.registry.focus()['state'] != 'awaiting_input' and time.monotonic() < deadline:
            time.sleep(.005)
        self.assertEqual(self.server.registry.focus()['state'], 'awaiting_input')
        card = self.controller.interactions.list()[0]
        self.assertEqual(card['expires_at'], 0)
        receipt = self.controller.interactions.resume_answer(self.controller.interactions.record_answer(card['request_id'], card['revision'], {'choice': ['Report']}))
        self.assertFalse(receipt['resume_required'])
        deadline = time.monotonic() + 3
        while self.controller.jobs.store.get(job['job_id'])['state'] != 'needs_review' and time.monotonic() < deadline:
            time.sleep(.005)
        self.controller.refresh_presentation()
        self.assertNotEqual(self.server.registry.focus()['state'], 'awaiting_input')
        self.assertEqual(self.controller.interactions.get(card['request_id'])['state'], 'resumed')


if __name__ == '__main__':
    unittest.main()
