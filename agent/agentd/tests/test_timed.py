"""The one list of later things as its store keeps it: when each comes next, and what a time that passed leaves."""
import calendar
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.reminder_offer import offer  # noqa: E402
from infra.store import open_store  # noqa: E402
from personal.timed import Timed, next_at  # noqa: E402
from support import zone  # noqa: E402

EVERY_DAY = list(range(1, 8))


def utc(year, month, day, hour=0, minute=0):
    return calendar.timegm((year, month, day, hour, minute, 0))


def at(day, hour, month=11, minute=0):
    return time.mktime((2026, month, day, hour, minute, 0, 0, 0, -1))


class ReminderOfferTest(unittest.TestCase):
    def test_a_title_with_a_time_word_is_still_offered_in_chinese(self):
        label, reply = offer("明晚的汇报", "zh-Hans")
        self.assertIn("9 点提醒我", label)
        self.assertIn("「明晚的汇报」", reply)


class TimedTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = open_store(Path(tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.now = at(5, 12)  # a Thursday
        self.timed = self.start()

    def start(self):
        return Timed(self.db, clock=lambda: self.now)

    def work(self, text="日报", **time_):
        return self.timed.add(text, does="work", instruction="总结", **time_)

    def test_a_reminder_can_repeat_on_chosen_weekdays(self):
        item = self.timed.add("浇花", clock="09:00", days=[1, 4])
        self.assertEqual(item["at"], at(9, 9))  # this Thursday's 9:00 is over
        for day in (12, 16):
            self.now = item["at"]
            [due] = self.timed.due()[0]
            self.timed.told(due)
            item = self.timed.get(item["id"])
            self.assertEqual((item["state"], item["at"], item["revision"]), ("on", at(day, 9), due["revision"] + 1))

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_skipped_or_repeated_wall_time_comes_once_at_the_earlier_or_shifted_minute(self):
        with zone('America/New_York'):
            # 01:30 comes twice on Nov 1: the first (EDT) one counts, the second is no other.
            first = next_at('01:30', EVERY_DAY, utc(2026, 11, 1, 4))
            self.assertEqual(first, utc(2026, 11, 1, 5, 30))
            self.assertEqual(next_at('01:30', EVERY_DAY, first), utc(2026, 11, 2, 6, 30))
            # 02:30 does not exist on Mar 8 (02:00 jumps to 03:00): 03:30 EDT.
            self.assertEqual(next_at('02:30', EVERY_DAY, utc(2026, 3, 8, 5)), utc(2026, 3, 8, 7, 30))
            self.assertEqual(next_at('09:00', EVERY_DAY, utc(2026, 10, 31, 14)), utc(2026, 11, 1, 14))

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_repeating_entry_keeps_its_wall_time_in_a_new_time_zone(self):
        for restart in (False, True):
            with self.subTest(restart=restart):
                with zone("Asia/Shanghai"):
                    self.now = at(5, 12)
                    self.timed = self.start()
                    daily, weekdays = self.timed.add("吃药", clock="09:00")["id"], self.work(clock="09:00", days=[1, 2, 3, 4, 5])["id"]
                    snoozed, once = self.timed.add("喝水", clock="09:00")["id"], self.timed.add("登机", at=at(6, 9))
                    self.timed.snooze(snoozed, self.now + 600)
                    self.timed.next_due()
                    chosen = lambda *idents: [self.timed.get(ident)["at"] for ident in idents]  # noqa: E731
                with zone("America/New_York"):  # the evening of the 4th
                    if restart:
                        self.timed = self.start()
                    self.assertEqual(self.timed.next_due(), self.now + 600)
                    self.assertEqual(chosen(daily, weekdays, snoozed, once["id"]), [at(5, 9)] * 2 + [self.now + 600, once["at"]])
                    self.now = at(5, 8)
                with zone("Asia/Shanghai"):
                    self.timed.next_due()
                    self.assertEqual(chosen(daily, weekdays), [at(6, 9)] * 2)
                for item in self.timed.list():
                    self.timed.delete(item["id"])

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_moving_west_does_not_repeat_a_local_date_already_run(self):
        for restart in (False, True):
            with self.subTest(restart=restart), zone("Asia/Shanghai"):
                self.now = at(5, 8)
                daily = self.timed.add("吃药", clock="09:00")
                weekly = self.work(clock="09:00", days=[4])
                self.now = self.timed.next_due()
                [due], _, [work] = self.timed.due()
                self.timed.told(due)
                with self.db:
                    self.timed.ran(work, "job", ahead=False)
                with zone("America/New_York"):  # still Wednesday here
                    if restart:
                        self.timed = self.start()
                    self.timed.next_due()
                    self.now = at(5, 9)
                    self.assertEqual(self.timed.due(), ([], [], []))
                    self.assertEqual(self.timed.get(daily["id"])["at"], at(6, 9))
                    self.assertEqual(self.timed.get(weekly["id"])["at"], at(12, 9))
            for item in self.timed.list():
                self.timed.delete(item["id"])

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_time_that_passed_in_another_time_zone_waits_for_its_clock_time_here(self):
        with zone("America/New_York"):
            self.now = utc(2026, 3, 8, 5)
            daily, skipped = self.work(clock="09:00")["id"], self.work(clock="02:30")["id"]
            self.now = at(8, 9, month=3, minute=1)
            self.timed = self.start()
            self.timed.next_due()
            self.assertEqual([item["id"] for item in self.timed.due()[2]], [skipped, daily])  # late here, not elsewhere
        with zone("America/Los_Angeles"):
            self.timed = self.start()
            self.timed.next_due()
            self.assertEqual(self.timed.due()[2], [])
            self.assertEqual(self.timed.get(daily)["at"], at(8, 9, month=3))

    def test_work_up_to_six_hours_late_runs_and_later_is_marked_not_done_with_its_next_time(self):
        item = self.work(clock="18:30")
        self.now = item["at"] + 6 * 3600
        self.assertEqual([found["id"] for found in self.start().due()[2]], [item["id"]])
        self.now += 1
        self.assertEqual(self.start().due(), ([], [], []))
        kept = self.timed.get(item["id"])
        self.assertEqual((kept["last_error"], kept["state"], kept["at"], kept["last_run_at"]), ("missed", "on", item["at"] + 86400, None))

    def test_a_missed_time_does_not_take_the_next_one_that_is_minutes_old_with_it(self):
        self.now = at(5, 12)
        tell, work = self.timed.add("吃药", clock="09:00", days=EVERY_DAY), self.work(clock="09:00", days=EVERY_DAY)
        self.now = at(7, 9, minute=4)
        timed = self.start()
        self.assertEqual([item["id"] for item in timed.due()[1]], [tell["id"]])
        self.assertEqual([[item["id"] for item in found] for found in timed.due()], [[tell["id"]], [], [work["id"]]])

    def test_what_waits_for_a_session_comes_due_only_for_the_one_it_names(self):
        def waits(text, **event):
            return self.timed.add(text, event={"kind": "session_done", **event})["id"]
        codex, anyone = waits("提交", agent="codex"), waits("看看")
        one, place = waits("合并", agent="claude", session_id="B"), waits("收尾", project="Endfield")
        dispatched = self.work("检查", event={"kind": "session_done", "project": "Endfield", "every": True})["id"]
        for agent, session_id, project, sent, found in (
                ("claude", "A", None, False, {anyone}), ("codex", "B", "/work/field", False, {codex}),
                ("claude", "B", None, False, {one}), ("claude", "C", "/work/Endfield", False, {place}),
                ("claude", "D", "/work/Endfield", True, {dispatched})):
            before = {item["id"] for item in self.timed.list() if item["at"] is not None}
            self.timed.happened("session_done", agent=agent, session_id=session_id, project=project, dispatched=sent)
            self.assertEqual({item["id"] for item in self.timed.list() if item["at"] is not None} - before, found, session_id)

    def test_a_new_clock_time_keeps_the_weekdays_and_new_weekdays_the_clock_time(self):
        for item in (self.timed.add("站会", clock="09:00", days=[1, 4]), self.work(clock="09:00", days=[1, 4])):
            moved = self.timed.update(item["id"], {"clock": "10:00"})
            self.assertEqual((moved["clock"], moved["days"], moved["at"]), ("10:00", [1, 4], at(9, 10)))
            moved = self.timed.update(item["id"], {"days": [2]})
            self.assertEqual((moved["clock"], moved["days"], moved["at"]), ("10:00", [2], at(10, 10)))

    def test_new_words_sent_with_the_same_clock_time_keep_a_snoozed_time(self):
        item = self.timed.add("喝水", clock="14:30")
        self.timed.snooze(item["id"], self.now + 600)
        kept = self.timed.update(item["id"], {"text": "喝茶", "clock": "14:30", "days": item["days"]})
        self.assertEqual((kept["text"], kept["at"], kept["snoozed"]), ("喝茶", self.now + 600, True))

    def test_a_paused_entry_does_not_come_due_and_goes_on_from_its_next_time(self):
        item = self.timed.add("吃药", clock="18:30")
        self.timed.update(item["id"], {"state": "off"})
        self.now = at(7, 12)
        self.assertEqual(self.timed.due(), ([], [], []))
        self.assertEqual(self.timed.update(item["id"], {"state": "on"})["at"], at(7, 18, minute=30))

    def test_work_paused_while_it_is_being_started_stays_paused_when_the_start_fails(self):
        self.work(clock="18:30")
        self.now = at(5, 18, minute=30)
        (item,) = self.timed.due()[2]
        self.timed.update(item["id"], {"state": "off"})
        self.timed.failed(item, "busy", ahead=False, halt=False)
        self.assertEqual(self.timed.get(item["id"])["state"], "off")
