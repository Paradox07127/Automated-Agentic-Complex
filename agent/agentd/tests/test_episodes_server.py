"""GET /episodes?date= lists one day's episodes, DELETE /episodes/<id> takes one and the facts drawn from it."""
import datetime
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import add_episode, deny_blacklist  # noqa: E402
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
        add(self.episodes, at(DAY2, 9), at(DAY2, 9, 10), "上午", apps=["Code"])
        self.server.share_page_text = False
        self.assertEqual(self.request("GET", f"/episodes?date={DAY2}"),
                         (200, {"date": DAY2, "enabled": False, "episodes": [], "threads": []}))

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


class EpisodeV2EndpointsTest(test_server.FeedServerCase):
    """An episode's outcome and edited flag, its evidence, the user's edit, a day's runs."""
    request = test_server.SayTest.request

    def setUp(self):
        super().setUp()
        self.server.character_agent = None  # these routes' paths without a character agent
        state = Path(self.tmp.name)
        self.now = at(DAY2, 23)
        self.server.clock = lambda: self.now
        self.server.share_page_text = True
        self.server.attention = AttentionStore(state / "attention.sqlite", Blacklist(deny_blacklist(state / "blacklist.json")),
                                               clock=self.server.clock)
        self.addCleanup(self.server.attention.close)
        self.db = open_store(state / "agentd.sqlite")
        self.addCleanup(self.db.close)
        self.episodes = self.server.episodes = Episodes(self.db, clock=lambda: self.now)

    def episode(self, title="上午", hour=9):
        """An episode of DAY2 at hour; its id."""
        episode_id = add(self.episodes, at(DAY2, hour), at(DAY2, hour, 10), title, apps=["Code"])
        self.now = at(DAY2, hour, 11)
        return episode_id

    def test_evidence_needs_a_known_episode_page_text_and_the_ui_token(self):
        episode_id = self.episode()
        unknown = (404, {"error": "unknown_episode"})
        self.assertEqual(self.request("GET", "/episodes/999/evidence"), unknown)
        self.assertEqual(self.request("GET", "/episodes/abc/evidence"), unknown)
        self.assertEqual(self.request("GET", f"/episodes/{episode_id}/evidence", token="nope")[0], 401)
        self.assertEqual(self.request("DELETE", f"/episodes/{episode_id}/evidence")[0], 404)
        self.server.share_page_text = False
        self.assertEqual(self.request("GET", f"/episodes/{episode_id}/evidence"), (403, {"error": "page_text_off"}))

    def test_runs_lists_native_generation_for_one_day_without_content(self):
        from character_agent.services.memory_service import MemoryJournal
        from types import SimpleNamespace
        memory=Memory(self.db,lock=self.episodes.lock)
        journal=MemoryJournal(memory,clock=lambda:self.now, interactions=None)
        self.server.character_agent=SimpleNamespace(memory_journal=journal,close=lambda:None)
        self.now=at(DAY2,10)
        turn=journal.turn('native-extract','', 'codex','native','aster',{'private':'原始证据'},purpose='memory_extract')
        turn.open(lambda:True);turn.finish('committed','原始输出')
        self.now=at(DAY2,11)
        other=journal.turn('native-state','', 'pi','native','aster',{},purpose='observation_interpret')
        other.open(lambda:True);other.finish('completed','{}')
        status,body=self.request('GET',f'/summary/runs?date={DAY2}')
        self.assertEqual(status,200);self.assertEqual([r['run_id'] for r in body['runs']],['native-extract'])
        self.assertEqual(body['runs'][0]['kind'],'memory_extract');self.assertEqual(body['runs'][0]['outcome'],'committed')
        self.assertNotIn('原始',json.dumps(body,ensure_ascii=False))
        state=self.request('GET',f'/summary/runs?date={DAY2}&kinds=observation_interpret')[1]['runs']
        self.assertEqual([r['run_id'] for r in state],['native-state'])
        self.assertIsNone(state[0]['error'])
        self.now=at(DAY2,12)
        failed=journal.turn('native-failed','', 'pi','native','aster',{},purpose='observation_interpret')
        failed.open(lambda:True)
        failed.record('output_validation',{'outcome':'repairing','code':'output_invalid'})
        failed.record('failure',{'code':'model_timeout'})
        failed.finish('failed')
        state=self.request('GET',f'/summary/runs?date={DAY2}&kinds=observation_interpret')[1]['runs']
        self.assertEqual([(r['run_id'],r['error']) for r in state],[('native-failed','model_timeout'),('native-state',None)])


if __name__ == "__main__":
    unittest.main()
