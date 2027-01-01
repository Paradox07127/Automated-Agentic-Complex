"""Work-memory L3: day and week summaries by one model call each, and their readers: the chat's work-memory block,
the evening report and knowledge_search."""
import datetime
from dataclasses import replace
import json
from pathlib import Path
import sqlite3
import sys
import threading
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from character_agent.services.jobs import JobStore
from daemon.line import Line
from infra import plugins
from observation.blacklist import Blacklist
from personal.worklog import WorkLog
from sessions.events import normalize_claude
from support import open_timeline, add_episode, wait_for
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
        lists = Blacklist(Path(self.tmp.name) / "blacklist.json")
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

    def test_switched_off_while_it_writes_it_asks_nothing_more_and_a_new_one_waits_for_it(self):
        for days in range(3): self.l1(f"d{days}", T0 - days * 24 * HOUR, "修 HostLink 断线")
        self.now = T0 + 2 * 24 * HOUR
        asked, go, client = threading.Event(), threading.Event(), Client([reply()] * 20)
        answer = client.run
        def run(*args, **options):
            value = answer(*args, **options)
            asked.set(); go.wait(5)
            return value
        client.run, self.service.deep = run, client
        self.service.worker = threading.Thread(target=self.service.tick, args=(self.now,)); self.service.worker.start()
        self.addCleanup(self.service.worker.join, 5); self.addCleanup(go.set)
        self.assertTrue(asked.wait(5))
        self.service.close()
        new = type(self.service)(self.service.controller, clock=lambda: self.now)
        new.tick(self.now)
        self.assertEqual(len(client.calls), 1)
        go.set(); self.service.worker.join(5)
        self.assertEqual((len(client.calls), [said["state"] for _, said in self.told]), (1, ["running", "completed"]))
        self.assertEqual(self.service._call("worklog_deep", "", {}, {}, self.log.generation, DAY)[0], "semantic_cancelled")
        new.tick(self.now)
        self.assertGreater(len(client.calls), 1)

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

    def test_the_week_waits_for_a_day_while_the_engine_is_away_and_not_for_one_that_always_times_out(self):
        self.log.put_day("day", "2026-12-04", {"headline": "h", "body": reply(), "inject": "",
                                               "partial": False, "sources": [], "requires": []})
        self.l1("sun", datetime.datetime(2026, 12, 6, 15).timestamp(), "真机复测")
        self.now = datetime.datetime(2026, 12, 6, 22).timestamp()
        self.service._settle("day", "2026-12-06", True, "timeout", True)  # today's partial report, of a day now over
        self.now = datetime.datetime(2026, 12, 7, 12).timestamp()

        def run(purpose, system, evidence, *, item, **_):
            asked.append(item)
            if item[0] == "day":
                raise ValueError("timeout")
            return {"model": "m", "value": reply()}
        self.service.deep = NS(run=run)

        def hours(count, answered=0):
            for _ in range(count * 60):
                self.service.summarize_due(self.now)
                self.service.controller.semantic.answers += answered  # calls of other work
                self.now += MIN
        # Away, first with other work that failed too, then with this day alone, which holds back no other call.
        for self.away in ("timeout", None):
            asked = []
            hours(6)
            self.assertEqual(set(asked), {("day", "2026-12-06")})
        asked = []
        hours(1, answered=1)
        self.assertEqual(asked.count(("week", "2026-11-30")), 1)
        self.assertIsNotNone(self.log.day("2026-11-30", "week"))
        self.assertEqual(self.service.reports()[1][0]["attempts"], 0)
        self.write(reply("交了周报"))
        self.assertIsNotNone(self.log.day("2026-12-06"))

    def seen(self, at, text, app="Safari"):
        """A ten-minute summary of what app showed at at."""
        if self.server.timeline is None:
            self.lists = self.log.blacklist = Blacklist(Path(self.tmp.name) / "blacklist.json")
            open_timeline(self, Path(self.tmp.name) / "timeline.sqlite", self.lists, self.server, clock=lambda: self.now)
        self.server.timeline.ingest([{**dict.fromkeys(("pid", "window_id", "url_host", "target", "keys", "text")),
                                      "ts": at, "kind": "screen_text", "app": app, "bundle_id": "x." + app,
                                      "window_title": "网页", "tree": {"mode": "window_text", "text": text}}])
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
        for run_id, title, owner in (("r1", "整理三家民宿的价格", "aster"), ("r2", "别的角色的事", "birch")):
            self.runs.begin(run_id, "chat", owner, 0)
            self.runs.checkpoint(run_id, "character-" + run_id, {"goal": title})
            self.runs.finish(run_id, "completed", task_id="character-" + run_id)
        jobs = JobStore(self.server.memory, clock=lambda: T0)
        jobs.submit("只要一句话的事", {"character_id": "aster"})
        job = jobs.claim()
        self.runs.begin(job["run_id"], "chat", "aster", 0)
        jobs.settle(job["job_id"], "succeeded", {"reply": "好了"}, expected_run_id=job["run_id"])
        self.runs.db.execute("UPDATE character_runs SET started_at=?,ended_at=?", (T0, T0))
        self.runs.db.commit()
        self.now = T0 + 24 * HOUR
        [asked] = self.write(reply("看了民宿"))
        for title in ("整理三家民宿的价格", "只要一句话的事"):
            self.assertEqual(asked.count(title), 1)
        self.assertNotIn("别的角色的事", asked)
        self.log.forget_days({"task-role-character-r1"}.__contains__)
        self.assertEqual(self.reports(), [])

    def test_a_report_goes_with_a_deleted_source_and_stays_when_one_only_changes(self):
        self.seen(T0, "写周报")
        self.seen(T0 + 20 * MIN, "看私人网页", app="Secret")
        chat = add_episode(self.server.episodes, T0 + HOUR, T0 + 2 * HOUR, "周报", "周报交了", run_id="r1")
        self.seen(T0 + 24 * HOUR, "核对预算", app="Notes")
        self.now = T0 + 48 * HOUR
        for take in (lambda: self.log.delete_matching(lambda window: window["app"] == "Secret"),
                     lambda: self.log.delete_permissions({"window_text"}),
                     lambda: self.log.forget_days(f"episode:{chat}".__eq__)):
            _, later = self.write(reply("交了周报"), reply("交了周报，核对了预算"))
            self.assertIn("交了周报", later)
            self.db.execute("UPDATE episodes SET description='改过的描述' WHERE id=?", (chat,))
            self.assertEqual(self.reports(), [("daily", "2026-11-05", "交了周报，核对了预算"), ("daily", DAY, "交了周报")])
            take()
            self.assertEqual(self.log.inject(self.now, lambda row: True), "")
            self.assertEqual(self.reports(), [])
        self.write(reply("交了周报"), reply("交了周报，核对了预算"))
        self.seen(T0 + 7 * 24 * HOUR, "订票")
        self.now = T0 + 8 * 24 * HOUR
        self.write(reply("订了票"), reply("交了周报"))
        self.now += 7 * 24 * HOUR
        [later] = self.write(reply("交了周报，又订了票"))
        self.assertIn("交了周报", later)
        self.lists.add("app_names", "secret")
        self.assertEqual(self.reports(), [("daily", "2026-11-11", "订了票")])
        self.lists.remove("app_names", "secret")
        self.assertEqual(len(self.reports()), 5)

    def test_dismissing_a_partial_report_as_its_final_write_begins_keeps_it_dismissed(self):
        for n in range(3):
            self.seen(T0 + n * 10 * MIN, f"写周报{n}")
        self.now = T0 + HOUR
        self.write(reply())
        self.assertTrue(self.log.day(DAY)["partial"])
        self.now = T0 + 24 * HOUR
        write = self.service._write

        def dismiss_then_write(*args, **kwargs):
            self.service.dismiss(DAY, "day")
            return write(*args, **kwargs)

        with patch.object(self.service, "_write", dismiss_then_write):
            self.write(reply())
        self.assertEqual(self.log.day_state(DAY), "dismissed")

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

    def test_a_report_does_not_carry_what_all_the_days_before_it_were_made_from(self):
        for n, app in enumerate(("First", "Second", "Third")):
            self.seen(T0 + n * 24 * HOUR, "写周报", app=app)
            self.now = T0 + (n + 1) * 24 * HOUR
            self.write(reply("写了周报"))
        self.assertEqual(len(self.reports()), 3)
        self.lists.add("app_names", "first")
        self.assertEqual([date for _, date, _ in self.reports()], ["2026-11-06"])

    def test_a_week_is_still_judged_by_what_its_days_were_made_from_once_they_are_gone(self):
        def expired():
            self.log.expire_days(self.now - HOUR)

        def dismissed():
            self.service.dismiss(DAY, "day")
        for gone in (expired, dismissed):
            with self.subTest(gone.__name__):
                self.db.execute("DELETE FROM day_summaries")
                self.seen(T0, "看私人网页", app="Secret")
                hidden = self.log.add_segment("agent_session", "s", T0, T0 + MIN, input_sha256="h", requires=[], sources=[], agent="Hush")
                self.log.complete_segment(hidden, summary("排班"))
                self.now = T0 + 24 * HOUR
                self.service.deep = Client([reply("一天"), reply("一周")])
                self.assertEqual(self.service._write("day", DAY, self.log.generation), "completed")
                self.now += 6 * 24 * HOUR
                self.assertEqual(self.service._write("week", "2026-11-02", self.log.generation), "completed")
                gone()
                self.assertIsNone(self.log.day(DAY))
                self.assertEqual(self.reports(), [("weekly", "2026-11-02", "一周")])
                for app in ("Secret", "Hush"):
                    self.lists.add("app_names", app)
                    self.assertEqual(self.reports(), [], app)
                    self.lists.remove("app_names", app)
                self.log.forget_days(f"tl-{int(T0)}".__eq__)
                self.assertEqual(self.reports(), [])

    def test_a_coding_session_and_its_reports_are_judged_by_every_title_and_the_terminal_it_had(self):
        lists = self.log.blacklist = Blacklist(Path(self.tmp.name) / "blacklist.json")
        self.obs.log.titles = lambda agent, session: {"Budget meeting"} if session == "s1" else {None}

        def work(at, words, title):
            for n, role in enumerate(("prompt_submit", "prompt_submit", "stop")):
                event = NS(ts=at + n * MIN, source="claude", session_id="s1", kind=role, tool_name=None, cwd="/w/app")
                self.obs.log.add("aster", event, {"prompt": words} if role == "prompt_submit" else {"last_assistant_message": words},
                                 title=title, bundle_id="x.Terminal", mask=str, current=lambda: True)
        work(T0, "算一下", "Payroll sheet")
        self.now = T0 + 30 * MIN
        self.service.client = Client([summary("整理表格"), summary("收尾")])
        self.service.tick(self.now)
        self.obs.log.db.execute("DELETE FROM coding_entries")  # the second one knows of the first title only through the summary before it
        self.now = T0 + HOUR
        work(self.now, "收尾", "Tidy up")
        self.now += 30 * MIN
        self.service.tick(self.now)
        self.service.deep = Client([reply("一天")])
        self.assertEqual(self.service._write("day", DAY, self.log.generation), "completed")
        shown = lambda: ([row["title"] for row in self.log.sessions()], [headline for *_, headline in self.reports()])  # noqa: E731
        self.assertEqual(shown(), (["整理表格", "收尾"], ["一天"]))
        self.assertNotIn("Budget", str(self.service.deep.calls))
        for field, value in (("titles", "budget"), ("titles", "payroll"), ("bundle_ids", "x.Terminal")):
            lists.add(field, value)
            self.assertEqual(shown(), ([], []), value)
            lists.remove(field, value)
        self.assertEqual(self.log.delete_matching(lambda window: "holiday" in (window["title"] or "")), [])
        self.assertEqual(len(self.log.delete_matching(lambda window: "Payroll" in (window["title"] or ""))), 3)

    def test_the_page_lists_every_report_that_is_kept(self):
        days = [(datetime.date(2026, 11, 3) - datetime.timedelta(days=n)).isoformat() for n in range(29)]
        for date in days:
            self.log.put_day("day", date, {"headline": date, "body": reply(), "inject": "", "partial": False, "sources": [], "requires": []})
        self.assertEqual([date for _, date, _ in self.reports()], days)

    def test_a_report_kept_while_its_switch_may_not_be_used_goes_into_no_later_one(self):
        for date, headline, requires in (("2026-11-02", "看过的事", ["window_text"]), ("2026-11-03", "看过的昨天", ["window_text"]), ("2026-11-01", "聊过的事", [])):
            self.log.put_day("day", date, {"headline": headline, "body": reply(), "inject": headline, "partial": False, "sources": [], "requires": requires})
        self.log.put_day("week", "2026-10-19", {"headline": "看过的一周", "body": reply(), "inject": "", "partial": False, "sources": [], "requires": ["window_text"]})
        self.log.put_day("day", DAY, {"headline": "看过的早上", "body": reply(), "inject": "", "partial": True, "sources": ["tl-1"], "requires": ["window_text"]})
        self.permissions["window_text"] = False
        self.l1("a", T0, "修 HostLink")
        self.service.deep = Client([reply("今天"), reply("一周")])
        self.assertEqual(self.service._write("day", DAY, self.log.generation, partial=True), "completed")
        self.assertEqual(self.service._write("week", "2026-10-26", self.log.generation), "completed")
        for call in self.service.deep.calls:
            self.assertNotIn("看过的", call["messages"][0]["content"])
        self.assertIn("聊过的事", self.service.deep.calls[1]["messages"][0]["content"])
        self.assertEqual((self.log.day(DAY)["requires"], self.log.day("2026-10-26", "week")["requires"]), (["agent_sessions"], []))
        self.assertEqual(self.log.day("2026-11-03")["headline"], "看过的昨天")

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

    def test_the_report_of_a_busy_day_hears_of_every_session_and_what_was_done_in_it(self):
        def session(n, done):
            ident = self.log.add_segment("agent_session", f"s{n}", T0 + n * MIN, T0 + (n + 1) * MIN, input_sha256="h",
                                         requires=["agent_sessions"], sources=["obs-1"], agent="claude", project="Endfield", cwd="/w")
            self.log.complete_segment(ident, {**summary(f"会话{n}"), "did": [{"text": done}]})
        for n in range(80):
            session(n, f"做完{n}。" + "改" * 300 + "完")
        self.now = T0 + 24 * HOUR
        told = lambda: [row["text"] for row in json.loads(self.write(reply())[0].split("\n")[1])["sessions"]]  # noqa: E731
        texts = told()
        self.assertEqual([f"做完{n}。" in text and text.endswith("完") for n, text in enumerate(texts)], [True] * 80)
        self.log.delete_permissions({"agent_sessions"})
        for n in range(80):
            session(n, "改" * 300 if n else "做完了")
        self.fits = 8000
        texts = told()
        self.assertIn("做完了", texts[0])
        self.assertEqual({len(text) for text in texts[1:]}, {101})

    def test_an_engine_that_is_away_uses_up_none_of_a_reports_tries(self):
        self.seen(T0, "写周报")
        self.now = T0 + 24 * HOUR
        for _ in range(40):
            self.write(ValueError("local_runtime_missing"))
            self.now += MIN
        self.assertEqual(self.service.reports()[1][0]["attempts"], 0)
        self.write(reply("交了周报"))
        self.assertEqual(self.reports(), [("daily", DAY, "交了周报")])

    def test_a_day_and_its_week_wait_for_the_days_last_summary(self):
        sunday = datetime.datetime(2026, 11, 8, 15).timestamp()
        self.seen(sunday, "写周报")
        self.log.put_day("day", "2026-11-03", {"headline": "h", "body": reply(), "inject": "", "partial": False, "sources": [], "requires": []})
        self.now, waiting = sunday + 24 * HOUR, True
        self.server.summarizer = NS(awaits=lambda start, end: waiting and start <= sunday < end)
        self.assertEqual(self.write(reply()), [])
        waiting = False
        self.write(reply("交了周报"))
        self.write(reply("一周"))
        self.assertEqual({headline for _, _, headline in self.reports()}, {"h", "交了周报", "一周"})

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

    def test_a_report_that_cannot_be_stored_ends_as_failed_and_is_not_asked_for_every_second(self):
        self.seen(T0, "写周报")
        self.now = T0 + 24 * HOUR
        self.service.deep = Client([reply("交了周报")] * 9)
        with patch.object(self.log, "put_day", side_effect=sqlite3.OperationalError("database or disk is full")):
            with self.assertRaises(sqlite3.OperationalError):
                self.service.tick(self.now)
            self.service.tick(self.now + 1)
        self.assertEqual((len(self.service.deep.calls), self.told[-1][1]["state"]), (1, "failed"))
        self.assertEqual([attempt["state"] for attempt in self.service.reports()[1]], ["failed"])
        self.now += 10 * MIN
        self.service.tick(self.now)
        self.assertEqual(self.reports(), [("daily", DAY, "交了周报")])

    def test_a_report_with_a_longer_headline_than_asked_for_is_kept(self):
        self.seen(T0, "写周报")
        self.now = T0 + 24 * HOUR
        self.write(reply("交了周报" * 40))
        self.assertEqual(self.reports(), [("daily", DAY, "交了周报" * 40)])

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


class ReportSwitchTest(ServerFixture):
    @patch.dict(plugins.resolved, screen_awareness=False)
    def test_a_shared_coding_session_reaches_the_daily_report_without_screen_awareness(self):
        s = self.server
        s.share_agent_sessions = True
        self.c.observations = None
        service = worklog_case.WorkLogService(self.c)
        client = Client([summary("修好重连"), reply()])
        self.c.semantic.run = client.run
        body = {"hook_event_name": "UserPromptSubmit", "session_id": "s1", "cwd": "/w/Endfield",
                "prompt": "修好重连 token=PRIVATE"}
        event = replace(normalize_claude(body), ts=T0)
        s.set_quiet_until(s.clock() + MIN)
        s.record_agent_event(event, body)
        self.assertEqual(s.coding.entries(s.character, T0), [])
        s.set_quiet_until(None)
        s.record_agent_event(event, body)
        body = {"hook_event_name": "Stop", "session_id": "s1", "cwd": "/w/Endfield", "last_assistant_message": "修好了 token=PRIVATE"}
        s.record_agent_event(replace(normalize_claude(body), ts=T0 + MIN), body)
        service.tick(T0 + 23 * HOUR)
        self.assertEqual([c["purpose"] for c in client.calls], ["worklog_fast", "worklog_deep"])
        self.assertNotIn("PRIVATE", str(client.calls))
        self.assertIn("修好重连", client.calls[1]["messages"][0]["content"])
        self.assertEqual(self.work.day(DAY)["requires"], ["agent_sessions"])
        self.assertFalse(any(event["event"] == "request" for event in s.feed.since(0)))

    def test_a_report_cannot_cross_a_character_switch_even_if_she_returns(self):
        ident = self.work.add_segment("agent_session", "s1", T0, T0 + MIN, input_sha256="h", requires=[], sources=[])
        self.work.complete_segment(ident, summary("整理行程"))
        service = worklog_case.WorkLogService(self.c)
        for when in ("queued", "answered", "back"):
            with self.subTest(when=when):
                self.server.set_character("aster")
                client = Client([reply("订了车票")])

                def run(*args, **kwargs):
                    if when == "queued":
                        self.server.set_character("birch")
                    answer = client.run(*args, **kwargs)
                    self.server.set_character("birch")
                    if when == "back":
                        self.server.set_character("aster")
                    return answer

                self.c.semantic.run = run
                service._write("day", DAY, self.work.generation)
                if when == "queued":
                    self.assertEqual(client.calls, [])
                self.assertIsNone(self.work.day(DAY))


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
        answer = self.c.prepare('turn-' + text, text, Line(self.server), self.server.turn_generation, 'text',
                                {'remember': remember, 'trace_generation': -1}, **options)
        self.assertIsNone(answer.error)
        return self.sessions[-1].calls[-1]['prompt']

    def test_a_turn_gets_what_each_project_got_done_today_and_what_is_left(self):
        prompt = self.prompt('今天做了什么')
        for text in ('Endfield: 断线修好了', '旅行: 订了民宿', 'Still open: 真机复测'):
            self.assertIn(text, prompt)

    def test_a_turn_gets_no_report_whose_switch_may_not_be_used(self):
        self.work.put_day("day", (datetime.date.today() - datetime.timedelta(days=1)).isoformat(), {
            "headline": "看过的昨天", "body": reply(), "inject": "看过的昨天", "partial": False, "sources": [], "requires": ["window_text"]})
        self.server.share_screen_text = False
        able = {**self.server.consent.capabilities(), 'window_text': True}
        self.server.consent.capabilities = lambda: able  # Screen Reading alone
        self.assertTrue(self.server.consent.snapshot()[0]['window_text'])
        prompt = self.prompt('昨天呢')
        self.assertIn('旅行: 订了民宿', prompt)
        self.assertNotIn('看过的昨天', prompt)

    def test_a_temporary_or_side_turn_gets_no_work_memory(self):
        self.assertNotIn('Work memory (', self.prompt('临时问一下', remember=False))
        self.assertNotIn('Work memory (', self.prompt('旁边问一下', side=True))
