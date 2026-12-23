"""Episode store and timeline regressions; generation is tested in test_character_agent_semantic."""
import datetime
from pathlib import Path
import sys
import tempfile
import unittest
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from personal.episodes import Episodes
from infra.store import checkpoint,open_store
from observation.blacklist import Blacklist, entry_hides
from support import add_episode, deny_blacklist
T0 = datetime.datetime(2026, 10, 24, 10, 0).timestamp()  # a local ten-minute boundary


PORT = {"subject": "服务器测试", "outcome": "卡在端口占用", "unresolved": ["端口为什么被占用"]}


def add(episodes, start, end, title="调试服务器", description="你在修复测试失败。", projects=(PORT,), **kw):
    return add_episode(episodes, start, end, title, description, projects, **kw)


class EpisodesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = open_store(Path(self.tmp.name) / "agentd.sqlite")
        self.episodes = Episodes(self.db, clock=lambda: T0 + 9999)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def fts(self):
        return self.db.execute("SELECT COUNT(*) FROM episodes_fts").fetchone()[0]

    def test_search_finds_chinese_bigrams_of_title_description_and_threads(self):
        add(self.episodes, T0, T0 + 600, apps=["Code"])
        add(self.episodes, T0 + 600, T0 + 1200, "看视频", "你在放松。", projects=(), apps=["Safari"])
        self.assertEqual([r["title"] for r in self.episodes.search("端口占用")], ["调试服务器"])
        self.assertEqual([r["title"] for r in self.episodes.search("放松")], ["看视频"])
        self.assertEqual(self.episodes.search("！"), [])
        self.assertEqual(self.fts(), 2)

    def test_a_title_pattern_takes_episodes_whose_source_windows_it_matches(self):
        secret = add(self.episodes, T0, T0 + 600, apps=["Code"], titles=["病历 - 张三.pdf", "server.py"])
        named = add(self.episodes, T0 + 600, T0 + 1200, "看病历", apps=["Code"])
        kept = add(self.episodes, T0 + 1200, T0 + 1800, apps=["Code"], titles=["server.py"])
        hides = lambda window: entry_hides("title_patterns", "病历", window)  # noqa: E731
        self.assertEqual(self.episodes.delete_matching(hides), [secret, named])
        self.assertEqual([r["id"] for r in self.episodes.between(0, T0 + 9999)], [kept])
        self.assertEqual(self.fts(), 1)

    def test_reads_leave_out_what_the_lists_hide_now_and_show_it_again_once_the_entry_goes(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        episodes = Episodes(self.db, clock=lambda: T0 + 9999, blacklist=lists)
        news = add(episodes, T0, T0 + 600, apps=["Safari"], hosts=["news.test"], titles=["头条"])
        code = add(episodes, T0 + 600, T0 + 1200, apps=["Code"], titles=["server.py"])

        def shown():
            return ([r["id"] for r in episodes.between(0, T0 + 9999)],
                    [r["id"] for r in episodes.day(datetime.date.fromtimestamp(T0))],
                    sorted(r["id"] for r in episodes.search("端口占用")), episodes.get(news) is not None)
        for entry in (("app_names", "safari"), ("domains", "news.test"), ("title_patterns", "头")):
            with self.subTest(entry=entry):
                self.assertEqual(shown(), ([news, code], [news, code], [news, code], True))
                lists.add(*entry)
                self.assertEqual(shown(), ([code], [code], [code], False))
                self.assertEqual([r["id"] for r in episodes.search("端口占用", k=1)], [code])
                lists.remove(*entry)
        self.assertEqual(shown(), ([news, code], [news, code], [news, code], True))
        # One whose apps cannot be read is not shown, nor deleted.
        self.db.execute("UPDATE episodes SET apps = 'x' WHERE id = ?", (news,))
        self.db.commit()
        self.assertEqual(shown(), ([code], [code], [code], False))
        self.assertEqual(episodes.delete_matching(lambda window: True), [code])
        self.assertEqual(self.db.execute("SELECT id FROM episodes").fetchall(), [(news,)])

    def test_an_episode_from_no_app_is_read_in_either_mode_unless_a_title_rule_or_unreadable_lists_hide_it(self):
        path = deny_blacklist(Path(self.tmp.name) / "blacklist.json")
        lists = Blacklist(path)
        episodes = Episodes(self.db, clock=lambda: T0 + 9999, blacklist=lists)
        chat = add(episodes, T0, T0 + 600, "聊了周末安排", projects=())
        code = add(episodes, T0 + 600, T0 + 1200, apps=["Code"], titles=["server.py"])

        def shown():
            return [r["id"] for r in episodes.between(0, T0 + 9999)]
        self.assertEqual(shown(), [chat, code])
        lists.set_mode("allow")
        self.assertEqual(shown(), [chat])
        lists.add("app_names", "Code", allow=True)  # the coding one is still judged by its app
        self.assertEqual(shown(), [chat, code])
        lists.set_mode("deny")
        lists.add("title_patterns", "周末")
        self.assertEqual(shown(), [code])
        lists.remove("title_patterns", "周末")
        path.write_text("{", encoding="utf-8")
        self.assertEqual(shown(), [])

    def test_a_title_rule_matching_nothing_but_an_empty_title_deletes_what_reads_hide_and_no_more(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        episodes = Episodes(self.db, clock=lambda: T0 + 9999, blacklist=lists)
        for pattern, chat_hidden in (("^$", False), (".*", True)):
            with self.subTest(pattern=pattern):
                chat = add(episodes, T0, T0 + 600, "Family", "Dinner", projects=())
                untitled = add(episodes, T0 + 600, T0 + 1200, apps=["Code"])  # a window with no title, as hides() judges it
                lists.add("title_patterns", pattern)
                shown = [r["id"] for r in episodes.between(0, T0 + 9999)]
                lists.remove("title_patterns", pattern)
                gone = episodes.delete_matching(lambda window: entry_hides("title_patterns", pattern, window))
                self.assertEqual(sorted(gone), sorted({chat, untitled} - set(shown)))
                self.assertEqual(shown, [] if chat_hidden else [chat])
                episodes.clear()

    def test_a_revoked_permission_takes_the_episodes_whose_threads_require_it(self):
        typed = add(self.episodes, T0, T0 + 600, requires=["page_text", "typed_text"])
        page = add(self.episodes, T0 + 600, T0 + 1200, requires=["page_text"])
        self.assertEqual(self.episodes.delete_permissions({"typed_text"}, dry=True), [typed])
        self.assertEqual(self.episodes.delete_permissions({"typed_text"}), [typed])
        self.assertEqual([r["id"] for r in self.episodes.between(0, T0 + 9999)], [page])

    def test_a_deleted_episode_leaves_no_index_bytes_in_the_file_or_the_wal(self):
        path = Path(self.tmp.name) / "agentd.sqlite"
        marker = b"zqxmarker9137"
        add(self.episodes, T0, T0 + 600, apps=["Code"])
        add(self.episodes, T0 + 600, T0 + 1200, description="你在看 zqxmarker9137。", apps=["Code"])
        self.assertEqual(self.episodes.delete_since(T0 + 900), [2])
        checkpoint(self.episodes)
        wal = Path(f"{path}-wal")
        self.assertNotIn(marker, wal.read_bytes() if wal.exists() else b"")
        self.assertNotIn(marker, path.read_bytes())
        self.assertEqual(self.fts(), 1)
