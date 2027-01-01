"""Focus suppresses interruptions until it ends, including across restarts."""
import json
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
            server.focus.start(25)
            server.focus.sync_gate(server.gate)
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
            self.assertIsNone(focus.public())
            self.assertEqual(focus.start(25), Focus(path).public())

    def test_a_failed_stop_or_expiry_can_be_retried_once(self):
        for expired in (False, True):
            with self.subTest(expired=expired), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "focus.json"
                now = 1000
                focus = Focus(path, clock=lambda: now)
                started = focus.start(25)
                now += (26 if expired else 10) * 60
                end = (lambda: next(iter(focus.due()), None)) if expired else focus.stop
                with patch.object(Path, "unlink", side_effect=OSError), self.assertRaises(OSError):
                    end()
                self.assertEqual(focus.public(), None if expired else started)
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
            self.assertTrue(again.focusing())
            self.assertEqual(again.public(), started)
            self.assertEqual(again.session["counts"]["sessions"], 1)
            now[0] += 1200
            self.assertIsNone(Focus(path, clock=lambda: now[0]).public())  # its window ended while agentd was down


class RoundsTest(unittest.TestCase):
    """Rounds of 25 minutes with breaks of 5, by the minute since they began."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path, self.minute, self.told = Path(tmp.name) / "focus.json", 0, []
        self.server = AnnounceMixin()
        self.server.gate = Gate(enabled=True)
        self.server.announce = lambda said: self.told.append((said["kind"], said["headline"]))
        self.restart()

    def restart(self):
        self.server.focus = Focus(self.path, clock=lambda: self.minute * 60, language=lambda: "zh-Hans")
        self.server.focus.sync_gate(self.server.gate)

    def at(self, minute):
        """(round, whether a break runs, minutes left, why she holds back her own line), or None once it is over."""
        self.minute = minute
        self.server._focus_due()
        now = self.server.focus.public()
        return now and (now["round"], now["resting"], now["until"] / 60 - minute, self.server.gate.check("back"))

    def test_each_round_ends_with_its_recap_each_break_with_a_call_back_and_the_last_round_ends_it(self):
        self.server.focus_start(25, rounds=2, break_minutes=5)
        self.assertEqual(self.at(24), (1, False, 1, "focus"))
        self.server.focus.count("reminders")
        self.assertEqual(self.at(25), (1, True, 5, None))
        self.server.focus.count("approvals")  # in the break: of no round
        self.assertEqual(self.at(30), (2, False, 25, "focus"))
        self.assertIsNone(self.at(55))
        self.assertIsNone(self.server.gate.check("back"))
        self.assertEqual(self.told, [
            ("focus_round", "第 1 轮专注了 25 分钟：送达了 1 条提醒。休息 5 分钟，还有 1 轮。"),
            ("focus_back", "休息结束，第 2 轮开始，一共 2 轮。"),
            ("focus_done", "第 2 轮专注了 25 分钟。2 轮都做完了，好好休息一下。")])
        self.assertFalse(self.path.exists())

    def test_time_in_a_break_counts_for_no_kind_of_app(self):
        self.server.focus_start(25, rounds=2, break_minutes=5)
        self.at(25)
        for second in range(0, 120, 4):
            self.server.focus.beat("coding", self.minute * 60 + second, True)
        self.at(30)
        self.assertEqual(self.server.focus.session["categories"], {})

    def test_added_minutes_move_only_what_runs_now(self):
        with self.assertRaisesRegex(ValueError, "no_focus"):
            self.server.focus.extend(10)
        self.server.focus_start(25, rounds=2, break_minutes=5)
        self.server.focus.extend(10)
        self.assertEqual(self.at(34), (1, False, 1, "focus"))
        self.assertEqual(self.at(35), (1, True, 5, None))
        self.server.focus.extend(3)
        self.assertEqual(self.at(42), (1, True, 1, None))
        self.assertEqual(self.at(43), (2, False, 25, "focus"))
        self.restart()
        self.assertEqual(self.at(44), (2, False, 24, "focus"))
        self.assertEqual(self.told[0][1], "第 1 轮专注了 35 分钟。休息 5 分钟，还有 1 轮。")

    def test_a_skipped_break_begins_the_next_round_now(self):
        self.server.focus_start(25, rounds=2, break_minutes=5)
        with self.assertRaisesRegex(ValueError, "no_break"):
            self.server.focus_skip_break()
        self.at(25)
        self.minute = 27
        self.server.focus_skip_break()
        self.assertEqual(self.at(27), (2, False, 25, "focus"))
        self.assertEqual([kind for kind, _ in self.told], ["focus_round"])

    def test_the_user_ends_all_rounds_at_once(self):
        for minute, line in ((10, "第 1 轮专注了 10 分钟。专注到这里结束。"), (27, "专注结束了，3 轮做完了 1 轮。")):
            with self.subTest(minute):
                self.minute = 0
                self.server.focus_start(25, rounds=3, break_minutes=5)
                self.at(minute)
                self.assertTrue(self.server.focus_stop())
                self.assertEqual(self.told[-1], ("focus_done", line))
                self.assertIsNone(self.at(minute))

    def test_a_round_stopped_within_its_first_minute_is_told_without_a_number_or_a_break(self):
        for language, rounds, line in (
                ("zh-Hans", 3, "第 2 轮刚开始就停了。专注到这里结束。"), ("zh-Hans", 1, "这次专注刚开始就停了。"),
                ("en", 3, "Round 2 ended right after it began. The focus session ends here."),
                ("en", 1, "The focus session ended right after it began."),
                ("ja", 3, "2 回目は始めてすぐに終わったね。集中はここまで。"), ("ja", 1, "今回は始めてすぐに終わったね。")):
            with self.subTest(language, rounds=rounds):
                self.minute = 0
                self.server.focus.language = lambda: language
                self.server.focus_start(25, rounds=rounds, break_minutes=5)
                if rounds > 1:
                    self.at(25)
                    self.server.focus_skip_break()
                self.minute += 50 / 60
                self.server.focus_stop()
                self.assertEqual(self.told[-1], ("focus_done", line))

    def test_after_a_sleep_over_several_stages_it_goes_on_at_the_right_one_and_tells_nothing_missed(self):
        self.server.focus_start(25, rounds=4, break_minutes=5)
        self.assertEqual(self.at(57), (2, True, 3, None))
        self.assertEqual(self.at(119), None)
        self.assertEqual(self.told, [])
        self.assertIsNone(self.server.gate.check("back"))

    def test_after_a_sleep_over_the_end_of_a_round_the_recap_tells_what_is_left_of_the_break(self):
        self.server.focus_start(25, rounds=2, break_minutes=5)
        self.assertEqual(self.at(29), (1, True, 1, None))
        self.assertEqual(self.told, [("focus_round", "第 1 轮专注了 25 分钟。休息 1 分钟，还有 1 轮。")])

    def test_a_restart_goes_on_at_the_round_or_break_of_the_time_and_tells_nothing_missed(self):
        self.server.focus_start(25, rounds=2, break_minutes=5)
        for minute, stage in ((26, (1, True, 4, None)), (31, (2, False, 24, "focus")), (56, None)):
            self.minute = minute
            self.restart()
            self.assertEqual(self.server.gate.focus, stage is not None and not stage[1])
            self.assertEqual(self.at(minute), stage)
        self.assertEqual(self.told, [])

    def test_a_session_saved_before_there_were_rounds_is_one_round(self):
        self.path.write_text(json.dumps({"start": 0, "end": 1500, "minutes": 25, "started_by": "user", "categories": {},
                                         "counts": {"sessions": 0, "approvals": 0, "reminders": 0}}), encoding="utf-8")
        self.restart()
        self.assertEqual(self.at(24), (1, False, 1, "focus"))
        self.assertIsNone(self.at(25))
        self.assertEqual(self.told, [("focus_done", "这次专注了 25 分钟。休息 5 分钟？")])
