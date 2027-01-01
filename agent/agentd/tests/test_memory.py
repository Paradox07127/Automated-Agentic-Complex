import datetime
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from personal.episodes import Episodes  # noqa: E402
from personal.memory import Memory  # noqa: E402
from infra.store import open_store  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from support import add_episode, fetch, UI  # noqa: E402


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

    def test_a_reply_does_not_credit_a_later_correction(self):
        fact = self.memory.add("喜欢茶", "asserted_by_user")
        self.memory.record_uses([(fact, 1)], "before", "read")
        version = self.memory.correct(fact, "喜欢咖啡")
        self.memory.record_uses([(fact, version)], "after", "read")
        self.assertEqual(self.memory.used(["before", "after"]), {"after": [{"id": fact, "text": "喜欢咖啡"}]})

    def test_reads_leave_out_a_fact_drawn_from_an_episode_the_lists_hide_and_show_it_again_once_the_entry_goes(self):
        lists = Blacklist(Path(self.tmp.name) / "blacklist.json")
        memory = self.memory
        memory.blacklist = lists
        episodes = Episodes(self.db)
        secret = add_episode(episodes, self.now - 600, self.now - 60, "在写东西", apps=["Secret"])
        other = add_episode(episodes, self.now - 600, self.now - 60, "在看文档", apps=["Notes"])
        drawn = memory.add("周末在写长篇小说", "observed_context", evidence=[f"episode:{secret}@2026-10-22"])
        kept = memory.add("周末在读长篇文档", "observed_context", evidence=[f"episode:{other}@2026-10-22"])
        said = memory.add("周末在写长篇日记", "asserted_by_user", evidence=[f"episode:{secret}@2026-10-22"])
        self.db.executemany("INSERT INTO fact_uses (fact_id, version, line_id, used_at, mode) VALUES (?, 1, 'line', 0, 'read')",
                            [(drawn,), (kept,), (said,)])

        def shown():
            return ({f["fact_id"] for f in memory.active()}, {f["fact_id"] for f in memory.visible("aster")},
                    {i for i, _ in memory.search("周末 长篇")}, {f["id"] for f in memory.used(["line"])["line"]})
        everything = ({drawn, kept, said},) * 4
        self.assertEqual(shown(), everything)
        lists.add("app_names", "secret")
        self.assertEqual(shown(), ({kept, said},) * 4)
        # k of those it shows, past a hidden one among the first k it reads.
        self.assertEqual([i for i, _ in memory.search("写长篇", k=2)], [said, kept])
        lists.remove("app_names", "secret")
        self.assertEqual(shown(), everything)
        # An episode whose fields cannot be read hides what was drawn from it; one that is gone hides nothing.
        self.db.execute("UPDATE episodes SET apps = 'x' WHERE id = ?", (secret,))
        self.db.execute("DELETE FROM episodes WHERE id = ?", (other,))
        self.db.commit()
        self.assertEqual({f["fact_id"] for f in memory.active()}, {kept, said})

    def test_no_fact_drawn_from_an_episode_the_lists_hide_or_cannot_read_goes_out(self):
        path = Path(self.tmp.name) / "blacklist.json"
        lists = Blacklist(path)
        memory = self.memory
        memory.blacklist = lists
        secret = add_episode(Episodes(self.db), self.now - 600, self.now - 60, "在写东西", apps=["Secret"])
        memory.add("周末在写长篇小说", "observed_context", evidence=[f"episode:{secret}@2026-10-22"])
        fixed = memory.add("小说是科幻题材", "observed_context", evidence=[
            f"episode:{secret}@2026-10-22", "requires:window_text", 'windows:[["Secret",null,null,"Draft",false]]'])
        memory.correct(fixed, "小说是悬疑题材")

        server = SimpleNamespace(memory=memory, ui_token=UI, startup_stage="ready", no_character=False)

        def texts():
            return [fact["text"] for fact in fetch(server, "GET", "/memory")[1]["facts"]]
        shown = texts()
        self.assertEqual(shown, ["周末在写长篇小说", "小说是悬疑题材"])
        lists.add("app_names", "secret")
        self.assertEqual(texts(), ["小说是悬疑题材"])
        lists.remove("app_names", "secret")
        self.assertEqual(texts(), shown)
        raw = path.read_text(encoding="utf-8")
        path.write_text("{", encoding="utf-8")
        self.assertEqual(texts(), ["小说是悬疑题材"])
        path.write_text(raw, encoding="utf-8")
        self.assertEqual(texts(), shown)
        memory.delete_derived([], revoked={"window_text"})
        self.assertEqual(texts(), shown)
        versions = self.db.execute("SELECT text, evidence FROM facts WHERE fact_id = ?", (fixed,)).fetchall()
        self.assertNotRegex(str(versions), "科幻|Draft")

    def test_an_entry_that_could_not_be_written_whole_is_not_kept_by_the_next_write(self):
        with patch("personal.memory.terms", side_effect=RuntimeError("full")), self.assertRaises(RuntimeError):
            self.memory.add("喜欢茶", "asserted_by_user")
        self.memory.set_setting("seen", "1")
        self.assertEqual(self.memory.active(), [])

    def test_a_pause_set_to_what_it_is_does_not_end_a_pass_that_reads_now(self):
        epoch = self.memory.content_epoch
        self.memory.set_paused(False)
        self.assertEqual(self.memory.content_epoch, epoch)
        self.memory.set_paused(True)
        self.assertNotEqual(self.memory.content_epoch, epoch)

    def test_a_pause_keeps_what_the_user_adds_and_outlives_a_clear_and_a_restart(self):
        self.memory.set_paused(True)
        self.assertTrue(self.memory.paused())
        manual = self.memory.add("我在北京", "asserted_by_user")
        self.assertEqual([f["fact_id"] for f in self.memory.active()], [manual])
        self.assertEqual(self.memory.clear(), [manual])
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
