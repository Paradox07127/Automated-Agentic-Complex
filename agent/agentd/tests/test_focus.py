"""Focus suppresses interruptions until it ends, including across restarts."""
import datetime
from pathlib import Path
import tempfile
import unittest

import support  # noqa: F401
from character.focus import Focus
from character.gate import Gate

NOON = datetime.datetime(2026, 10, 18, 12, 0, 0)


class FocusTest(unittest.TestCase):
    def test_focus_blocks_proactive_but_passes_p1(self):
        gate = Gate(enabled=True)
        gate.set_companion(True)
        gate.focus = True
        for kind in ("comment", "alert", "break", "back", "stuck", "dispatch_review"):
            self.assertEqual(gate.admit(kind, "P2", NOON), (False, "focus"), kind)
        self.assertEqual(gate.check("comment", NOON), "focus")
        self.assertEqual(gate.admit("session_failed", "P1", NOON), (True, None))
        self.assertIsNone(gate.check("focus_done", NOON, level="P1"))
        self.assertEqual(gate.admit("reminder_due", "P0", NOON), (True, None))
        gate.focus = False
        self.assertEqual(gate.admit("comment", "P2", NOON), (True, None))

    def test_focus_runs_out_on_the_tick(self):
        now = [1000.0]
        focus = Focus(clock=lambda: now[0])
        focus.start(5)
        self.assertIsNone(focus.due())
        now[0] += 300
        ended = focus.due()
        self.assertEqual(ended["minutes"], 5)
        self.assertFalse(focus.running())

    def test_focus_survives_restart(self):
        now = [1000.0]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "focus.json"
            first = Focus(path, clock=lambda: now[0])
            started = first.start(30)
            first.count("sessions")
            now[0] += 600
            again = Focus(path, clock=lambda: now[0])
            self.assertTrue(again.running())
            self.assertEqual(again.public(), started)
            self.assertEqual(again.session["counts"]["sessions"], 1)
            now[0] += 1200
            self.assertFalse(Focus(path, clock=lambda: now[0]).running())  # its window ended while agentd was down


if __name__ == "__main__":
    unittest.main()
