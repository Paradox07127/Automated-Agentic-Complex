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
import test_agent_item_stream as stream_fixture
from test_character_agent_runtime import FakeSession, chat


class EmbodimentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        InteractionService(self.store)  # makes its table
        self.now = time.time()

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def test_an_approval_card_names_its_tool_but_not_its_command(self):
        self.store.begin('work', 'conversation', 'aster', 7)
        self.store.event('work', 'running', {'backend': 'codex'})
        with self.store.lock:
            self.store.db.execute('INSERT INTO character_interactions(request_id,run_id,kind,state,revision,data,'
                'created_at,expires_at,conversation_id) VALUES(?,?,?,?,1,?,?,?,?)',
                ('question', 'work', 'approval', 'pending',
                 json.dumps({'preview': {'source': 'claude', 'title': 'Bash: rm -rf build'}}),
                 self.now, self.now + 60, 'conversation'))
            self.store.db.commit()
        value = project(self.store, 'aster', self.now)
        self.assertEqual((value['state'], value['tool_name']), ('awaiting_approval', 'Bash'))
        self.assertNotIn('rm -rf', json.dumps(value))


class ProductEmbodimentTests(unittest.TestCase):
    setUp = stream_fixture.AgentItemStreamTests.setUp
    stop_server = stream_fixture.AgentItemStreamTests.stop_server
    events = stream_fixture.AgentItemStreamTests.events

    def factory(self, definitions):
        return FakeSession(chat)

    def deliver(self):
        s = self.server
        trace = s._open_trace('run', s.turn_generation, 'text', 'Question', remember=True)
        trace['conversation_id'] = s._active_conversation()
        s._run_character_line('run', 'Question', threading.Event(), s.turn_generation, trace=trace, remember=True)

    def test_presentation_failure_cannot_fail_successful_work_or_stop_ticker(self):
        with patch('character_agent.services.embodiment.project', side_effect=RuntimeError('private detail')):
            with self.assertLogs('character_agent.integration', level='WARNING') as logs:
                self.deliver()
            self.assertNotIn('private detail', str(logs.output))
            self.assertTrue(self.server._ticker.is_alive())
        self.assertEqual(self.controller.store.get('run')['state'], 'completed')
        self.assertFalse(self.events('line')[-1].get('error'))
        self.controller.refresh_presentation()
        self.assertEqual(self.server.registry.snapshot()['focus']['state'], 'done')


if __name__ == '__main__':
    unittest.main()
