import datetime
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.memory import MemoryMixin  # noqa: E402
from personal.episodes import SELECT_DAY, Episodes, judges, _hidden as episode_hidden  # noqa: E402
from personal.memory import OBSERVED, SOURCES, Memory  # noqa: E402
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

    def rows(self, fact_id=None):
        where, args = ("", ()) if fact_id is None else (" WHERE fact_id = ?", (fact_id,))
        return self.db.execute(f"SELECT version, text, source, state FROM facts{where} ORDER BY id", args).fetchall()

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
        self.assertEqual(len(self.rows()), 4)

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

    @unittest.skipIf(sys.platform == "win32", "chmod 0 leaves a file readable on Windows")
    def test_lists_whose_file_cannot_be_read_leave_the_memory_page_what_the_user_said(self):
        path = Path(self.tmp.name) / "blacklist.json"
        memory = self.memory
        memory.blacklist = Blacklist(deny_blacklist(path))
        secret = add_episode(Episodes(self.db), self.now - 600, self.now - 60, "在写东西", apps=["Secret"])
        drawn = memory.add("周末在写长篇小说", "observed_context", evidence=[f"episode:{secret}@2026-10-22"])
        said = memory.add("周末在写长篇日记", "asserted_by_user")

        def page():
            status, body = self.route("_memory_read", "/memory")
            return status, {f["fact_id"] for f in body["facts"]}, {i for i, _ in memory.search("周末 长篇")}
        self.assertEqual(page(), (200, {drawn, said}, {drawn, said}))
        path.chmod(0)
        try:
            self.assertEqual(page(), (200, {said}, {said}))
        finally:
            path.chmod(0o600)
        self.assertEqual(page(), (200, {drawn, said}, {drawn, said}))
        path.parent.chmod(0)
        try:
            self.assertEqual(page(), (200, {said}, {said}), "the folder of the lists cannot be read")
        finally:
            path.parent.chmod(0o700)
        self.assertEqual(page(), (200, {drawn, said}, {drawn, said}))
        raw = path.read_text(encoding="utf-8")
        path.unlink()
        self.assertEqual(page(), (200, {said}, {said}), "the lists file is gone")
        path.write_text(raw, encoding="utf-8")
        self.assertEqual(page(), (200, {drawn, said}, {drawn, said}))

    def test_one_read_of_the_cited_episodes_judges_every_fact_as_one_read_per_episode_does(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        self.memory.blacklist = lists
        episodes = Episodes(self.db)
        ids = [add_episode(episodes, self.now - 600 - i, self.now - 60, f"会话{i}", apps=[f"App{i % 4}"]) for i in range(10)]
        self.db.execute("UPDATE episodes SET apps = 'x' WHERE id = ?", (ids[2],))
        self.db.execute("DELETE FROM episodes WHERE id = ?", (ids[3],))
        self.db.commit()
        lists.add("app_names", "app1")
        refs = [f"episode:{i}@2026-10-22" for i in ids] + [f"episode:0{ids[1]}@2026-10-22", f"episode:{ids[1]}",
                                                         "episode:", "episode:x@y", "line:abc", "requires:page_text"]
        evidences = [[], *([ref] for ref in refs), [refs[0], refs[1]], [refs[4], refs[5]], ["line:abc", refs[2]]]
        facts = [(source, json.dumps(evidence)) for source in SOURCES for evidence in evidences]
        hides, hides_text = judges(lists)

        def one_read_each(source, evidence):
            def hidden(ident):
                row = self.db.execute(f"{SELECT_DAY} WHERE e.id = ?", (ident,)).fetchone()
                return row is not None and episode_hidden(hides, row, hides_text) is not False
            return source in OBSERVED and any(hidden(ref.split(":", 1)[1].split("@", 1)[0])
                                              for ref in json.loads(evidence) if ref.startswith("episode:"))
        with self.memory.lock:
            judged = self.memory._judge(facts)
        expected = [one_read_each(*fact) for fact in facts]
        self.assertEqual([judged(*fact) for fact in facts], expected)
        self.assertEqual({True, False}, set(expected))

    def test_page_opinion_is_not_a_preference_and_names_need_confirmation(self):
        with self.assertRaises(ValueError):
            self.memory.add("喜欢猫", "observed_context", kind="preference")
        for kind in ("name", "birthday"):
            for source in ("asserted_by_user", "observed_context", "inferred_hypothesis"):
                with self.assertRaises(ValueError):
                    self.memory.add("小林", source, kind=kind)
        self.assertEqual(self.rows(), [])
        self.memory.add("小林", "confirmed_by_user", kind="name")
        self.memory.add("3月1日", "confirmed_by_user", kind="birthday")
        self.assertEqual([f["kind"] for f in self.memory.visible(None)], ["name", "birthday"])

    def test_pause_skips_new_facts_but_not_manual_ones(self):
        self.memory.set_paused(True)
        self.assertTrue(self.memory.paused())
        self.assertIsNone(self.memory.add("我在上海", "asserted_by_user"))
        self.assertEqual(self.rows(), [])
        manual = self.memory.add("我在北京", "asserted_by_user", manual=True)
        self.assertEqual([f["fact_id"] for f in self.memory.active()], [manual])
        self.assertEqual(self.memory.clear(), 1)
        self.assertTrue(self.memory.paused())
        self.db.close()
        self.db = open_store(self.path)
        self.assertTrue(Memory(self.db).paused())
        Memory(self.db).set_paused(False)
        self.assertFalse(Memory(self.db).paused())

    def test_a_high_score_never_confirms_a_fact(self):
        page = self.memory.add("在看猫的网页", "observed_context")
        for _ in range(5):
            self.assertEqual(self.memory.reinforce("在看猫的网页", source="observed_context"), page)
        [fact] = self.memory.active()
        self.assertEqual((fact["source"], round(fact["score"], 3)), ("observed_context", 5.0))
        self.assertEqual([f["source"] for f in self.memory.visible(None)], ["observed_context"])

    def test_delete_drops_text_of_every_version(self):
        fact = self.memory.add("我们约好周五打球", "asserted_by_user", kind="agreement")
        self.memory.correct(fact, "我们约好周六打球")
        self.memory.delete(fact)
        self.assertEqual(self.rows(fact), [(1, None, "asserted_by_user", "deleted"),
                                           (2, None, "asserted_by_user", "deleted")])
        self.assertEqual(self.memory.active(), [])
        for edit in (lambda: self.memory.correct(fact, "x"), lambda: self.memory.confirm(fact),
                     lambda: self.memory.delete("missing"), lambda: self.memory.correct("missing", "x")):
            with self.assertRaises(KeyError):
                edit()

    def test_a_delete_that_fails_part_way_changes_nothing_and_can_run_again(self):
        facts = [self.memory.add(text, "observed_context") for text in ("周末在写小说", "常去图书馆")]
        tables = ("memory_tombstones", "facts_fts", "fact_sightings")
        before = [self.db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in tables]
        executemany = self.db.executemany
        def full_disk(sql, rows):
            if sql.startswith("UPDATE facts SET state = 'deleted'"):
                raise sqlite3.OperationalError("database or disk is full")
            return executemany(sql, rows)
        with patch.object(self.db, "executemany", full_disk), self.assertRaises(sqlite3.OperationalError):
            self.memory.delete_since(0, ["observed_context"])
        self.db.commit()  # the next write on the shared connection commits nothing of the failed delete
        self.assertEqual([self.db.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in tables], before)
        self.assertEqual({f["fact_id"] for f in self.memory.active()}, set(facts))
        self.assertEqual(sorted(self.memory.delete_since(0, ["observed_context"])), sorted(facts))
        self.assertEqual(self.memory.active(), [])

    def test_a_deleted_fact_stays_suppressed_in_another_case_and_spacing(self):
        self.memory.delete(self.memory.add("I like Tea", "asserted_by_user"))
        self.assertTrue(self.memory._suppressed("i  like TEA"))

    def test_clear_removes_usage_only_for_the_deleted_scope(self):
        fact=self.memory.add("普通事实","asserted_by_user")
        name=self.memory.add("小林","confirmed_by_user",kind="name")
        self.memory.record_uses([(fact,1),(name,1)],"used-line","injected")
        self.memory.clear("facts")
        self.assertEqual(set(self.memory.uses()),{name})
        self.memory.clear("all")
        self.assertEqual(self.memory.uses(),{})

    def test_use_count_counts_every_line_past_the_recent_ones(self):
        often=self.memory.add("常用事实","asserted_by_user")
        lately=self.memory.add("新事实","asserted_by_user")
        for i in range(8):
            self.memory.record_uses([(often,1)],f"old-{i}","injected")
        self.memory.record_uses([(often,1)],"old-0","mentioned")
        for i in range(5):
            self.memory.record_uses([(lately,1)],f"new-{i}","injected")
        uses=self.memory.uses()
        self.assertEqual(len(uses[often]["recent_uses"]),len(uses[lately]["recent_uses"]))
        self.assertEqual((uses[often]["use_count"],uses[lately]["use_count"]),(8,5))

    def test_uses_count_distinct_lines_today_and_keep_the_latest_of_each_mode(self):
        fact=self.memory.add("事实","asserted_by_user")
        other=self.memory.add("另一条","asserted_by_user")
        self.now-=86400
        self.memory.record_uses([(fact,1)],"yesterday","mentioned")
        self.now+=86400
        for i in range(6):
            self.memory.record_uses([(fact,1)],f"line-{i % 3}","injected" if i<5 else "mentioned")
        self.memory.record_uses([(other,1)],"line-0","injected")
        uses=self.memory.uses()
        self.assertEqual({k:uses[fact][k] for k in ("uses_today","use_count")},{"uses_today":3,"use_count":4})
        self.assertEqual((uses[fact]["last_injected_at"],uses[fact]["last_mentioned_at"]),(self.now-5,self.now-2))  # uses() reads the clock once more
        self.assertEqual([(u["line_id"],u["mode"]) for u in uses[fact]["recent_uses"]],
                         [("line-2","mentioned"),("line-2","injected"),("line-1","injected"),("line-0","injected"),
                          ("yesterday","mentioned")])
        self.assertEqual((uses[other]["use_count"],uses[other]["last_mentioned_at"]),(1,None))


class SelectTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.db = open_store(Path(self.tmp.name) / "agentd.db")
        self.now = 100000.0
        self.memory = Memory(self.db, clock=lambda: self.now)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def add(self, text, source="asserted_by_user", kind="fact"):
        self.now += 1
        return self.memory.add(text, source, kind=kind)

    def test_correct_preserves_shared_v3_episode_and_sibling_facts(self):
        self.db.execute(
            "INSERT INTO episodes (id, start, end, title, description, threads, open_questions, apps, hosts,"
            " created_at, titles, typed, presence, user_actions, agent_actions, version, run_id, edited, owner)"
            " VALUES (1, 100, 200, 't', 'd', '[]', '[]', '[]', '[]', 100, '[]', 0, 'unknown', '[]', '[]', 3, 'r1', 0, NULL)"
        )
        self.db.commit()
        first = self.memory.add("我养了一只猫", "inferred_hypothesis", evidence=["episode:1@2026-10-22"])
        sibling = self.memory.add("我住在上海", "confirmed_by_user", evidence=["episode:1@2026-10-22"])
        self.memory.correct(first, "我养了一只狗")
        self.assertEqual(self.memory.text(first), "我养了一只狗")
        self.assertEqual(self.memory.text(sibling), "我住在上海")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM episodes WHERE id=1").fetchone()[0], 1)
        active = {f["fact_id"]: f for f in self.memory.active()}
        self.assertEqual(active[first]["evidence"], [])
        self.assertEqual(active[sibling]["evidence"], ["episode:1@2026-10-22"])


class ConsolidatedTest(unittest.TestCase):
    """Facts consolidated from episodes, as candidates or active, and their delete with the episodes."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.db = open_store(Path(self.tmp.name) / "agentd.db")
        self.now = 100000.0
        self.memory = Memory(self.db, clock=lambda: self.now)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def rows(self, fact_id):
        return self.db.execute("SELECT version, text, state FROM facts WHERE fact_id = ? ORDER BY id",
                               (fact_id,)).fetchall()

    def test_a_candidate_is_observed_or_inferred_and_never_injected(self):
        for source in ("asserted_by_user", "confirmed_by_user"):
            with self.assertRaises(ValueError):
                self.memory.add("我养的猫叫团子", source, state="candidate")
        with self.assertRaises(ValueError):
            self.memory.add("我养的猫叫团子", "inferred_hypothesis", state="corrected")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM facts").fetchone()[0], 0)
        seen = self.memory.add("我养的猫叫团子", "observed_context", evidence=["episode:1@2026-10-23"],
                               state="candidate")
        guess = self.memory.add("可能常在晚上写代码", "inferred_hypothesis", state="candidate")
        self.assertEqual(self.memory.revision, 2)
        self.assertEqual((self.rows(seen), self.rows(guess)), ([(1, "我养的猫叫团子", "candidate")],
                                                               [(1, "可能常在晚上写代码", "candidate")]))
        self.assertEqual(self.memory.active(), [])
        self.assertIsNone(self.memory.text(seen))
        self.memory.set_paused(True)
        self.assertIsNone(self.memory.add("可能喜欢猫", "inferred_hypothesis", state="candidate"))

    def test_delete_since_takes_candidates_too(self):
        self.memory.add("以前猜的", "inferred_hypothesis", state="candidate")
        self.now += 100
        candidate = self.memory.add("刚才猜的", "inferred_hypothesis", state="candidate")
        self.assertEqual(self.memory.delete_since(self.now, ("observed_context", "inferred_hypothesis")), [candidate])
        self.assertEqual(self.rows(candidate), [(1, None, "deleted")])


class FactMarksTest(unittest.TestCase):
    """Version history with who wrote each version, locked facts and facts marked 不再提及 (quiet)."""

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

    def test_fts5_search_ranks_matches_and_cleans_up_on_mutations(self):
        f1 = self.memory.add("平时喝绿茶", "asserted_by_user")
        f2 = self.memory.add("加班晚上常喝热美式咖啡和黑咖啡", "asserted_by_user")
        cand = self.memory.add("可能喜欢乌龙茶", "inferred_hypothesis", state="candidate")
        hits = self.memory.search("加班 美式咖啡")
        self.assertEqual([fid for fid, _ in hits], [f2])
        self.memory.correct(f2, "加班只喝冰水", expected_version=1)
        self.assertEqual(self.memory.search("美式咖啡"), [])
        self.assertEqual([fid for fid, _ in self.memory.search("冰水")], [f2])
        self.memory.delete(f1)
        self.assertEqual(self.memory.search("绿茶"), [])
        self.memory.reject(cand, expected_version=1)
        self.assertEqual(self.memory.search("乌龙茶", states=("active", "candidate")), [])
        self.memory.clear("all")
        self.assertEqual(self.memory.search("冰水"), [])


if __name__ == "__main__":
    unittest.main()
