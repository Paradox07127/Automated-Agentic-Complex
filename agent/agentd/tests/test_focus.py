"""Focus suppresses interruptions until it ends, including across restarts."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import support  # noqa: F401
from character.focus import Focus
from character.gate import Gate
from daemon.announce import AnnounceMixin


class FocusTest(unittest.TestCase):
    def test_a_new_session_stays_quiet_while_the_previous_one_is_recapped(self):
        now = 1000
        server = AnnounceMixin()
        server.focus = Focus(clock=lambda: now)
        server.gate = Gate(enabled=True)
        server.announce = lambda recap: None
        server.focus_start(1)
        now += 60
        due = server.focus.due

        def rollover():
            ended = due()
            server.focus_start(25)
            return ended

        with patch.object(server.focus, "due", rollover):
            server._focus_due()
        self.assertEqual(server.focus.public()["minutes"], 25)
        self.assertEqual(server.gate.check("back"), "focus")

    def test_a_failed_start_leaves_the_timer_idle(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "focus.json"
            focus = Focus(path)
            with patch("character.focus.atomic_write_json", side_effect=OSError), self.assertRaises(OSError):
                focus.start(25)
            self.assertFalse(focus.running())
            self.assertEqual(focus.start(25), Focus(path).public())

    def test_a_failed_stop_or_expiry_can_be_retried_once(self):
        for expired in (False, True):
            with self.subTest(expired=expired), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "focus.json"
                now = 1000
                focus = Focus(path, clock=lambda: now)
                started = focus.start(25)
                now += (26 if expired else 10) * 60
                end = focus.due if expired else focus.stop
                with patch.object(Path, "unlink", side_effect=OSError), self.assertRaises(OSError):
                    end()
                self.assertEqual(focus.public(), started)
                self.assertEqual(end()["end"], started["until"] if expired else now)
                self.assertIsNone(end())
                self.assertFalse(path.exists())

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
