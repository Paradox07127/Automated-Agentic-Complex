from datetime import datetime
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from character_agent.services.reminders import ReminderTurn  # noqa: E402
from personal.commitments import Commitments, parse_reminder  # noqa: E402
from infra.store import open_store  # noqa: E402


def local(day, hour, minute=0):
    """Unix seconds of 2026-10-<day> hour:minute in the local time zone."""
    return time.mktime((2026, 10, day, hour, minute, 0, 0, 0, -1))


class ParseReminderTest(unittest.TestCase):
    def setUp(self):
        self.now = local(23, 10)

    def test_a_quoted_name_sets_neither_the_repeat_nor_the_time(self):
        # The desktop drop card quotes the file name: 「…」 is what to look at, not when.
        self.assertEqual(parse_reminder("提醒我半小时后看「每天计划.md」", self.now), (self.now + 1800, "看「每天计划.md」", None))
        self.assertEqual(parse_reminder("提醒我半小时后看「2小时后备份.md」", self.now), (self.now + 1800, "看「2小时后备份.md」", None))
        self.assertEqual(parse_reminder("提醒我明天9点看「工作日3点.md」", self.now), (local(24, 9), "看「工作日3点.md」", None))
        self.assertIsNone(parse_reminder("提醒我看「半小时后.md」", self.now))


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
            ("提醒我大后天上午十点复查", (self.at(12, 10), "复查", None)),
            ("提醒我周三上午十点开会", (self.at(11, 10), "开会", None)),
            ("提醒我明天上午十点开会", (self.at(10, 10), "开会", None)),
            ("提醒我 10 分钟后喝水", (self.at(9, 15, 10), "喝水", None)),
            ("提醒我下午三点半开会", (self.at(9, 15, 30), "开会", None)),
            ("提醒我两小时后交周报", (self.at(9, 17), "交周报", None)),
            ("提醒我每天九点站会", (self.at(10, 9), "站会", "daily")),
            ("提醒我今晚九点打电话", (self.at(9, 21), "打电话", None)),
            ("提醒我一个半小时后开会", (self.at(9, 16, 30), "开会", None)),
            ("提醒我两个半小时后开会", (self.at(9, 17, 30), "开会", None)),
            ("提醒我明早八点出门", (self.at(10, 8), "出门", None)),
            ("提醒我明晚八点看电影", (self.at(10, 20), "看电影", None)),
            ("提醒我这周五下午三点开会", (self.at(13, 15), "开会", None)),
            ("提醒我本周五开会", (self.at(13), "开会", None)),
            ("提醒我中午十二点吃饭", (self.at(10, 12), "吃饭", None)),
            ("提醒我凌晨两点收衣服", (self.at(10, 2), "收衣服", None)),
            ("提醒我月底前续费", None),
            ("提醒我晚点看一下这个", None),
            ("提醒我一会儿吃药", None),
            ("提醒我喝水", None),
            ("提醒我11月20日交材料", None),
            ("提醒我20号交材料", None),
            ("提醒我周末打扫", None),
            ("提醒我下个月续保", None),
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

    def test_complete_replays_its_receipt_and_checks_the_revision(self):
        item = self.commitments.add("喝水", 1600.0)
        with self.assertRaisesRegex(ValueError, "commitment_changed"):
            self.commitments.complete(item["id"], expected_revision=2, request_key="stale")
        done = self.commitments.complete(item["id"], expected_revision=1, request_key="done")
        self.assertEqual((done["state"], done["revision"]), ("fulfilled", 2))
        self.assertEqual(self.commitments.complete(item["id"], expected_revision=1, request_key="done"), done)
        with self.assertRaisesRegex(ValueError, "commitment_changed"):
            self.commitments.complete(item["id"], expected_revision=1, request_key="other")

    def test_weekday_reminder_skips_weekend(self):
        friday = time.mktime((2026, 10, 23, 9, 0, 0, 0, 0, -1))
        item = self.commitments.add("打卡", friday, repeat="weekdays")
        self.assertEqual(item["repeat"], "weekdays")
        self.now = friday
        [triggered] = self.commitments.due()
        done = self.commitments.fulfill(item["id"], None)
        self.assertEqual((done["state"], done["due_at"], done["revision"]),
                         ("armed", time.mktime((2026, 10, 26, 9, 0, 0, 0, 0, -1)), triggered["revision"] + 1))

    def test_weekday_reminder_from_the_tool_starts_on_a_weekday(self):
        self.now = local(24, 10)  # Saturday
        server = SimpleNamespace(commitments=self.commitments, feed=Mock())
        turn = ReminderTurn(SimpleNamespace(server=server), "run")
        turn.open(lambda: True)
        sunday = datetime.fromtimestamp(local(25, 9)).astimezone().isoformat()
        made = turn.call("reminder_create", {"text": "打卡", "due_at": sunday, "repeat": "weekdays"})
        self.assertEqual(made["reminder"]["due_at"], local(26, 9), made)
        moved = turn.call("reminder_update", {"reminder_id": made["reminder"]["id"], "expected_revision": 1,
                                              "action": "reschedule", "due_at": sunday})
        self.assertEqual(moved["reminder"]["due_at"], local(26, 9), moved)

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

    def test_restart_keeps_armed_items_and_misses_late_and_undelivered_ones(self):
        soon = self.commitments.add("开会", 1200.0)
        late = self.commitments.add("吃药", 1100.0)
        cut = self.commitments.add("喝水", 900.0)
        self.assertEqual([c["id"] for c in self.commitments.due()], [cut["id"]])
        self.db.close()
        self.db = open_store(self.path)
        self.now = 1800.0
        restarted = Commitments(self.db, clock=lambda: self.now)
        self.assertEqual({c["id"]: c["state"] for c in restarted.list()},
                         {soon["id"]: "armed", late["id"]: "armed", cut["id"]: "triggered"})
        missed = restarted.recover()
        self.assertEqual(sorted(c["id"] for c in missed), sorted((late["id"], cut["id"])))
        self.assertEqual({c["id"]: c["state"] for c in restarted.list()},
                         {soon["id"]: "armed", late["id"]: "missed", cut["id"]: "missed"})
        self.assertEqual([c["id"] for c in restarted.list(states=("armed",))], [soon["id"]])
        self.assertEqual(restarted.recover(), [])

    def test_recover_rearms_a_repeating_reminder_and_reports_the_missed_time(self):
        item = self.commitments.add("吃药", local(24, 8), repeat="daily")
        self.now = local(24, 20)
        [missed] = Commitments(self.db, clock=lambda: self.now).recover()
        self.assertEqual((missed["id"], missed["due_at"]), (item["id"], local(24, 8)))
        [again] = self.commitments.list()
        self.assertEqual((again["state"], again["due_at"]), ("armed", local(25, 8)))

    def test_a_cancelled_item_is_never_due_nor_missed(self):
        item = self.commitments.add("喝水", 1600.0)
        self.commitments.cancel(item["id"])
        self.now = 5000.0
        self.assertEqual(self.commitments.due(), [])
        self.assertEqual(self.commitments.recover(), [])
        self.assertEqual([c["state"] for c in self.commitments.list()], ["cancelled"])


if __name__ == "__main__":
    unittest.main()
