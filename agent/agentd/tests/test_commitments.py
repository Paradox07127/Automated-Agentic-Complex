from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character.reminder_offer import offer  # noqa: E402
from personal.commitments import Commitments  # noqa: E402
from infra.store import open_store  # noqa: E402
from support import zone  # noqa: E402


class ReminderOfferTest(unittest.TestCase):
    def test_a_title_with_a_time_word_is_still_offered_in_chinese(self):
        for title, daily in (("明晚的汇报", True), ("整理工作日报", False)):
            with self.subTest(title=title):
                label, reply = offer(title, "", daily=daily, language="zh-Hans")
                self.assertIn("9 点提醒我", label)
                self.assertIn(f"「{title}」", reply)


class CommitmentsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "agentd.sqlite"
        self.db = open_store(self.path)
        self.now = 1000.0
        self.commitments = Commitments(self.db, clock=lambda: self.now)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def test_weekday_reminder_skips_weekend(self):
        friday = time.mktime((2026, 10, 23, 9, 0, 0, 0, 0, -1))
        item = self.commitments.add("打卡", friday, repeat="weekdays")
        self.assertEqual(item["repeat"], "weekdays")
        self.now = friday
        [triggered] = self.commitments.due()
        done = self.commitments.fulfill(item["id"], None)
        self.assertEqual((done["state"], done["due_at"], done["revision"]),
                         ("armed", time.mktime((2026, 10, 26, 9, 0, 0, 0, 0, -1)), triggered["revision"] + 1))

    def test_trigger_for_codex_ignores_claude_done(self):
        codex = self.commitments.add("提交", None, trigger={"kind": "session_done", "agent": "codex"})
        anyone = self.commitments.add("看看", None, trigger={"kind": "session_done", "agent": None})
        one = self.commitments.add("合并", None, trigger={"kind": "session_done", "agent": "claude", "session_id": "B"})
        self.assertEqual([c["id"] for c in self.commitments.fire("session_done", {"agent": "claude", "session_id": "A"})],
                         [anyone["id"]])
        self.assertEqual([c["id"] for c in self.commitments.fire("session_done", {"agent": "codex", "session_id": "B"})],
                         [codex["id"]])
        self.assertEqual([c["id"] for c in self.commitments.fire("session_done", {"agent": "claude", "session_id": "B"})],
                         [one["id"]])

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_repeating_reminder_keeps_its_wall_time_in_a_new_time_zone(self):
        def at(day, hour, month=11):
            return time.mktime((2026, month, day, hour, 0, 0, 0, 0, -1))
        for restart in (False, True):
            with self.subTest(restart=restart):
                with zone("Asia/Shanghai"):
                    self.now = at(5, 12)
                    store = Commitments(self.db, clock=lambda: self.now)
                    daily = store.add("吃药", at(6, 9), repeat="daily")["id"]
                    weekdays = store.add("站会", at(6, 9), repeat="weekdays")["id"]
                    snoozed = store.add("喝水", at(6, 9), repeat="daily")["id"]
                    store.snooze(snoozed, self.now + 600, once=True)
                    once = store.add("登机", at(6, 9))
                    store.next_due()
                with zone("America/New_York"):
                    if restart:
                        store = Commitments(self.db, clock=lambda: self.now)
                        store.miss_late(restarted=True)
                    self.assertEqual(store.next_due(), self.now + 600)
                    items = {i["id"]: i for i in store.list()}
                    self.assertEqual([items[i]["due_at"] for i in (daily, weekdays)], [at(6, 9)] * 2)
                    self.assertEqual((items[snoozed]["due_at"], items[snoozed]["series_at"]), (self.now + 600, at(6, 9)))
                    self.assertEqual(items[once["id"]]["due_at"], once["due_at"])
                with zone("Asia/Shanghai"):  # 09:00 on the 6th is over there: the next one is the 7th's, a Saturday
                    with zone("America/New_York"):
                        self.now = at(5, 21)
                    store.next_due()
                    items = {i["id"]: i for i in store.list()}
                    self.assertEqual([items[i]["due_at"] for i in (daily, weekdays)], [at(7, 9), at(9, 9)])
                for item in store.list():
                    store.delete(item["id"])

    @unittest.skipIf(sys.platform == "win32", "the test needs time.tzset")
    def test_a_repeating_reminder_keeps_its_wall_time_over_a_clock_change(self):
        def at(day, hour, month=11):
            return time.mktime((2026, month, day, hour, 0, 0, 0, 0, -1))
        with zone("America/New_York"):
            self.now = at(31, 12, month=10)
            item = self.commitments.add("吃药", at(1, 9), repeat="daily")
            for day in (1, 2):
                self.now = self.commitments.next_due()
                self.assertEqual(self.now, at(day, 9))
                self.commitments.due()
                self.commitments.fulfill(item["id"], None)


if __name__ == "__main__":
    unittest.main()
