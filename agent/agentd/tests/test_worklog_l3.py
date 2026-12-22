"""Work-memory L3: day and week summaries by one model call each, and their readers: the chat's work-memory block,
the evening report, GET /episodes threads and knowledge_search."""
import datetime
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace as NS
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from api.handler import Handler
from character_agent.services.worklog import WorkLogService
from infra.store import open_store
from models.usage import UsageMeter
from observation.blacklist import Blacklist
from personal.worklog import WorkLog
from support import deny_blacklist
from test_worklog_l2 import Client, Observations, card, summary, unavailable

MIN = 60
HOUR = 3600
DAY = "2026-11-04"  # a Wednesday
T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()


def reply(headline="修 HostLink 断线，换了 agentd 端口", projects=None, open_loops=("真机复测",)):
    return {"headline": headline,
            "projects": projects if projects is not None else [
                {"project": "Endfield", "summary": "HostLink 加了重连，端口换好了"}],
            "open_loops": list(open_loops)}


class WorkLogL3Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.lock = threading.RLock()
        self.now = T0
        self.stage = "normal"
        memory = NS(db=self.db, lock=self.lock, paused=lambda: False)
        self.server = NS(memory=memory, character="aster", usage=UsageMeter(self.db, clock=lambda: self.now),
                         models=None, attention=None, spatial=NS(stage=lambda: self.stage),
                         screen_paused=lambda: False)
        self.server.worklog = WorkLog(self.db, lambda: self.server.character, lock=self.lock, clock=lambda: self.now)
        self.language = "zh-Hans"
        controller = NS(semantic=NS(run=lambda purpose, *args, **kwargs: getattr(getattr(self.service, "client" if purpose == "worklog_fast" else "deep", None), "run", unavailable)(purpose, *args, **kwargs), reply=lambda: self.language), server=self.server, observations=Observations(self.db, self.lock),
                        knowledge=lambda: NS(sanitize=lambda value, part="knowledge", observed=None: value))
        self.service = WorkLogService(controller, clock=lambda: self.now)
        self.service.client = Client([])
        self.log = self.service.log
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

    def test_offstage_holds_todays_partial_summary(self):
        for i in range(3):
            self.l1(f"s{i}", T0 - (3 - i) * HOUR, "修 HostLink 断线")
        self.stage = "offstage"
        self.assertEqual(self.tick(reply()).calls, [])
        self.stage = "normal"
        self.now += MIN
        self.assertEqual(len(self.tick(reply()).calls), 1)
        self.assertTrue(self.log.day(DAY)["partial"])

    def test_a_day_without_tasks_or_tomorrow_is_stored_as_asked(self):
        for i in range(3):
            self.l1(f"s{i}", T0 - (3 - i) * HOUR, "修 HostLink 断线")
        self.assertEqual(len(self.tick(reply()).calls), 1)
        day = self.log.day(DAY)
        self.assertEqual((day["headline"], day["body"]),
                         (reply()["headline"], {k: v for k, v in reply().items() if k != "headline"}))

    def test_the_week_is_summarized_on_friday_after_the_report_time(self):
        friday = datetime.datetime(2026, 11, 6, 17, 0).timestamp()
        self.l1("s1", friday - 2 * HOUR, "修 HostLink 断线")
        self.log.put_day("day", DAY, {"timezone": "UTC", "headline": "周三在修 HostLink", "body": reply(),
                                      "inject": "", "partial": False, "sources": [], "requires": ["page_text"]})
        self.now = friday
        self.assertEqual(self.tick().calls, [])
        self.now = friday + 2 * HOUR
        deep = self.tick(reply(headline="这周修好了 HostLink"))
        self.assertEqual(len(deep.calls), 1)
        self.assertIn("周三在修 HostLink", deep.calls[0]["messages"][0]["content"])
        week = self.log.day("2026-11-02", "week")
        self.assertEqual((week["id"], week["headline"], week["requires"]),
                         ("aster-week-2026-11-02", "这周修好了 HostLink", ["agent_sessions", "page_text"]))
        self.assertIn(self.task, deep.calls[0]["messages"][0]["content"])  # its session ended this week
        self.now = datetime.datetime(2026, 11, 9, 9, 0).timestamp()
        self.log.clear()
        self.log.put_day("day", "2026-11-05", {"timezone": "UTC", "headline": "周四在修 HostLink", "body": reply(),
                                               "inject": "", "partial": False, "sources": [], "requires": []})
        self.assertEqual(len(self.tick(reply(headline="上周修 HostLink")).calls), 1)  # missed, so Monday makes it up
        self.assertEqual(self.log.day("2026-11-02", "week")["headline"], "上周修 HostLink")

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


class ServerFixture(unittest.TestCase):
    """An AgentdServer with its character agent, whose work memory holds two sessions of DAY."""
    def setUp(self):
        from test_character_agent_semantic import SemanticTests
        self.fixture = SemanticTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.addCleanup(self.fixture.tearDown)
        self.server, self.c, self.db = self.fixture.server, self.fixture.c, self.fixture.db
        self.work = self.server.worklog = WorkLog(self.db, lambda: self.server.character)

    def l1(self, key, start, title, body=None, requires=(), yours=1):
        ident = self.work.add_segment("agent_session", key, start, start + 30 * MIN, input_sha256="h",
                                      requires=list(requires), sources=["obs-1"], agent="codex", project="Endfield",
                                      yours=yours, agent_events=3)
        self.work.complete_segment(ident, {**summary(title), **(body or {})})
        return ident

    def request(self, method, path):
        raw = (f'{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:48810\r\nAuthorization: Bearer ui\r\n'
               'Content-Length: 0\r\n\r\n').encode()
        handler = Handler.__new__(Handler)
        handler.server = self.server
        handler.rfile, handler.wfile = io.BytesIO(raw), io.BytesIO()
        handler.handle_one_request()
        headers, response = handler.wfile.getvalue().split(b'\r\n\r\n', 1)
        return int(headers.split()[1]), json.loads(response)


class ReadersTest(ServerFixture):
    def test_episodes_threads_read_the_days_session_summaries(self):
        start = datetime.datetime(2026, 11, 4, 9, 0).timestamp()
        self.l1("sid-a", start, "修 HostLink 断线", {"status": "needs_you", "outcome": "等你批准权限"})
        self.l1("sid-b", start + HOUR, "换 agentd 端口", {"status": "ongoing", "outcome": "",
                                                       "next_steps": [{"text": "重跑测试"}]}, yours=0)
        self.l1("sid-c", start + 2 * HOUR, "打字的事", requires=["typed_text"])
        status, body = self.request("GET", f"/episodes?date={DAY}")
        self.assertEqual(status, 200)
        self.assertEqual(body["threads"], [
            {"session": "修 HostLink 断线", "yours_minutes": 30, "agent_minutes": 30, "status": "needs_you",
             "progress": "等你批准权限"},
            {"session": "换 agentd 端口", "yours_minutes": 0, "agent_minutes": 30, "status": "ongoing",
             "progress": "重跑测试"}])


class ChatInjectionTest(ServerFixture):
    def setUp(self):
        super().setUp()
        from test_character_agent_runtime import FakeSession, chat
        self.sessions = []

        def factory(definitions):
            session = FakeSession(chat)
            self.sessions.append(session)
            return session
        self.c.session_factory_override = factory
        today = datetime.date.today().isoformat()
        self.work.put_day("day", today, {"timezone": "UTC", "headline": "修 HostLink", "body": reply(),
                                         "inject": "今天在修 HostLink 断线", "partial": True, "sources": [],
                                         "requires": []})
        for i in range(12):
            self.work.upsert_task(card(f"任务{i:02d}" + "很长的标题" * 30, progress="进展" * 40,
                                       last_at=datetime.datetime.now().timestamp() - i))

    def prompt(self, text, remember=True, **options):
        answer = self.c.prepare('turn-' + text, text, threading.Event(), self.server.turn_generation, 'text',
                                {'remember': remember, 'reset': -1}, **options)
        self.assertIsNone(answer.error)
        return self.sessions[-1].calls[-1]['prompt']

    def test_a_temporary_or_side_turn_gets_no_work_memory(self):
        self.assertNotIn('Work memory (', self.prompt('临时问一下', remember=False))
        self.assertNotIn('Work memory (', self.prompt('旁边问一下', side=True))


if __name__ == "__main__":
    unittest.main()
