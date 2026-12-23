"""Work-memory L3: day and week summaries by one model call each, and their readers: the chat's work-memory block,
the evening report and knowledge_search."""
import datetime
import json
from pathlib import Path
import sys
import threading
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from observation.blacklist import Blacklist
from personal.worklog import WorkLog
from observation.timeline import Timeline
from sessions.tasks import TaskLedger
from support import add_episode, deny_blacklist, wait_for
import worklog_case
from worklog_case import Client, summary

MIN = 60
HOUR = 3600
DAY = "2026-11-04"  # a Wednesday
T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()


def reply(headline="修 HostLink 断线，换了 agentd 端口", projects=None, open_loops=("真机复测",)):
    return {"headline": headline,
            "projects": projects if projects is not None else [
                {"project": "Endfield", "summary": "HostLink 加了重连，端口换好了"}],
            "open_loops": list(open_loops)}


class WorkLogL3Test(worklog_case.WorkLogCase):
    def l1(self, key, start, title, status="ongoing", requires=("agent_sessions",)):
        ident = self.log.add_segment("agent_session", key, start, start + 10 * MIN, input_sha256="h",
                                     requires=list(requires), sources=["obs-1"], agent="claude",
                                     project="Endfield", cwd="/w")
        self.log.complete_segment(ident, summary(title, status))
        return ident

    def tick(self, *replies):
        self.service.deep = Client(replies)
        self.service.tick(self.now)
        return self.service.deep

    def test_a_summary_the_lists_hide_is_neither_redone_nor_refreshed_and_comes_back_as_it_was(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.log.blacklist = lists
        yesterday, monday = "2026-11-03", "2026-10-26"
        days = {}
        for date, at in ((yesterday, T0 - 24 * HOUR), (DAY, T0)):
            shown = [self.l1(f"{date}-{i}", at - (5 - i) * HOUR, "修 HostLink 断线") for i in range(3)]
            secret = self.log.add_segment("agent_session", f"{date}-secret", at - HOUR, at - 50 * MIN, input_sha256="h",
                                          requires=["agent_sessions"], sources=["obs-1"], agent="Secret")
            self.log.complete_segment(secret, summary("看文档"))
            self.log.put_day("day", date, {"headline": f"{date} 原来的总结", "body": reply(),
                                           "inject": "", "partial": True, "sources": [shown[0], secret],
                                           "requires": []})
            days[date] = self.log.day(date)
        self.log.put_day("week", monday, {"headline": "上周原来的总结", "body": reply(),
                                          "inject": "", "partial": False, "sources": [f"aster-day-{yesterday}"],
                                          "requires": []})
        lists.add("app_names", "secret")
        self.assertEqual([self.log.day(date) for date in (yesterday, DAY)], [None, None])
        self.now += 3 * HOUR
        self.assertEqual(self.service._days_due(self.now), [])
        self.assertEqual(self.service.request("day", yesterday)["state"], "disabled")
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
            self.log.put_day("day", date, {"headline": date, "body": reply(), "inject": "",
                                           "partial": False, "sources": [], "requires": []})
        self.log.put_day("week", "2026-11-23", {"headline": "h", "body": reply(), "inject": "",
                                                "partial": False, "sources": [], "requires": []})
        self.l1("fri", at(4, 10), "修 HostLink 断线")  # a Friday
        self.assertEqual(due(4, 23), [])
        self.assertEqual(due(5, 3), [])
        self.assertEqual(due(6, 3), [("day", "2026-12-04", False)])  # held back all of the day it was due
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
        self.log.put_day("day", "2026-12-04", {"headline": "h", "body": reply(), "inject": "",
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

    def seen(self, at, text, app="Safari"):
        """A ten-minute summary of what app showed at at."""
        if self.server.timeline is None:
            self.lists = self.log.blacklist = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
            self.server.timeline = Timeline(Path(self.tmp.name) / "timeline.sqlite", self.lists, clock=lambda: self.now)
            self.addCleanup(self.server.timeline.close)
        self.server.timeline.ingest([{**dict.fromkeys(("pid", "window_id", "url_host", "target", "keys", "text")),
                                      "ts": at, "kind": "screen_text", "app": app, "bundle_id": "x." + app,
                                      "window_title": "网页", "tree": {"mode": "screen_text", "text": text}}])
        self.assertTrue(self.server.timeline.add_summary(int(at // 600 * 600), text, self.server.timeline.revision))

    def write(self, *replies):
        self.service.deep = Client(replies)
        self.service.tick(self.now)
        return [call["messages"][0]["content"] for call in self.service.deep.calls]

    def reports(self):
        return [(r["period"], r["date"], r["headline"]) for r in self.service.reports()[0]]

    def test_a_day_without_coding_gets_its_report_from_what_was_seen_and_said_also_while_memory_is_paused(self):
        self.seen(T0, "查了三家民宿，订了海边那家")
        add_episode(self.server.episodes, T0 + HOUR, T0 + 2 * HOUR, "周末去海边", "说好周六早上出发", run_id="r1")
        self.now, self.paused, self.hidden = T0 + 24 * HOUR, True, True
        self.assertEqual(self.write(reply()), [])
        self.hidden = False
        [asked] = self.write({**reply("订了海边的民宿"), "suggestions": ["查周六的车票"]})
        self.assertIn("订了海边那家", asked)
        self.assertIn("说好周六早上出发", asked)
        [report], attempts = self.service.reports()
        self.assertEqual((report["id"], report["headline"], report["suggestions"], attempts),
                         (f"daily-{DAY}", "订了海边的民宿", ["查周六的车票"], []))
        self.assertEqual(self.write(reply()), [])

    def test_her_own_background_work_of_the_day_is_in_the_report(self):
        ledger = self.server.tasks = TaskLedger(self.db, lock=self.lock, clock=lambda: T0)
        for task_id, title, owner in (("character-r1", "整理三家民宿的价格", "aster"), ("character-r2", "别的角色的事", "birch")):
            ledger.create(task_id, "character", "/w", title, "workspace_write")
            self.runs[task_id.removeprefix("character-")] = {"character_id": owner}
        self.now = T0 + 24 * HOUR
        [asked] = self.write(reply("看了民宿"))
        self.assertIn("整理三家民宿的价格", asked)
        self.assertNotIn("别的角色的事", asked)
        self.log.forget_days({"task-role-character-r1"}.__contains__)
        self.assertEqual(self.reports(), [])

    def test_a_report_goes_with_a_deleted_source_and_stays_when_one_only_changes(self):
        self.seen(T0, "写周报")
        self.seen(T0 + 20 * MIN, "看私人网页", app="Secret")
        chat = add_episode(self.server.episodes, T0 + HOUR, T0 + 2 * HOUR, "周报", "周报交了", run_id="r1")
        self.now = T0 + 24 * HOUR
        for take in (lambda: self.log.forget_days(f"episode:{chat}".__eq__),
                     lambda: self.log.delete_permissions({"window_text"}),
                     lambda: self.log.delete_matching(lambda window: window["app"] == "Secret")):
            self.write(reply("交了周报"))
            self.db.execute("UPDATE episodes SET description='改过的描述' WHERE id=?", (chat,))
            self.assertEqual(self.reports(), [("daily", DAY, "交了周报")])
            take()
            self.assertEqual(self.reports(), [])
        self.write(reply("交了周报"))
        self.lists.add("app_names", "secret")
        self.assertEqual(self.reports(), [])
        self.lists.remove("app_names", "secret")
        self.assertEqual(self.reports(), [("daily", DAY, "交了周报")])

    def test_a_dismissed_report_stays_away_and_all_go_after_thirty_days(self):
        self.seen(T0, "写周报")
        self.now = T0 + 24 * HOUR
        self.write(reply("交了周报"))
        self.service.dismiss(DAY, "day")
        self.assertEqual((self.write(reply()), self.reports()), ([], []))
        self.assertEqual(self.service.request("day", DAY)["state"], "dismissed")
        self.log.put_day("day", "2026-11-03", {"headline": "前一天", "body": reply(), "inject": "", "partial": False,
                                               "sources": [], "requires": []})
        self.now += 29 * 24 * HOUR
        self.write()
        self.assertEqual(self.reports(), [("daily", "2026-11-03", "前一天")])
        self.now += 2 * 24 * HOUR
        self.write()
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM day_summaries").fetchone(), (0,))

    def test_the_page_lists_every_report_that_is_kept(self):
        days = [(datetime.date(2026, 11, 3) - datetime.timedelta(days=n)).isoformat() for n in range(29)]
        for date in days:
            self.log.put_day("day", date, {"headline": date, "body": reply(), "inject": "", "partial": False, "sources": [], "requires": []})
        self.assertEqual([date for _, date, _ in self.reports()], days)

    def test_a_refresh_of_today_reads_only_what_is_new_and_the_final_report_reads_the_whole_day(self):
        for n in range(3):
            self.seen(T0 + n * 10 * MIN, f"早上的事{n}")
        self.now = T0 + HOUR
        [first] = self.write(reply("早上写了周报"))
        self.assertIn("早上的事2", first)
        for n in range(3):
            self.seen(T0 + 3 * HOUR + n * 10 * MIN, f"下午的事{n}", app="Secret")
        self.now = T0 + 4 * HOUR
        [refreshed] = self.write(reply("周报交了"))
        self.assertIn("下午的事0", refreshed)
        self.assertIn("早上写了周报", refreshed)
        self.assertNotIn("早上的事", refreshed)
        self.assertEqual(self.log.day(DAY)["sources"], [f"tl-{int(T0) + s}" for s in (0, 600, 1200, 10800, 11400, 12000)])
        self.now = T0 + 24 * HOUR
        [final] = self.write(reply("周报交了，还订了票"))
        self.assertIn("早上的事0", final)
        self.assertIn("下午的事2", final)
        self.assertNotIn("早上写了周报", final)

    def test_a_character_gets_no_report_of_days_before_she_came(self):
        self.now = T0 - 6 * 24 * HOUR
        self.server.memory.character_came("aster")
        for n in range(4):
            self.seen(T0 - n * 24 * HOUR, "写周报")
        self.now = T0 + HOUR
        self.server.memory.character_came("birch")
        self.server.character = "birch"
        self.seen(T0 + 2 * HOUR, "看民宿")
        self.now = T0 + 24 * HOUR
        [asked] = self.write(reply("看了民宿"), reply(), reply(), reply())
        self.assertIn("看民宿", asked)
        self.assertNotIn("写周报", asked)
        self.assertEqual(self.reports(), [("daily", DAY, "看了民宿")])

    def test_reports_of_the_version_before_are_carried_over_with_what_their_sources_need(self):
        self.seen(T0, "写周报", app="Secret")
        self.log.put_day("day", "2026-11-02", {"headline": "已有的一份", "body": reply(), "inject": "", "partial": False,
                                               "sources": [], "requires": []})
        frame = ("obs-1", "aster", T0, "native_ax", "k", "r", 0, '["page_text"]', '{"app": "Mail", "window": "收件箱"}', "h", None)
        self.db.execute(f"INSERT INTO observation_frames VALUES ({', '.join('?' * len(frame))})", frame)
        self.db.execute("INSERT INTO observation_work_events VALUES ('work-1', 'aster', ?, 't', '{}', '[{\"id\": \"obs-1\", \"requires\": [\"page_text\"]}]', 'a')", (T0,))
        chat = add_episode(self.server.episodes, T0, T0 + HOUR, "周报", projects=[{"subject": "周报"}], requires=["typed_text"], titles=["草稿"], run_id="r")
        summary_, work, episode = (("timeline_summary", str(int(T0))), ("work_event", "work-1"), ("episode", str(chat)))
        body = json.dumps({"observed_details": [{"detail": "交了周报"}, {"detail": "回了邮件"}], "recurring_problems": [],
                           "next_steps": [{"action": "补附件", "reason": "对方在等"}], "unknowns": []})
        for period, date, state, sources in (("daily", DAY, "completed", [summary_, work, episode]), ("weekly", "2026-10-26", "completed", [episode]),
                                             ("daily", "2026-11-02", "completed", [episode]), ("daily", "2026-11-01", "completed", [("episode", "99")]),
                                             ("daily", "2026-10-31", "dismissed", [])):
            self.db.execute("INSERT INTO observation_briefs VALUES (?, 'aster', ?, ?, 'UTC', 0, 0, ?, ?, 1, ?, ?, 0)",
                            (date, period, date, T0, state, body, json.dumps([{"kind": kind, "id": ident} for kind, ident in sources])))
        self.log.carry_reports(self.server.timeline, self.server.episodes)
        self.assertEqual(self.reports(), [("daily", DAY, "交了周报"), ("daily", "2026-11-02", "已有的一份"), ("weekly", "2026-10-26", "交了周报")])
        self.assertEqual(self.log.day_state("2026-10-31"), "dismissed")
        row = self.log.day(DAY)
        self.assertEqual((row["requires"], row["generated_at"], row["body"]["projects"], row["body"]["suggestions"]),
                         (["page_text", "typed_text", "window_text"], T0, [{"project": "", "summary": "回了邮件"}], ["补附件: 对方在等"]))
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM observation_briefs").fetchone(), (0,))
        for field, value in (("app_names", "secret"), ("app_names", "mail"), ("title_patterns", "草稿")):
            self.lists.add(field, value)
            self.assertIsNone(self.log.day(DAY), value)
            self.lists.remove(field, value)
        self.assertIsNotNone(self.log.day(DAY))

    def test_a_failed_report_is_tried_again_after_ten_minutes_three_times_in_all(self):
        self.seen(T0, "写周报")
        self.now = T0 + 24 * HOUR
        asked = []
        for _ in range(40):
            asked += self.write({"headline": ""})
            self.now += MIN
        self.assertEqual(len(asked), 3)
        [failed] = self.service.reports()[1]
        self.assertEqual((failed["state"], failed["attempts"], failed["error_code"], failed["retry_at"]),
                         ("failed", 3, "invalid_brief_shape", None))
        self.service.deep = Client([reply("交了周报")])
        self.assertEqual(self.service.request("day", DAY)["state"], "running")  # the user's own try is not counted out
        self.assertTrue(wait_for(lambda: self.reports() == [("daily", DAY, "交了周报")]))
        self.assertEqual(self.service.reports()[1], [])

    def test_no_week_is_written_with_the_weekly_report_off(self):
        self.now = datetime.datetime(2026, 12, 7, 12).timestamp()
        self.log.put_day("day", "2026-12-04", {"headline": "周五", "body": reply(), "inject": "", "partial": False,
                                               "sources": [], "requires": []})
        self.service.configure({"weekly": False})
        self.assertEqual(self.write(), [])
        self.service.configure({"weekly": True})
        self.assertEqual(len(self.write(reply("一周"))), 1)
        self.assertIn(("weekly", "2026-11-30", "一周"), self.reports())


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
        self.work.put_day("day", datetime.date.today().isoformat(), {
            "headline": "修 HostLink", "body": reply(), "inject": "修 HostLink; Endfield: 断线修好了; 旅行: 订了民宿",
            "partial": True, "sources": [], "requires": []})

    def prompt(self, text, remember=True, **options):
        answer = self.c.prepare('turn-' + text, text, threading.Event(), self.server.turn_generation, 'text',
                                {'remember': remember, 'reset': -1}, **options)
        self.assertIsNone(answer.error)
        return self.sessions[-1].calls[-1]['prompt']

    def test_a_turn_gets_what_each_project_got_done_today_and_what_is_left(self):
        prompt = self.prompt('今天做了什么')
        for text in ('Endfield: 断线修好了', '旅行: 订了民宿', 'Still open: 真机复测'):
            self.assertIn(text, prompt)

    def test_a_temporary_or_side_turn_gets_no_work_memory(self):
        self.assertNotIn('Work memory (', self.prompt('临时问一下', remember=False))
        self.assertNotIn('Work memory (', self.prompt('旁边问一下', side=True))


if __name__ == "__main__":
    unittest.main()
