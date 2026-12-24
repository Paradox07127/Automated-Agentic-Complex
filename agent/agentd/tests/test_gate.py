import datetime
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import Gate  # noqa: E402
from infra.store import open_store  # noqa: E402

NOON = datetime.datetime(2026, 10, 18, 12).timestamp()


class GateStoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path, self.now = Path(tmp.name) / "agentd.sqlite", NOON

    def restarted(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        return Gate(enabled=True, db=db, clock=lambda: self.now)

    def test_a_muted_kind_is_held_back_until_unmuted_also_after_a_restart(self):
        self.restarted().set_muted({"comment"})
        g = self.restarted()
        self.assertEqual(g.admit("comment", "P2"), (False, "muted"))
        self.assertEqual(g.check("comment"), "muted")
        self.assertEqual(g.admit("back", "P2"), (True, None))
        self.assertEqual(g.admit("comment", "P1"), (True, None))
        g.set_muted(set())
        self.assertIsNone(self.restarted().check("comment"))

    def test_a_mute_of_water_reminders_from_an_earlier_version_mutes_breaks(self):
        with self.restarted().db as db:
            db.execute("INSERT INTO gate_mute (kind) VALUES ('water')")
        self.assertEqual(self.restarted().muted, {"break"})

    def test_less_holds_a_kind_until_tomorrow_also_after_a_restart_and_useful_takes_it_back(self):
        g = self.restarted()
        g.feedback("turn_done", "less")
        for gate in (g, self.restarted()):
            self.assertEqual([gate.check(kind) for kind in ("turn_done", "approval_wait", "comment")], ["resting", "resting", None])
        self.now += 86400
        self.assertIsNone(self.restarted().check("turn_done"))
        g.feedback("turn_done", "less")
        g.feedback("turn_done", "useful")
        for gate in (g, self.restarted()):
            self.assertIsNone(gate.check("turn_done"))

    def test_the_bars_an_earlier_version_raised_for_good_are_gone(self):
        with self.restarted().db as db:
            db.execute("INSERT INTO proactive_settings (key, value) VALUES ('bar.comment', '0.9')")
        g = self.restarted()
        self.assertEqual((g.check("comment"), g.db.execute("SELECT * FROM proactive_settings").fetchall()), (None, []))

    def test_a_reset_clears_what_the_user_set_and_taught_also_after_a_restart(self):
        g = self.restarted()
        g.set_quiet(True, [[0, 60]])
        g.set_muted({"back"})
        g.feedback("comment", "less")
        self.assertEqual(g.changed_settings(), ["quiet_hours", "less"])
        g.reset_settings()
        for gate in (g, self.restarted()):
            self.assertEqual(gate.changed_settings(), [])
            self.assertEqual((gate.quiet_settings[0], gate.muted, gate.check("comment")), (False, frozenset(), None))


if __name__ == "__main__":
    unittest.main()
