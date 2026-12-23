"""GET /episodes?date= lists one day's episodes, DELETE /episodes/<id> takes one and the facts drawn from it."""
import datetime
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import add_episode  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from personal.worklog import WorkLog  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_server  # noqa: E402

DAY = "2026-10-23"


def at(day, hour, minute=0):
    return datetime.datetime.combine(datetime.date.fromisoformat(day), datetime.time(hour, minute)).timestamp()


def add(episodes, start, end, title, **kw):
    return add_episode(episodes, start, end, title, "你在写代码。", [{"subject": "测试", "outcome": "跑通了"}], **kw)


class EpisodesServerTest(test_server.FeedServerCase):
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        self.server.character_agent = None  # these routes' paths without a character agent
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.episodes = self.server.episodes = Episodes(self.db, clock=lambda: at(DAY, 23))
        self.memory = self.server.memory = Memory(self.db)
        self.server.share_page_text = True

    def test_get_without_page_text_is_disabled_and_empty(self):
        ident = add(self.episodes, at(DAY, 9), at(DAY, 9, 10), "上午", apps=["Code"])
        self.server.share_page_text = False
        self.assertEqual(self.request("GET", f"/episodes?date={DAY}"),
                         (200, {"date": DAY, "enabled": False, "episodes": []}))
        self.assertEqual(self.request("GET", f"/episodes/{ident}/evidence"), (403, {"error": "page_text_off"}))

    def test_delete_takes_the_episode_the_facts_drawn_from_it_and_the_batch_they_share(self):
        gone = add(self.episodes, at(DAY, 9), at(DAY, 9, 10), "上午", apps=["Code"])
        kept = add(self.episodes, at(DAY, 10), at(DAY, 10, 10), "中午", apps=["Code"])
        drawn = self.memory.add("常在上午写代码", "inferred_hypothesis", evidence=[f"episode:{gone}@{DAY}"])
        both = self.memory.add("喜欢写测试", "observed_context",
                               evidence=[f"episode:{kept}@{DAY}", f"episode:{gone}@{DAY}"])
        other = self.memory.add("用 Code 写代码", "observed_context", evidence=[f"episode:{kept}@{DAY}"])
        said = self.memory.add("我叫小明", "asserted_by_user")
        # both also names kept: its episode and the facts drawn from it go with the batch
        self.assertEqual(self.request("DELETE", f"/episodes/{gone}"), (200, {"deleted": 1, "facts": 3}))
        self.assertEqual(self.episodes.between(0, at(DAY, 23)), [])
        left = {f["fact_id"] for f in self.memory.active()}
        self.assertEqual(left & {drawn, both, other, said}, {said})
        deleted = {i["data"]["fact_id"] for i in self.server.feed.since(0)
                   if i["event"] == "memory" and i["data"]["action"] == "deleted"}
        self.assertEqual(deleted, {drawn, both, other})

    def test_delete_takes_the_reports_that_read_the_episode_or_the_batch_with_it_and_keeps_the_rest(self):
        gone = add(self.episodes, at(DAY, 9), at(DAY, 9, 10), "上午", apps=["Code"])
        kept = add(self.episodes, at(DAY, 10), at(DAY, 10, 10), "中午", apps=["Code"])
        apart = add(self.episodes, at(DAY, 11), at(DAY, 11, 10), "下午", apps=["Code"])
        self.memory.add("喜欢写测试", "observed_context", evidence=[f"episode:{kept}@{DAY}", f"episode:{gone}@{DAY}"])
        work = self.server.worklog = WorkLog(self.db, lambda: "aster", lock=self.memory.lock)
        for date, ident in (("2026-01-01", gone), ("2026-01-02", kept), ("2026-01-03", apart)):
            work.put_day("day", date, {"headline": "REPORT", "body": {}, "inject": "", "partial": False,
                                       "sources": [f"episode:{ident}"], "requires": []})
        self.assertEqual(self.request("DELETE", f"/episodes/{gone}")[0], 200)
        self.assertEqual([row["date"] for row in work.reports()], ["2026-01-03"])

    def test_a_report_being_written_is_kept_when_an_unrelated_memory_goes_and_not_when_its_episode_does(self):
        episode = add(self.episodes, at(DAY, 9), at(DAY, 9, 10), "上午", apps=["Code"])
        work = self.server.worklog = WorkLog(self.db, lambda: "aster", lock=self.memory.lock)
        report = {"headline": "REPORT", "body": {}, "inject": "", "partial": False, "sources": [f"episode:{episode}"], "requires": []}
        for evidence, stored in (([], True), ([f"episode:{episode}@{DAY}"], False)):
            fact, generation = self.memory.add("喜欢写测试", "observed_context", evidence=evidence), work.generation
            self.memory.delete(fact)
            self.server._memories_changed([fact])
            self.assertEqual(work.put_day("day", DAY, report, generation=generation) is not None, stored)


if __name__ == "__main__":
    unittest.main()
