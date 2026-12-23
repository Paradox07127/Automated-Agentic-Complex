"""GET /episodes?date= lists one day's episodes, DELETE /episodes/<id> takes one and the facts drawn from it."""
import datetime
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from support import add_episode  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from infra.store import open_store  # noqa: E402
import test_server  # noqa: E402

DAY1, DAY2 = "2026-10-22", "2026-10-23"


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
        self.episodes = self.server.episodes = Episodes(self.db, clock=lambda: at(DAY2, 23))
        self.memory = self.server.memory = Memory(self.db)
        self.server.share_page_text = True

    def test_get_without_page_text_is_disabled_and_empty(self):
        ident = add(self.episodes, at(DAY2, 9), at(DAY2, 9, 10), "上午", apps=["Code"])
        self.server.share_page_text = False
        self.assertEqual(self.request("GET", f"/episodes?date={DAY2}"),
                         (200, {"date": DAY2, "enabled": False, "episodes": [], "threads": []}))
        self.assertEqual(self.request("GET", f"/episodes/{ident}/evidence"), (403, {"error": "page_text_off"}))

    def test_delete_takes_the_episode_the_facts_drawn_from_it_and_the_batch_they_share(self):
        gone = add(self.episodes, at(DAY2, 9), at(DAY2, 9, 10), "上午", apps=["Code"])
        kept = add(self.episodes, at(DAY2, 10), at(DAY2, 10, 10), "中午", apps=["Code"])
        drawn = self.memory.add("常在上午写代码", "inferred_hypothesis", evidence=[f"episode:{gone}@{DAY2}"])
        both = self.memory.add("喜欢写测试", "observed_context",
                               evidence=[f"episode:{kept}@{DAY2}", f"episode:{gone}@{DAY2}"])
        other = self.memory.add("用 Code 写代码", "observed_context", evidence=[f"episode:{kept}@{DAY2}"])
        said = self.memory.add("我叫小明", "asserted_by_user")
        # both also names kept: its episode and the facts drawn from it go with the batch
        self.assertEqual(self.request("DELETE", f"/episodes/{gone}"), (200, {"deleted": 1, "facts": 3}))
        self.assertEqual(self.episodes.between(0, at(DAY2, 23)), [])
        left = {f["fact_id"] for f in self.memory.active()}
        self.assertEqual(left & {drawn, both, other, said}, {said})
        deleted = {i["data"]["fact_id"] for i in self.server.feed.since(0)
                   if i["event"] == "memory" and i["data"]["action"] == "deleted"}
        self.assertEqual(deleted, {drawn, both, other})

    def test_delete_invalidates_the_reports_that_read_the_episode_or_the_batch_with_it_and_keeps_the_rest(self):
        from types import SimpleNamespace
        from character_agent.services.observation_briefs import ObservationBriefs
        for service in ("off", "on"):
            with self.subTest(daily_brief=service):
                gone = add(self.episodes, at(DAY2, 9), at(DAY2, 9, 10), "上午", apps=["Code"])
                kept = add(self.episodes, at(DAY2, 10), at(DAY2, 10, 10), "中午", apps=["Code"])
                apart = add(self.episodes, at(DAY2, 11), at(DAY2, 11, 10), "下午", apps=["Code"])
                self.memory.add("喜欢写测试", "observed_context", evidence=[f"episode:{kept}@{DAY2}", f"episode:{gone}@{DAY2}"])
                with self.db:
                    for name, ident in (("gone", gone), ("kept", kept), ("apart", apart)):
                        read = [{"kind": "episode", "id": str(ident), "stored_hash": "h"}]
                        self.db.execute("INSERT INTO observation_briefs VALUES(?,'aster','daily',?,'UTC',0,1,?,'completed',1,?,?,0)",
                                        (f"{service}-{name}", DAY2, at(DAY2, 23), "REPORT " + name, json.dumps(read)))
                self.server.character_agent = None if service == "off" else SimpleNamespace(
                    observation_briefs=ObservationBriefs(SimpleNamespace(server=self.server)),
                    cancel=lambda *args, **kwargs: None, close=lambda: None)
                self.assertEqual(self.request("DELETE", f"/episodes/{gone}")[0], 200)
                left = dict(self.db.execute("SELECT id, body FROM observation_briefs WHERE id LIKE ?", (service + "-%",)))
                self.assertEqual(left, {f"{service}-gone": None, f"{service}-kept": None, f"{service}-apart": "REPORT apart"})


if __name__ == "__main__":
    unittest.main()
