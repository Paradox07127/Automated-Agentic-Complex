"""Work-memory L3: day and week summaries by one model call each, and their readers: the chat's work-memory block,
the evening report and knowledge_search."""
import datetime
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from observation.blacklist import Blacklist
from personal.worklog import WorkLog
from support import deny_blacklist
import test_worklog_l2
from test_worklog_l2 import Client, card, summary

MIN = 60
HOUR = 3600
DAY = "2026-11-04"  # a Wednesday
T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()


def reply(headline="修 HostLink 断线，换了 agentd 端口", projects=None, open_loops=("真机复测",)):
    return {"headline": headline,
            "projects": projects if projects is not None else [
                {"project": "Endfield", "summary": "HostLink 加了重连，端口换好了"}],
            "open_loops": list(open_loops)}


class WorkLogL3Test(test_worklog_l2.WorkLogCase):
    def setUp(self):
        super().setUp()
        self.task = self.log.upsert_task(card("修 HostLink 断线"))

    def l1(self, key, start, title, status="ongoing", requires=("agent_sessions",), assigned=True):
        ident = self.log.add_segment("agent_session", key, start, start + 10 * MIN, input_sha256="h",
                                     requires=list(requires), sources=["obs-1"], agent="claude",
                                     project="Endfield", cwd="/w")
        self.log.complete_segment(ident, summary(title, status))
        if assigned:
            self.log.assign(ident, self.task)
        return ident

    def tick(self, *replies):
        """A tick whose task round is not due, so every call it makes is an L3 one."""
        self.service.tasks_at, self.service.tasks_asked = self.now, {s["id"] for s in self.log.pending_sessions()}
        self.service.deep = Client(replies)
        self.service.tick(self.now)
        return self.service.deep

    def test_a_summary_the_lists_hide_is_neither_redone_nor_refreshed_and_comes_back_as_it_was(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.log.blacklist = lists
        yesterday, monday = "2026-11-03", "2026-10-26"
        other = self.log.upsert_task(card("看 Secret 的文档"))
        days = {}
        for date, at in ((yesterday, T0 - 24 * HOUR), (DAY, T0)):
            shown = [self.l1(f"{date}-{i}", at - (5 - i) * HOUR, "修 HostLink 断线") for i in range(3)]
            secret = self.log.add_segment("agent_session", f"{date}-secret", at - HOUR, at - 50 * MIN, input_sha256="h",
                                          requires=["agent_sessions"], sources=["obs-1"], agent="Secret")
            self.log.complete_segment(secret, summary("看文档"))
            self.log.assign(secret, other)
            self.log.put_day("day", date, {"timezone": "UTC", "headline": f"{date} 原来的总结", "body": reply(),
                                           "inject": "", "partial": True, "sources": [shown[0], secret],
                                           "requires": []})
            days[date] = self.log.day(date)
        self.log.put_day("week", monday, {"timezone": "UTC", "headline": "上周原来的总结", "body": reply(),
                                          "inject": "", "partial": False, "sources": [f"aster-day-{yesterday}"],
                                          "requires": []})
        lists.add("app_names", "secret")
        self.assertEqual([self.log.day(date) for date in (yesterday, DAY)], [None, None])
        self.now += 3 * HOUR
        self.assertEqual(self.service._days_due(self.now), [])
        self.service.deep = Client([reply(headline="新的总结")] * 2)
        self.assertEqual([self.service.summarize_day(DAY, True), self.service.summarize_day(yesterday)],
                         ["skipped"] * 2)
        self.assertEqual(self.service.deep.calls, [])
        self.assertEqual(self.tick(reply(headline="新的总结")).calls, [])
        self.assertEqual(self.db.execute("SELECT headline FROM day_summaries ORDER BY id").fetchall(),
                         [(f"{yesterday} 原来的总结",), (f"{DAY} 原来的总结",), ("上周原来的总结",)])
        lists.remove("app_names", "secret")
        self.assertEqual([self.log.day(date) for date in (yesterday, DAY)], [days[yesterday], days[DAY]])


    def test_missed_days_are_summarized_later_and_the_week_once_it_is_over_and_its_days_are_done(self):
        def due(day, hour):
            return self.service._days_due(datetime.datetime(2026, 12, day, hour).timestamp())

        def at(day, hour):
            return datetime.datetime(2026, 12, day, hour).timestamp()

        def written(date):
            self.log.put_day("day", date, {"timezone": "UTC", "headline": date, "body": reply(), "inject": "",
                                           "partial": False, "sources": [], "requires": []})
        self.log.put_day("week", "2026-11-23", {"timezone": "UTC", "headline": "h", "body": reply(), "inject": "",
                                                "partial": False, "sources": [], "requires": []})
        self.l1("fri", at(4, 10), "修 HostLink 断线")  # a Friday
        self.assertEqual(due(4, 23), [])
        self.assertEqual(due(5, 3), [])
        self.assertEqual(due(6, 12), [("day", "2026-12-04", False)])
        self.l1("sun", at(6, 15), "真机复测")
        self.assertEqual(due(7, 12), [("day", "2026-12-04", False), ("day", "2026-12-06", False)])
        written("2026-12-04")
        self.assertEqual(due(7, 3), [])
        self.assertEqual(due(7, 12), [("day", "2026-12-06", False)])
        written("2026-12-06")
        self.assertEqual(due(7, 3), [])
        self.assertEqual(due(7, 12), [("week", "2026-11-30", False)])

    def test_a_day_that_keeps_failing_does_not_hold_back_the_week(self):
        self.log.put_day("day", "2026-12-04", {"timezone": "UTC", "headline": "h", "body": reply(), "inject": "",
                                               "partial": False, "sources": [], "requires": []})
        self.l1("sun", datetime.datetime(2026, 12, 6, 15).timestamp(), "真机复测")
        self.now = datetime.datetime(2026, 12, 7, 12).timestamp()
        for _ in range(3):
            self.service.deep = Client([{}])
            self.service.summarize_due(self.now)
            self.now += HOUR
        self.service.deep = Client([reply()])
        self.service.summarize_due(self.now)
        self.assertIsNotNone(self.log.day("2026-11-30", "week"))


class ServerFixture(unittest.TestCase):
    """An AgentdServer with its character agent and an empty work memory."""
    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c, self.db = self.fixture.server, self.fixture.c, self.fixture.db
        self.work = self.server.worklog = WorkLog(self.db, lambda: self.server.character)


class ChatInjectionTest(ServerFixture):
    def setUp(self):
        super().setUp()
        from test_character_agent_runtime import FakeSession, chat
        self.sessions = []

        def factory(definitions):
            session = FakeSession(chat)
            self.sessions.append(session)
            return session
        self.c.engine.session_factory_override = factory
        today = datetime.date.today().isoformat()
        self.work.put_day("day", today, {"timezone": "UTC", "headline": "修 HostLink", "body": reply(),
                                         "inject": "今天在修 HostLink 断线", "partial": True, "sources": [],
                                         "requires": []})
        for i in range(12):
            self.work.upsert_task(card(f"任务{i:02d}" + "很长的标题" * 30, progress="进展" * 40,
                                       last_at=datetime.datetime.now().timestamp() - i))

    def prompt(self, text, remember=True, **options):
        answer = self.c.prepare('turn-' + text, text, threading.Event(), self.server.turn_generation, 'text',
                                {'remember': remember, 'history': -1}, **options)
        self.assertIsNone(answer.error)
        return self.sessions[-1].calls[-1]['prompt']

    def test_a_temporary_or_side_turn_gets_no_work_memory(self):
        self.assertNotIn('Work memory (', self.prompt('临时问一下', remember=False))
        self.assertNotIn('Work memory (', self.prompt('旁边问一下', side=True))


if __name__ == "__main__":
    unittest.main()
