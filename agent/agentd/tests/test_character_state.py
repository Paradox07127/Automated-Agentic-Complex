from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.character_state import CharacterState  # noqa: E402
from infra.store import open_store  # noqa: E402
from support import local  # noqa: E402


class CharacterStateTest(unittest.TestCase):
    def test_history_follows_retention_and_goes_with_a_clear(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(db.close)
        self.now = local(19, 12)
        state = CharacterState(db, {"aster": None}.get, clock=lambda: self.now)
        state.use("aster")
        state.on_event("dispatch_done")
        self.now += 8 * 24 * 3600
        state.flush()
        self.assertEqual(len(state.history()), 2)  # keep by default
        state.retention = lambda: 7 * 24 * 3600
        self.now += 60
        state.on_event("dispatch_failed")
        self.assertEqual([i["at"] for i in state.history()], [self.now - 60, self.now])
        state.clear()
        self.assertEqual(state.history(), [])


if __name__ == "__main__":
    unittest.main()
