import datetime
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import LESS_STEP, Gate  # noqa: E402
from daemon.switches import fold_companion_mode  # noqa: E402
from infra.store import open_store  # noqa: E402

NOON = datetime.datetime(2026, 10, 18, 12, 0, 0)


class GateTest(unittest.TestCase):
    def gate(self, **config):
        return Gate(enabled=True, **{"spawn": lambda fn: fn(), **config})

    def test_a_dismissed_subject_is_not_offered_again_and_less_raises_the_bar_of_its_category(self):
        g = self.gate()
        self.assertTrue(g.admit("comment", "P2", NOON, key="line-1", subject="build", value=.6)[0])
        g.feedback("line-1", "dismissed")
        g.user_turn()
        self.assertEqual(g.admit("comment", "P2", NOON, subject="build", value=.6), (False, "dismissed"))
        self.assertTrue(g.admit("comment", "P2", NOON, key="line-2", subject="tests", value=.6)[0])
        g.feedback("line-2", "less")
        g.user_turn()
        self.assertEqual(g.admit("comment", "P2", NOON, subject="tests", value=1.0), (False, "dismissed"))
        self.assertEqual(g.bar("comment"), .5 + LESS_STEP)
        self.assertEqual(g.admit("comment", "P2", NOON, subject="docs", value=.6), (False, "low_value"))
        self.assertEqual(g.bar("stuck"), .5)  # other categories keep their bar
        self.assertTrue(g.admit("stuck", "P2", NOON, subject="docs", value=.6)[0])
        self.assertTrue(g.admit("comment", "P2", NOON, key="line-3", subject="lint", value=.7)[0])
        g.feedback("line-3", "useful")
        self.assertEqual(g.bar("comment"), .5)
        self.assertTrue(g.admit("comment", "P2", NOON, subject="docs", value=.6)[0])

    def test_focus_blocks_all_but_p0_and_p1(self):
        g = self.gate()
        g.focus = True
        for kind in ("comment", "alert", "break", "back", "stuck", "dispatch_review"):
            self.assertEqual(g.admit(kind, "P2", NOON), (False, "focus"), kind)
        self.assertEqual(g.check("comment", NOON), "focus")
        self.assertEqual(g.check("comment", NOON, level="P1"), None)
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (True, None))
        self.assertEqual(g.admit("gate_fail", "P0", NOON), (True, None))
        g.meeting_manual = True
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "meeting"))
        g.focus = g.meeting_manual = False
        g.stage = "quiet"
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (True, None))
        self.assertEqual(g.admit("comment", "P2", NOON), (False, "quiet"))
        g.stage = "offstage"
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "offstage"))
        g.stage = "normal"
        self.assertEqual(g.admit("comment", "P2", NOON), (True, None))


class GateStoreTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "agentd.sqlite"

    def restarted(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        return Gate(enabled=True, db=db)

    def test_a_muted_kind_is_held_back_until_unmuted_also_after_a_restart(self):
        self.restarted().set_muted({"comment"})
        g = self.restarted()
        self.assertEqual(g.admit("comment", "P2", NOON), (False, "muted"))
        self.assertEqual(g.check("comment", NOON), "muted")
        self.assertEqual(g.admit("back", "P2", NOON), (True, None))
        self.assertEqual(g.admit("comment", "P1", NOON), (True, None))
        g.set_muted(set())
        self.assertIsNone(self.restarted().check("comment", NOON))

    def test_a_stored_companion_switch_that_was_off_turns_proactive_speech_off_once(self):
        config = self.path.with_name("config.json")
        for stored, on, saved in (("false", True, False), ("true", True, True), ("false", False, False)):
            with self.subTest(stored=stored, on=on):
                config.write_text(json.dumps({"proactive_speech": on, "mute": True}), encoding="utf-8")
                db = open_store(self.path)
                self.addCleanup(db.close)
                db.execute("INSERT INTO proactive_settings (key, value) VALUES ('companion_mode', ?)", (stored,))
                db.commit()
                args = SimpleNamespace(proactive=on, privacy_config=str(config))
                fold_companion_mode(args, db, threading.RLock())
                self.assertEqual((args.proactive, json.loads(config.read_text(encoding="utf-8"))),
                                 (saved, {"proactive_speech": saved, "mute": True}))
                again = SimpleNamespace(proactive=True, privacy_config=str(config))
                fold_companion_mode(again, db, threading.RLock())
                self.assertTrue(again.proactive)

    def test_quiet_hours_hold_lines_in_each_range_also_after_a_restart(self):
        g = self.restarted()
        self.assertIsNone(g.check("comment", NOON.replace(hour=23)))  # off at first
        ranges = [[22 * 60, 8 * 60], [12 * 60, 13 * 60]]
        g.set_quiet(True, ranges)
        g = self.restarted()
        self.assertEqual(g.quiet_settings, (True, ranges))
        for hour, minute, reason in ((23, 0, "quiet_hours"), (7, 59, "quiet_hours"), (8, 0, None),
                                     (12, 30, "quiet_hours"), (13, 0, None)):
            with self.subTest(hour=hour, minute=minute):
                self.assertEqual(g.check("comment", NOON.replace(hour=hour, minute=minute)), reason)
        self.assertEqual(g.admit("approval", "P0", NOON.replace(hour=23)), (True, None))
        g.set_quiet(False, ranges)
        g = self.restarted()
        self.assertEqual(g.quiet_settings, (False, ranges))
        self.assertIsNone(g.check("comment", NOON.replace(hour=23)))


if __name__ == "__main__":
    unittest.main()
