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
    def test_companion_follows_proactive_speech_until_set(self):
        g = Gate(enabled=True)
        self.assertTrue(g.companion)
        self.assertIsNone(g.check("comment", NOON))
        self.assertIsNone(g.check("stuck", NOON))
        self.assertFalse(Gate(enabled=False).companion)
        g.set_companion(False)
        self.assertEqual(g.check("comment", NOON), "companion_off")
        self.assertEqual(g.check("stuck", NOON), "companion_off")
        g.set_muted({"comment"})
        self.assertEqual(g.check("comment", NOON), "companion_off")
        g.enabled = False
        self.assertEqual(g.check("comment", NOON), "disabled")

    def after(self, seconds):
        return at(seconds=seconds)

    def stored_gate(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "agentd.sqlite"
        db = open_store(self.path)
        self.addCleanup(db.close)
        return self.gate(db=db)

    def day_rows(self):
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT count, blocked FROM gate_day").fetchall()

    def gate(self, **config):
        gate = Gate(enabled=True, **{"spawn": lambda fn: fn(), **config})
        gate.set_companion(True)
        return gate

    def test_a_woken_retry_runs_off_the_thread_that_woke_it(self):
        g, held, got, done = Gate(enabled=True), threading.Lock(), [], threading.Event()
        g.typing = True
        g.admit("break", "P2", NOON, subject="b1", retry=lambda: (got.append(held.acquire(timeout=1)), done.set()))
        with held:  # the waker holds a lock the retry takes, as a privacy sync holds the turn lock
            g.typing = False
        self.assertTrue(done.wait(5))
        self.assertEqual(got, [True])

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

    def test_speech_a_source_saw_between_two_quiet_beats_wakes_its_busy_line_on_the_next(self):
        g, retried = self.gate(), []
        g.refresh(speaking=False)
        g.refuse("comment", "P2", "busy", subject="r1", retry=lambda: retried.append(1))
        g.seen_speaking()
        g.refresh(speaking=False)
        g.refresh(speaking=False)
        self.assertEqual(retried, [1])

    def test_master_switch_is_off_by_default(self):
        self.assertEqual(Gate().admit("gate_fail", "P1", NOON), (False, "disabled"))
        self.assertEqual(self.gate().admit("gate_fail", "P1", NOON), (True, None))

    def test_p0_passes_every_rule(self):
        g = Gate()
        g.meeting = g.user_speaking = g.fullscreen = g.typing = True
        self.assertEqual(g.admit("approval", "P0", NOON), (True, None))
        self.assertEqual(g.admit("approval", "P0", NOON), (True, None))

    def test_quiet_hours_are_off_by_default(self):
        g = self.gate()
        self.assertEqual((g.quiet_settings, g.quiet), ((False, [[22 * 60, 8 * 60]]), []))
        self.assertIsNone(g.check("comment", NOON.replace(hour=23)))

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

    def test_quiet_ranges_are_minutes_of_the_day(self):
        g = self.gate()
        g.set_quiet(True, [[22 * 60 + 30, 7 * 60 + 15]])
        for hour, minute, reason in ((22, 29, None), (22, 30, "quiet_hours"), (7, 14, "quiet_hours"), (7, 15, None)):
            with self.subTest(hour=hour, minute=minute):
                self.assertEqual(g.check("comment", NOON.replace(hour=hour, minute=minute)), reason)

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

    def test_lines_of_other_subjects_or_none_follow_each_other_without_a_gap(self):
        g = self.gate()
        self.assertTrue(g.admit("gate_fail", "P1", NOON)[0])
        self.assertTrue(g.admit("gate_fail", "P1", NOON)[0])
        self.assertTrue(g.admit("guard_block", "P1", NOON)[0])
        for n in range(40):
            self.assertTrue(g.admit("comment", "P2", NOON, subject=f"s{n}")[0])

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

    def test_the_preset_sets_the_bar_quiet_admits_no_proactive_line_and_active_a_lower_value_than_balanced(self):
        quiet, balanced, active = (Gate(enabled=True, interaction_preset=name) for name in ("quiet", "balanced", "active"))
        for value in (.1, .5, 1.0):
            self.assertEqual(quiet.admit("comment", "P2", NOON, subject=f"v{value}", value=value), (False, "disabled"))
            self.assertEqual(quiet.admit("break", "P1", NOON, subject=f"v{value}", value=value), (False, "disabled"))
        self.assertEqual(balanced.admit("thought", "P2", NOON, subject="a", value=.4), (False, "low_value"))
        self.assertEqual(active.admit("thought", "P2", NOON, subject="a", value=.4), (True, None))
        self.assertEqual(balanced.admit("thought", "P2", NOON, subject="b", value=.5), (True, None))
        self.assertEqual(balanced.admit("job_report", "P1", NOON, value=0), (True, None))  # a P1 result has no bar
        balanced.set_interaction(True, "active")
        self.assertEqual(balanced.admit("thought", "P2", NOON, subject="a", value=.4), (True, None))

    def test_a_refusal_waits_for_its_event_and_the_trace_names_it(self):
        g, seen, retried = self.gate(), [], []
        g.on_decision = lambda kind, attrs, key: seen.append(attrs)
        g.typing = True
        self.assertEqual(g.admit("break", "P2", NOON, subject="b1", retry=lambda: retried.append("b1")),
                         (False, "typing"))
        self.assertEqual((seen[-1]["reason"], seen[-1]["waits_for"]), ("typing", "typing_stops"))
        self.assertEqual(g.waiting("break", "b1"), "typing_stops")
        self.assertEqual(g.held(), {"break": ["typing_stops"]})
        g.typing = True  # no change: nothing wakes
        self.assertEqual(retried, [])
        g.typing = False
        self.assertEqual((retried, g.waiting("break", "b1")), (["b1"], None))
        for fact, value, free, event in (("user_speaking", True, False, "user_speech_ends"),
                                         ("stage", "quiet", "normal", "stage_normal"),
                                         ("meeting", True, False, "meeting_ends"),
                                         ("fullscreen", True, False, "fullscreen_ends")):
            with self.subTest(fact=fact):
                setattr(g, fact, value)
                self.assertFalse(g.admit("stuck", "P2", NOON, subject=fact, retry=lambda f=fact: retried.append(f))[0])
                self.assertEqual((seen[-1]["waits_for"], g.waiting("stuck", fact)), (event, event))
                setattr(g, fact, free)
                self.assertEqual(retried[-1], fact)
        self.assertTrue(g.admit("comment", "P2", NOON, subject="said")[0])
        self.assertFalse(g.admit("comment", "P2", NOON, subject="said", retry=lambda: retried.append("turn"))[0])
        self.assertEqual(seen[-1]["waits_for"], "user_turn")
        g.user_turn()  # let go for its source to offer again, not said back at the user's words
        self.assertEqual((retried[-1], g.waiting("comment", "said")), ("fullscreen", None))
        g.refuse("back", "P2", "busy", key="line-9", subject="r1", retry=lambda: retried.append("speech"))
        self.assertEqual(seen[-1], {"kind": "back", "level": "P2", "speak": False, "reason": "busy",
                                    "waits_for": "speech_ends"})
        g.refresh(speaking=True)
        self.assertEqual(retried[-1], "fullscreen")
        g.refresh(speaking=False)
        self.assertEqual(retried[-1], "speech")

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

    def test_meeting_switch_blocks(self):
        g = self.gate()
        g.meeting = True
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "meeting"))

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
        self.assertEqual(g.admit("comment", "P2", NOON), (False, "focus"))
        self.assertEqual(g.check("comment", NOON), "focus")
        self.assertEqual(g.check("comment", NOON, level="P1"), None)
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (True, None))
        self.assertEqual(g.admit("gate_fail", "P0", NOON), (True, None))
        g.meeting_manual = True
        self.assertEqual(g.admit("gate_fail", "P1", NOON), (False, "meeting"))

    def test_user_reason_is_what_the_user_is_doing_not_her_own_talking_rules(self):
        g = self.gate()
        g.set_quiet(True, [[0, 12 * 60], [12 * 60, 0]])
        g.enabled = False
        g.set_muted({"comment"})
        self.assertIsNone(g.user_reason())
        for field, value, reason in (("fullscreen", True, "fullscreen"), ("typing", True, "typing"),
                                     ("user_speaking", True, "user_speaking"), ("focus", True, "focus"),
                                     ("stage", "quiet", "quiet"), ("stage", "offstage", "offstage"),
                                     ("meeting", True, "meeting")):
            with self.subTest(reason=reason):
                setattr(g, field, value)
                self.assertEqual(g.user_reason(), reason)
        self.assertEqual(g.user_reason(level="P1"), "meeting")
        g.meeting = False
        self.assertEqual(g.user_reason(level="P1"), "offstage")
        g.stage = "normal"
        self.assertEqual((g.user_reason(), g.user_reason(level="P1")), ("focus", "user_speaking"))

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

    def test_report_records_a_decision_without_counting_it(self):
        g, seen = self.stored_gate(), []
        g.on_decision = lambda kind, attrs, key: seen.append((kind, attrs, key))
        g.report("back", "P2", "cannot_interrupt", key="line-1")
        self.assertEqual(seen, [("gate.decided", {"kind": "back", "level": "P2", "speak": False,
                                                  "reason": "cannot_interrupt", "waits_for": "scene_changes"},
                                 "line-1")])
        self.assertEqual(self.day_rows(), [])

    def test_a_refused_subject_is_not_taken(self):
        g = self.gate()
        g.fullscreen = True
        g.admit("comment", "P2", NOON, subject="s")
        g.fullscreen = False
        self.assertEqual(g.admit("comment", "P2", self.after(1), subject="s"), (True, None))

    def test_every_admit_is_reported_as_a_decision(self):
        g, seen = self.gate(), []
        g.on_decision = lambda kind, attrs, key: seen.append((kind, attrs, key))
        g.admit("comment", "P2", NOON, key="line-1", subject="s")
        g.admit("comment", "P2", self.after(1), subject="s")
        g.admit("approval", "P0", self.after(2))
        self.assertEqual(seen[0], ("gate.decided", {"kind": "comment", "level": "P2", "speak": True, "reason": None},
                                   "line-1"))
        self.assertEqual(seen[1][:2], ("gate.decided", {"kind": "comment", "level": "P2", "speak": False,
                                                        "reason": "said", "waits_for": "user_turn"}))
        self.assertEqual(seen[2][1]["speak"], True)
        self.assertRegex(seen[1][2], r"^[0-9a-f]{16}$")
        self.assertNotEqual(seen[1][2], seen[2][2])

    def test_check_gives_the_reason_admit_would_without_counting_or_reporting(self):
        g, seen = self.stored_gate(), []
        g.set_quiet(True, [[22 * 60, 8 * 60]])
        g.on_decision = lambda *args: seen.append(args)
        cases = (({"enabled": False}, None, "disabled"), ({"meeting": True}, None, "meeting"),
                 ({"user_speaking": True}, None, "user_speaking"), ({"fullscreen": True}, None, "fullscreen"),
                 ({}, datetime.datetime(2026, 10, 18, 23, 0), "quiet_hours"), ({}, None, None))
        for flags, now, reason in cases:
            with self.subTest(flags=flags, now=now):
                g.enabled, g.meeting, g.user_speaking, g.fullscreen = True, False, False, False
                for name, value in flags.items():
                    setattr(g, name, value)
                self.assertEqual(g.check("comment", now or NOON), reason)
        self.assertEqual((seen, self.day_rows()), ([], []))
        self.assertEqual(g.admit("comment", "P2", NOON, subject="s"), (True, None))
        self.assertEqual(g.check("comment", self.after(1), subject="s"), "said")
        self.assertEqual(g.check("comment", self.after(1), subject="t", value=.4), "low_value")
        self.assertEqual(g.waiting("comment", "t"), None)
        self.assertEqual((len(seen), self.day_rows()), (1, [(1, 0)]))

    def test_a_failing_decision_callback_changes_nothing(self):
        g = self.gate()
        g.on_decision = lambda *_: 1 / 0
        self.assertEqual(g.admit("gate_fail", "P1", NOON, subject="s"), (True, None))
        self.assertEqual(g.admit("gate_fail", "P1", self.after(1), subject="s"), (False, "said"))

    def test_her_state_only_lowers_a_comments_value(self):
        scale = [1.5]
        g = self.gate(state_scale=lambda: scale[0])
        self.assertEqual(g.check("comment", NOON, value=.7), "low_value")  # .7 / 1.5 is under .5
        self.assertIsNone(g.check("stuck", NOON, value=.7))  # other categories keep their value
        scale[0] = 0.5  # below 1 counts as 1
        self.assertIsNone(g.check("comment", NOON, value=.5))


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

    def test_a_store_with_the_switch_but_no_minute_ranges_reads_as_unset(self):
        with contextlib.closing(open_store(self.path)) as db, db:
            db.executemany("INSERT OR REPLACE INTO proactive_settings (key, value) VALUES (?, ?)",
                           [("quiet_enabled", "true"), ("quiet_ranges", "[[23, 7]]")])
        self.assertEqual(self.gate().quiet_settings, (False, [[22 * 60, 8 * 60]]))

    def days(self):
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            return [row[0] for row in db.execute("SELECT day FROM gate_day ORDER BY day")]

    def day_rows(self):
        with contextlib.closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT day, count, blocked FROM gate_day ORDER BY day").fetchall()

    def test_today_count_and_refusals_survive_a_restart(self):
        now = datetime.datetime.now()
        g = self.gate()
        for _ in range(3):
            g.commit(now)
        g.meeting = True
        g.set_companion(True)
        self.assertEqual(g.admit("comment", "P2", now), (False, "meeting"))
        again = self.gate()
        self.assertEqual(self.day_rows(), [(now.date().isoformat(), 3, 1)])
        again.commit(at(now, days=1))
        self.assertEqual(self.day_rows()[-1][1:], (1, 0))

    def test_a_count_from_another_day_starts_over(self):
        self.gate().commit(at(datetime.datetime.now(), days=-1))
        now = datetime.datetime.now()
        self.gate().commit(now)
        self.assertEqual(self.day_rows(), [(at(now, days=-1).date().isoformat(), 1, 0), (now.date().isoformat(), 1, 0)])

    def test_a_raised_bar_survives_a_restart(self):
        g = self.gate()
        g.set_companion(True)
        self.assertTrue(g.admit("comment", "P2", key="line-1", subject="s")[0])
        g.feedback("line-1", "less")
        self.assertEqual(self.gate().bar("comment"), .5 + LESS_STEP)

    def test_mutes_survive_a_restart(self):
        self.gate().set_muted({"comment", "stuck"})
        again = self.gate()
        self.assertEqual(again.muted, {"comment", "stuck"})
        again.set_muted({"stuck"})
        self.assertEqual(self.gate().muted, {"stuck"})

    def test_companion_persistence_round_trip(self):
        g = self.gate()
        self.assertTrue(g.companion)  # no stored choice: on with proactive speech
        g.set_companion(False)
        again = self.gate()
        self.assertFalse(again.companion)
        self.assertEqual(again.check("comment", NOON), "companion_off")
        again.set_companion(True)
        self.assertTrue(self.gate().companion)
        self.assertTrue(g.companion)

    def test_quiet_hours_are_stored_and_read_live(self):
        g, other = self.gate(), self.gate()
        self.assertEqual(g.quiet_settings, (False, [[22 * 60, 8 * 60]]))
        self.assertIsNone(other.check("comment", NOON.replace(hour=22)))
        g.set_quiet(True, [[23 * 60, 7 * 60], [12 * 60, 13 * 60]])
        self.assertEqual(other.quiet_settings, (True, [[23 * 60, 7 * 60], [12 * 60, 13 * 60]]))
        self.assertIsNone(other.check("comment", NOON.replace(hour=22)))
        self.assertEqual(other.check("comment", NOON.replace(hour=6)), "quiet_hours")
        self.assertIsNone(other.check("comment", NOON.replace(hour=7)))
        self.assertEqual(other.check("comment", NOON.replace(hour=12)), "quiet_hours")
        g.set_quiet(False, [[23 * 60, 7 * 60]])
        again = self.gate()
        self.assertEqual((again.quiet_settings, again.quiet), ((False, [[23 * 60, 7 * 60]]), []))
        self.assertIsNone(again.check("comment", NOON.replace(hour=23)))

    def test_only_the_last_seven_days_are_kept(self):
        g, now = self.gate(), datetime.datetime.now()
        for back in range(9, -1, -1):
            g.commit(at(now, days=-back))
        self.assertEqual(self.days(), [at(now, days=-back).date().isoformat() for back in range(6, -1, -1)])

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
