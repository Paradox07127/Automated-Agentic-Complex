"""Role execution, product interactions and C1 use the same bounded state view."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.embodiment import project
from character_agent.services.interactions import InteractionService
from character_agent.services.store import RunStore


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


if __name__ == '__main__':
    unittest.main()
