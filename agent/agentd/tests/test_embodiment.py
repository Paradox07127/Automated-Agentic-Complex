"""Role execution, product interactions and C1 use the same bounded state view."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.embodiment import project
from character_agent.services.store import RunStore
from sessions.approvals import ApprovalBroker


class EmbodimentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = RunStore(Path(self.tmp.name) / 'runs.sqlite')
        self.now = time.time()

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def test_an_approval_card_names_its_tool_but_not_its_command(self):
        self.store.begin('work', 'conversation', 'aster', 7)
        self.store.event('work', 'running', {'backend': 'codex'})
        broker = ApprovalBroker()
        broker.open('claude', 'work', 'Bash', tool_summary='rm -rf build', work={'run_id': 'work', 'conversation_id': 'conversation',
                    'character_id': 'aster', 'job_id': None, 'agent': 'Claude Code'})
        value = project(self.store, 'aster', broker.pending(), self.now)
        self.assertEqual((value['state'], value['tool_name']), ('awaiting_approval', 'Bash'))
        self.assertNotIn('rm -rf', json.dumps(value))
        self.assertEqual(project(self.store, 'aster', [], self.now)['state'], 'thinking')


if __name__ == '__main__':
    unittest.main()
