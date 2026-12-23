import datetime
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.memory import MemoryMixin  # noqa: E402
from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import add_episode, deny_blacklist  # noqa: E402


class MemoryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.path = Path(self.tmp.name) / "agentd.db"
        self.db = open_store(self.path)
        self.now = datetime.datetime(2026, 10, 22, 12).timestamp()  # Windows cannot convert a local midnight before 1970
        self.memory = Memory(self.db, clock=self.tick)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def tick(self):
        self.now += 1
        return self.now

    def test_reads_leave_out_a_fact_drawn_from_an_episode_the_lists_hide_and_show_it_again_once_the_entry_goes(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        memory = self.memory
        memory.blacklist = lists
        episodes = Episodes(self.db)
        secret = add_episode(episodes, self.now - 600, self.now - 60, "在写东西", apps=["Secret"])
        other = add_episode(episodes, self.now - 600, self.now - 60, "在看文档", apps=["Notes"])
        drawn = memory.add("周末在写长篇小说", "observed_context", evidence=[f"episode:{secret}@2026-10-22"])
        guess = memory.add("小说写到第三章", "inferred_hypothesis", evidence=[f"episode:{secret}@2026-10-22"],
                           state="candidate")
        kept = memory.add("周末在读长篇文档", "observed_context", evidence=[f"episode:{other}@2026-10-22"])
        said = memory.add("周末在写长篇日记", "asserted_by_user", evidence=[f"episode:{secret}@2026-10-22"])

        def shown():
            return ({f["fact_id"] for f in memory.active()}, {f["fact_id"] for f in memory.visible("aster")},
                    {f["fact_id"] for f in memory.candidates()}, {i for i, _ in memory.search("周末 长篇")},
                    {f["fact_id"] for f in memory.similar("周末在写长篇小说", "fact", k=9)})
        everything = ({drawn, kept, said},) * 2 + ({guess}, {drawn, kept, said}, {drawn, guess, kept, said})
        self.assertEqual(shown(), everything)
        lists.add("app_names", "secret")
        self.assertEqual(shown(), ({kept, said},) * 2 + (set(),) + ({kept, said},) * 2)
        # k of those it shows, past a hidden one among the first k it reads.
        self.assertEqual([i for i, _ in memory.search("写长篇", k=2)], [said, kept])
        lists.remove("app_names", "secret")
        self.assertEqual(shown(), everything)
        # An episode whose fields cannot be read hides what was drawn from it; one that is gone hides nothing.
        self.db.execute("UPDATE episodes SET apps = 'x' WHERE id = ?", (secret,))
        self.db.execute("DELETE FROM episodes WHERE id = ?", (other,))
        self.db.commit()
        self.assertEqual({f["fact_id"] for f in memory.active()}, {kept, said})

    def route(self, method, path, *args):
        """(status, body) of the memory route handler method for path, over self.memory."""
        replies = []
        handler = MemoryMixin()
        handler.server, handler.path, handler.json = SimpleNamespace(memory=self.memory), path, \
            lambda status, body: replies.append((status, body))
        getattr(handler, method)(*args)
        return replies[0]

    def test_no_version_of_a_fact_drawn_from_an_episode_the_lists_hide_or_cannot_read_goes_out(self):
        path = Path(self.tmp.name) / "blacklist.json"
        lists = Blacklist(deny_blacklist(path))
        memory = self.memory
        memory.blacklist = lists
        secret = add_episode(Episodes(self.db), self.now - 600, self.now - 60, "在写东西", apps=["Secret"])
        drawn = memory.add("周末在写长篇小说", "observed_context", evidence=[f"episode:{secret}@2026-10-22"])
        fixed = memory.add("小说是科幻题材", "observed_context", evidence=[f"episode:{secret}@2026-10-22"])
        memory.correct(fixed, "小说是悬疑题材")

        def versions():
            return [self.route("_fact_versions_get", f"/memory/facts/{ident}/versions", ident) for ident in (drawn, fixed)]
        shown = versions()
        self.assertEqual([[v["text"] for v in body["versions"]] for _, body in shown],
                         [["周末在写长篇小说"], ["小说是科幻题材", "小说是悬疑题材"]])
        lists.add("app_names", "secret")
        hidden = versions()
        self.assertEqual(hidden[0], (404, {"error": "unknown_fact"}))
        self.assertEqual([v["text"] for v in hidden[1][1]["versions"]], ["小说是悬疑题材"])
        lists.remove("app_names", "secret")
        self.assertEqual(versions(), shown)
        raw = path.read_text(encoding="utf-8")
        path.write_text("{", encoding="utf-8")
        self.assertEqual(versions(), hidden)
        path.write_text(raw, encoding="utf-8")
        self.assertEqual(versions(), shown)

    def test_pause_skips_new_facts_but_not_manual_ones(self):
        self.memory.set_paused(True)
        self.assertTrue(self.memory.paused())
        self.assertIsNone(self.memory.add("我在上海", "asserted_by_user"))
        self.assertEqual(self.memory.active(), [])
        manual = self.memory.add("我在北京", "asserted_by_user", manual=True)
        self.assertEqual([f["fact_id"] for f in self.memory.active()], [manual])
        self.assertEqual(self.memory.clear(), 1)
        self.assertTrue(self.memory.paused())
        self.db.close()
        self.db = open_store(self.path)
        self.assertTrue(Memory(self.db).paused())
        Memory(self.db).set_paused(False)
        self.assertFalse(Memory(self.db).paused())


    def test_search_finds_the_words_a_fact_has_now_and_none_it_had(self):
        tea = self.memory.add("平时喝绿茶", "asserted_by_user")
        coffee = self.memory.add("加班晚上常喝热美式咖啡和黑咖啡", "asserted_by_user")
        self.assertEqual([i for i, _ in self.memory.search("加班 美式咖啡")], [coffee])
        self.memory.correct(coffee, "加班只喝冰水", expected_version=1)
        self.memory.delete(tea)
        self.assertEqual([self.memory.search(words) for words in ("美式咖啡", "绿茶")], [[], []])
        self.assertEqual([i for i, _ in self.memory.search("冰水")], [coffee])


if __name__ == "__main__":
    unittest.main()
