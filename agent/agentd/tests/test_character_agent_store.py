"""Durable run lifecycle tests using isolated SQLite files."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import support  # noqa: E402,F401  (builds the dev library's package files)
from character_agent.services.store import RunStore
from infra.platform import make_private_dir
from tool_gateway.ledger import EffectLedger


class RunStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        make_private_dir(self.tmp.name)  # as agentd makes its state directory
        self.path = Path(self.tmp.name) / 'runs.sqlite'
        self.store = RunStore(self.path)

    def tearDown(self):
        self.store.close()

    def begin(self, ident='run'):
        self.store.begin(ident, 'conversation', 'character', 7, 'scope')

    def test_restart_marks_only_live_runs_interrupted(self):
        self.begin('active'); self.begin('done'); self.store.finish('done', 'completed')
        self.store.close(); self.store = RunStore(self.path)
        self.assertEqual(self.store.get('active')['state'], 'interrupted')
        self.assertEqual(self.store.get('done')['state'], 'completed')

    def test_forget_conversation_removes_background_runs_and_questions_only_for_it(self):
        from character_agent.services.interactions import InteractionService
        service = InteractionService(self.store, wait_seconds=0)
        self.begin('foreground'); self.begin('background')
        self.store.begin('other', 'other-conversation', 'character', 0)
        for ident in ('background', 'other'):
            self.store.event(ident, 'running', {'backend': 'test'})
            self.store.checkpoint(ident, ident, {'task_id': ident, 'goal': 'private-text'})
            EffectLedger(self.store).prepare(ident, ident, 'tool', 'hash')
            with self.assertRaisesRegex(ValueError, 'interaction_pending'):
                service.ask(ident, [{'id': 'q', 'question': 'private-text'}], valid=lambda: True, character_id='character')
        self.store.forget_runs((), conversation_id='conversation')
        self.assertIsNone(self.store.get('foreground')); self.assertIsNone(self.store.get('background'))
        self.assertIsNone(self.store.load_checkpoint(run_id='background'))
        self.assertEqual(EffectLedger(self.store).effects('background'), [])
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM character_run_events WHERE run_id='background'").fetchone()[0], 0)
        self.assertEqual([row['run_id'] for row in service.list()], ['other'])
        self.assertIsNotNone(self.store.get('other'))


if __name__ == '__main__': unittest.main()
