import contextlib
import datetime
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.gate import LESS_STEP, Gate  # noqa: E402
from infra.store import open_store  # noqa: E402

NOON = datetime.datetime(2026, 10, 18, 12, 0, 0)


def at(base=NOON, **delta):
    return base + datetime.timedelta(**delta)


class GateTest(unittest.TestCase):
    def gate(self, **config):
        gate = Gate(enabled=True, **{"spawn": lambda fn: fn(), **config})
        gate.set_companion(True)
        return gate

    def test_her_speech_ending_wakes_a_busy_line_once_not_on_every_quiet_beat(self):
        g, retried = self.gate(), []

        def retry():  # refused busy again, as a claim does while a line is still being prepared
            retried.append(1)
            g.refuse("back", "P2", "busy", subject="r1", retry=retry)

        g.refuse("back", "P2", "busy", subject="r1", retry=retry)
        for _ in range(3):
            g.refresh(speaking=False)
        self.assertEqual(retried, [])
        g.refresh(speaking=True)
        for _ in range(3):
            g.refresh(speaking=False)
        self.assertEqual(retried, [1])

    def test_p0_passes_every_rule(self):
        g = Gate()
        g.meeting = g.user_speaking = g.fullscreen = g.typing = True
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "disabled"))
        self.assertEqual(g.admit("approval", "P0", NOON), (True, None))

    def test_quiet_hours_on_hold_lines_in_any_range(self):
        g = self.gate()
        g.set_quiet(True, [[22 * 60, 8 * 60], [12 * 60, 13 * 60]])
        self.assertEqual(g.quiet, [[22 * 60, 8 * 60], [12 * 60, 13 * 60]])
        for hour, minute, reason in ((23, 0, "quiet_hours"), (7, 59, "quiet_hours"), (8, 0, None),
                                     (12, 30, "quiet_hours"), (13, 0, None), (15, 0, None)):
            with self.subTest(hour=hour, minute=minute):
                self.assertEqual(g.check("comment", NOON.replace(hour=hour, minute=minute)), reason)
        self.assertEqual(g.admit("approval", "P0", NOON.replace(hour=23)), (True, None))
        g.set_quiet(False, [[22 * 60, 8 * 60], [12 * 60, 13 * 60]])
        self.assertEqual(g.quiet, [])
        self.assertIsNone(g.check("comment", NOON.replace(hour=23)))

    def test_the_same_subject_is_not_said_twice_before_the_users_next_turn_whatever_time_passes(self):
        g = self.gate()
        self.assertEqual(g.admit("comment", "P2", NOON, subject="build"), (True, None))
        for later in (at(seconds=30), at(hours=3), at(days=2)):
            with self.subTest(later=later):
                self.assertEqual(g.admit("comment", "P2", later, subject="build"), (False, "said"))
        self.assertEqual(g.admit("comment", "P2", at(days=2), subject="tests"), (True, None))  # a new subject passes
        self.assertEqual(g.admit("stuck", "P2", at(days=2), subject="build"), (True, None))  # another category's own
        g.user_turn()
        self.assertEqual(g.admit("comment", "P2", at(days=2, seconds=1), subject="build"), (True, None))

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

    def test_user_speaking_blocks(self):
        g = self.gate()
        g.user_speaking = True
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "user_speaking"))

    def test_fullscreen_blocks_p2_but_allows_p1_unless_offstage(self):
        g = self.gate()
        g.fullscreen = True
        self.assertEqual(g.admit("comment", "P2", NOON), (False, "fullscreen"))
        self.assertEqual(g.check("comment", NOON), "fullscreen")
        self.assertIsNone(g.check("reminder_missed", NOON, level="P1"))
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (True, None))
        self.assertEqual(g.admit("approval", "P0", NOON), (True, None))
        g.stage = "offstage"
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "offstage"))

    def test_manual_meeting_mode_blocks_all_but_p0(self):
        g = self.gate()
        g.meeting_manual = True
        self.assertEqual(g.admit("comment", "P2", NOON), (False, "meeting"))
        self.assertEqual(g.admit("gate_fail", "P0", NOON), (True, None))
        g.meeting_manual = False
        self.assertEqual(g.admit("comment", "P2", NOON), (True, None))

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
        self.assertEqual(g.admit("comment", "P2", NOON), (True, None))

    def test_muted_kind_is_blocked_until_unmuted(self):
        g = self.gate()
        g.set_muted({"comment"})
        self.assertEqual(g.admit("comment", "P2", NOON), (False, "muted"))
        self.assertEqual(g.check("comment", NOON), "muted")
        self.assertEqual(g.admit("back", "P2", NOON), (True, None))
        self.assertEqual(g.admit("comment", "P1", NOON), (True, None))
        self.assertEqual(g.admit("comment", "P0", NOON), (True, None))
        g.set_muted(set())
        self.assertEqual(g.admit("comment", "P2", NOON), (True, None))


class GateDayStoreTest(unittest.TestCase):
    """The day's count and refusals are a spent budget: they outlive a restart, the cooldowns do not."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "agentd.sqlite"

    def gate(self):
        db = open_store(self.path)
        self.addCleanup(db.close)
        return Gate(enabled=True, db=db)

    def test_mutes_survive_a_restart(self):
        self.gate().set_muted({"comment", "stuck"})
        again = self.gate()
        self.assertEqual(again.muted, {"comment", "stuck"})
        again.set_muted({"stuck"})
        self.assertEqual(self.gate().muted, {"stuck"})

    def test_quiet_hours_are_stored_and_survive_a_restart(self):
        g = self.gate()
        self.assertEqual(g.quiet_settings, (False, [[22 * 60, 8 * 60]]))
        self.assertIsNone(g.check("comment", NOON.replace(hour=22)))
        g.set_quiet(True, [[23 * 60, 7 * 60], [12 * 60, 13 * 60]])
        other = self.gate()
        self.assertEqual(other.quiet_settings, (True, [[23 * 60, 7 * 60], [12 * 60, 13 * 60]]))
        self.assertIsNone(other.check("comment", NOON.replace(hour=22)))
        self.assertEqual(other.check("comment", NOON.replace(hour=6)), "quiet_hours")
        self.assertIsNone(other.check("comment", NOON.replace(hour=7)))
        self.assertEqual(other.check("comment", NOON.replace(hour=12)), "quiet_hours")
        g.set_quiet(False, [[23 * 60, 7 * 60]])
        again = self.gate()
        self.assertEqual((again.quiet_settings, again.quiet), ((False, [[23 * 60, 7 * 60]]), []))
        self.assertIsNone(again.check("comment", NOON.replace(hour=23)))

    def test_concurrent_admit_and_commit_are_serialized(self):
        g = self.gate()
        g.set_companion(True)
        barrier = threading.Barrier(4)
        errors = []

        def worker(offset):
            try:
                barrier.wait()
                for i in range(25):
                    ts = at(NOON, seconds=offset * 100 + i)
                    g.admit("comment", "P2", ts, commit=False)
                    g.commit(ts)
            except Exception as exc:  # pragma: no cover
                errors.append(exc)

        threads = [threading.Thread(target=worker, args=(k,)) for k in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(5)
        self.assertEqual(errors, [])
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT count FROM gate_day").fetchone()[0], 100)


if __name__ == "__main__":
    unittest.main()
