from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.character_state import (CharacterState,  # noqa: E402
                                       )
from infra.store import open_store  # noqa: E402


def local(hour, day=19, minute=0):
    return time.mktime((2026, 10, day, hour, minute, 0, 0, 0, -1))


NOON = local(12)
MIN = 60.0


class CharacterStateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "agentd.sqlite"
        self.now = NOON
        self.cards = {"aster": None, "birch": {"mood_baseline": 0.0, "energy_offset": -0.1,
                                                  "activity_weights": {"sit": 2.0}}}

    def make(self, character="aster"):
        db = open_store(self.path)
        self.addCleanup(db.close)
        state = CharacterState(db, self.cards.get, clock=lambda: self.now)
        state.use(character)
        return state

    def at(self, state, t):
        self.now = t
        state.advance(t)

    def row(self, character):
        db = open_store(self.path)
        try:
            return db.execute("SELECT energy, valence, causes, updated_at FROM character_state"
                              " WHERE character_id = ?", (character,)).fetchone()
        finally:
            db.close()

    def test_two_characters_keep_separate_rows_and_a_restart_catches_up(self):
        state = self.make()
        state.on_event("dispatch_done")
        written = self.row("aster")
        self.assertAlmostEqual(written[1], 0.35)
        self.now += 10
        state.on_event("user_spoke")
        self.assertEqual(self.row("aster"), written)  # at most one write per 60 s
        self.at(state, self.now + 60)
        self.assertGreater(self.row("aster")[1], 0.35)
        state.use("birch")  # a switch writes the one it leaves
        self.assertEqual(self.row("aster")[3], self.now)
        state.on_event("dispatch_failed")
        state.flush()
        self.assertAlmostEqual(self.row("birch")[1], -0.1)
        self.assertEqual(self.row("birch")[0], state.snapshot()["energy"])
        state.use("aster")
        valence = state.snapshot()["valence"]
        state.flush()
        # agentd restarts 40 min later: two half-lives of mood pass while it was gone
        self.now += 40 * MIN
        again = self.make()
        self.assertAlmostEqual(again.snapshot()["valence"], 0.2 + (valence - 0.2) / 4, places=6)
        self.assertEqual(again.snapshot()["causes"][-1]["cause"], "user_spoke")
        other = self.make("birch")
        self.assertAlmostEqual(other.snapshot()["valence"], -0.1 / 4, places=6)
        self.assertAlmostEqual(other.snapshot()["energy"], 0.7)

    def test_history_follows_retention_and_goes_with_a_clear(self):
        state = self.make()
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
