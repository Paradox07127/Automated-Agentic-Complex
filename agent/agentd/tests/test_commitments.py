from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.commitments import Commitments, parse_reminder  # noqa: E402
from infra.store import open_store  # noqa: E402


class CalendarReminderTest(unittest.TestCase):
    def setUp(self):
        self.now = self.at(9, 15)

    def at(self, day, hour=9, minute=0):
        return time.mktime((2026, 11, day, hour, minute, 0, 0, 0, -1))

    def test_reminder_time_table(self):
        samples = (
            ("提醒我周五下午三点给王工回邮件", (self.at(13, 15), "给王工回邮件", None)),
            ("提醒我后天早上八点半出门", (self.at(11, 8, 30), "出门", None)),
            ("提醒我下周一交报告", (self.at(16), "交报告", None)),
            ("提醒我 3pm 开会", (self.at(10, 15), "开会", None)),
            ("提醒我 10 分钟后喝水", (self.at(9, 15, 10), "喝水", None)),
            ("提醒我两小时后交周报", (self.at(9, 17), "交周报", None)),
            ("提醒我每天九点站会", (self.at(10, 9), "站会", "daily")),
            ("提醒我今晚九点打电话", (self.at(9, 21), "打电话", None)),
            ("提醒我一个半小时后开会", (self.at(9, 16, 30), "开会", None)),
            ("提醒我明晚八点看电影", (self.at(10, 20), "看电影", None)),
            ("提醒我中午十二点吃饭", (self.at(10, 12), "吃饭", None)),
            ("提醒我凌晨两点收衣服", (self.at(10, 2), "收衣服", None)),
            # A quoted file name is what to look at, not when.
            ("提醒我半小时后看「每天计划.md」", (self.at(9, 15, 30), "看「每天计划.md」", None)),
            ("提醒我明天9点看「工作日3点.md」", (self.at(10, 9), "看「工作日3点.md」", None)),
            ("提醒我看「半小时后.md」", None),
            ("提醒我月底前续费", None),
            ("提醒我喝水", None),
            ("提醒我11月20日交材料", None),
            ("提醒我下周跟进报价", None),
        )
        for text, expected in samples:
            with self.subTest(text=text):
                self.assertEqual(parse_reminder(text, self.now), expected)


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



if __name__ == "__main__":
    unittest.main()
