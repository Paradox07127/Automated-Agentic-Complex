"""Focus suppresses interruptions until it ends, including across restarts."""
from pathlib import Path
import tempfile
import unittest

import support  # noqa: F401
from character.focus import Focus


class FocusTest(unittest.TestCase):
    def test_focus_survives_restart(self):
        now = [1000.0]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "focus.json"
            first = Focus(path, clock=lambda: now[0])
            started = first.start(30)
            first.session_done("claude:A")
            now[0] += 600
            again = Focus(path, clock=lambda: now[0])
            self.assertTrue(again.running())
            self.assertEqual(again.public(), started)
            self.assertEqual(again.session["counts"]["sessions"], 1)
            now[0] += 1200
            self.assertFalse(Focus(path, clock=lambda: now[0]).running())  # its window ended while agentd was down


if __name__ == "__main__":
    unittest.main()
