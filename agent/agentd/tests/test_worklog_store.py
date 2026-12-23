"""Work-memory store: session summaries, task cards, day summaries and the chat injection text."""
import datetime
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.store import DataLifecycle, open_store
from observation.blacklist import Blacklist
from personal.worklog import INJECT_TASKS, WorkLog
from support import deny_blacklist

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
TODAY = "2026-11-04"
TABLES = ("session_summaries", "task_cards", "day_summaries")
L1 = {"title": "修 HostLink 断线重连", "goal": "断线后自动恢复会话", "goal_authority": "user_said", "did": [],
      "outcome": "swift test 通过", "status": "done", "next_steps": [], "task_hint": "HostLink",
      "project": "Endfield"}


def card(title, **fields):
    return {"title": title, "goal": "目标", "goal_authority": "inferred", "status": "active",
            "status_authority": "inferred", "progress": "进展", "next_step": "下一步", "blockers": [],
            "project": "Endfield", "first_at": T0, "last_at": T0, "requires": [], **fields}


class WorkLogStoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / "agentd.sqlite"
        self.db = open_store(self.path)
        self.log = WorkLog(self.db, lambda: "aster", clock=lambda: T0 + 60)

    def tearDown(self):
        self.db.close()
        self.tmp.cleanup()

    def count(self, table):
        return self.db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]

    def segment(self, key="s1", start=T0, requires=("page_text",)):
        return self.log.add_segment("agent_session", key, start, start + 600, input_sha256="h", requires=requires,
                                    sources=["obs-1"], agent="claude", project="Endfield", cwd="/w")

    def test_data_lifecycle_clears_the_three_tables(self):
        self.log.complete_segment(self.segment(), L1)
        self.log.upsert_task(card("任务"))
        self.log.put_day("day", TODAY, {"timezone": "Asia/Shanghai", "headline": "h", "body": {}, "inject": "i",
                                        "partial": True, "sources": [], "requires": []})
        lifecycle = DataLifecycle([self.db])
        self.assertTrue(all(lifecycle.counts()[t] == 1 for t in TABLES))
        lifecycle.clear()
        self.assertEqual([self.count(t) for t in TABLES], [0, 0, 0])

    def test_a_result_asked_for_before_a_delete_is_not_stored(self):
        ident = self.segment()
        asked = self.log.generation
        self.log.delete_permissions({"typed_text"})
        self.assertFalse(self.log.complete_segment(ident, L1, generation=asked))
        self.assertIsNone(self.log.upsert_task(card("任务"), generation=asked))
        self.assertEqual(self.count("task_cards"), 0)

    def test_edit_task_with_a_stale_revision_is_a_conflict_and_changes_nothing(self):
        ident = self.log.upsert_task(card("标题"))
        self.log.upsert_task(card("标题二", id=ident))
        status, task = self.log.edit_task(ident, 1, goal="用户的目标")
        self.assertEqual((status, task["revision"], task["goal"]), ("conflict", 2, "目标"))
        [stored] = self.log.tasks()
        self.assertEqual((stored["goal"], stored["goal_authority"], stored["edited"], stored["revision"]),
                         ("目标", "inferred", False, 2))

    def test_an_edited_card_comes_back_only_as_the_lists_show_it(self):
        path = deny_blacklist(Path(self.tmp.name) / "blacklist.json")
        lists = Blacklist(path)
        log = self.log = WorkLog(self.db, lambda: "aster", clock=lambda: T0 + 60, blacklist=lists)
        secret, other = log.upsert_task(card("秘密任务")), log.upsert_task(card("别的任务"))
        lists.add("title_patterns", "秘密")
        # The summarizer rewrote the card between the user's read and edit: ("conflict", card) and ("ok", card).
        self.assertEqual(log.edit_task(secret, 0, goal="用户的目标"), ("conflict", None))
        self.assertEqual(log.edit_task(secret, 1, goal="用户的目标"), ("ok", None))
        status, shown = log.edit_task(other, 0, goal="用户的目标")
        self.assertEqual((status, shown["title"]), ("conflict", "别的任务"))
        status, shown = log.edit_task(other, 1, goal="用户的目标")
        self.assertEqual((status, shown["title"], shown["goal"]), ("ok", "别的任务", "用户的目标"))
        path.write_text("{", encoding="utf-8")  # lists that cannot be read hide every card
        self.assertEqual(log.edit_task(other, 0, goal="用户的目标"), ("conflict", None))

    def test_delete_permissions_removes_rows_that_required_the_revoked_consent(self):
        typed = self.segment("typed", requires=["typed_text", "page_text"])
        kept = self.segment("page", start=T0 + 700)
        for ident in (typed, kept):
            self.log.complete_segment(ident, L1)
        typed_task = self.log.upsert_task(card("打字任务", requires=["typed_text"]))
        page_task = self.log.upsert_task(card("页面任务", requires=["page_text"]))
        self.log.assign(kept, typed_task)
        for date, requires in (("2026-11-03", ["typed_text"]), (TODAY, ["page_text"])):
            self.log.put_day("day", date, {"timezone": "Asia/Shanghai", "headline": "h", "body": {}, "inject": "i",
                                           "partial": False, "sources": [], "requires": requires})
        deleted = self.log.delete_permissions({"typed_text"})
        self.assertEqual(set(deleted), {typed, typed_task, "aster-day-2026-11-03"})
        self.assertEqual([s["id"] for s in self.log.sessions_on(TODAY)], [kept])
        self.assertEqual([t["id"] for t in self.log.tasks()], [page_task])
        self.assertIsNone(self.log.day("2026-11-03"))
        self.assertIsNotNone(self.log.day(TODAY))
        self.assertEqual([s["id"] for s in self.log.pending_sessions()], [kept])

    def test_a_delete_that_fails_part_way_leaves_every_row_for_the_next_one(self):
        session = self.segment()
        self.log.complete_segment(session, L1)
        task = self.log.upsert_task(card("页面任务", requires=["page_text"]))
        self.log.assign(session, task)
        self.log.put_day("day", TODAY, {"timezone": "Asia/Shanghai", "headline": "h", "body": {}, "inject": "i",
                                        "partial": False, "sources": [session], "requires": ["page_text"]})
        before, generation = [self.count(t) for t in TABLES], self.log.generation
        def full_disk(run):
            def statement(sql, *args):
                if sql.startswith("DELETE FROM task_cards"):
                    raise sqlite3.OperationalError("database or disk is full")
                return run(sql, *args)
            return statement
        for delete in (lambda: self.log.delete_permissions({"page_text"}), self.log.clear):
            with patch.object(self.db, "executemany", full_disk(self.db.executemany)), \
                    patch.object(self.db, "execute", full_disk(self.db.execute)), \
                    self.assertRaises(sqlite3.OperationalError):
                delete()
            self.db.commit()  # the next write on the shared connection commits nothing of the failed delete
            self.assertEqual(([self.count(t) for t in TABLES], self.log.generation), (before, generation))
            self.assertEqual(self.db.execute("SELECT task_id FROM session_summaries").fetchone(), (task,))
        self.assertEqual(set(self.log.delete_permissions({"page_text"})), {session, task, f"aster-day-{TODAY}"})
        self.assertEqual([self.count(t) for t in TABLES], [0, 0, 0])

    def test_delete_matching_removes_rows_a_hidden_title_appears_in(self):
        hidden = self.log.add_segment("foreground", "Secret|plan.doc", T0, T0 + 600, input_sha256="h",
                                      requires=[], sources=[])
        kept = self.segment()
        self.log.complete_segment(kept, L1)
        task = self.log.upsert_task(card("看 Secret 文档"))
        hides = lambda item: "Secret" in (item["app"] or "") or "Secret" in (item["title"] or "")  # noqa: E731
        self.assertEqual(set(self.log.delete_matching(hides)), {hidden, task})
        self.assertEqual([s["id"] for s in self.log.sessions_on(TODAY)], [kept])

    def test_reads_leave_out_what_the_lists_hide_now_and_show_it_again_once_the_entry_goes(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        log = self.log = WorkLog(self.db, lambda: "aster", clock=lambda: T0 + 60, blacklist=lists)
        secret = log.add_segment("agent_session", "s1", T0, T0 + 600, input_sha256="h", requires=[], sources=[],
                                 agent="Secret")
        other = self.segment("s2", T0 + 600, requires=())
        for ident in (secret, other):
            log.complete_segment(ident, L1)
        task, mine = log.upsert_task(card("秘密任务")), log.upsert_task(card("别的任务"))
        log.assign(secret, task)
        log.assign(other, mine)
        log.put_day("day", TODAY, {"timezone": "Asia/Shanghai", "headline": "h", "body": {}, "inject": "i",
                                   "partial": True, "sources": [secret, other], "requires": []})

        def shown():
            return ([s["id"] for s in log.sessions_on(TODAY)], [c["id"] for c in log.tasks()],
                    [s["id"] for s in log.sessions_for_task(task)], log.task(task) is not None,
                    log.day(TODAY) is not None, "秘密任务" in log.inject(T0 + 700))
        everything = ([secret, other], [mine, task], [secret], True, True, True)
        self.assertEqual(shown(), everything)
        lists.add("app_names", "secret")
        self.assertEqual(shown(), ([other], [mine], [], False, False, False))
        lists.remove("app_names", "secret")
        self.assertEqual(shown(), everything)
        # A card whose fields cannot be read is not shown, nor deleted.
        self.db.execute("UPDATE task_cards SET blockers = 'x' WHERE id = ?", (mine,))
        self.db.commit()
        self.assertEqual([c["id"] for c in log.tasks()], [task])
        self.assertEqual(set(log.delete_matching(lambda window: True)), {secret, other, task, f"aster-day-{TODAY}"})
        self.assertEqual(self.count("task_cards"), 1)

    def test_a_card_or_day_from_no_app_is_read_in_either_mode_unless_a_title_rule_or_unreadable_lists_hide_it(self):
        path = deny_blacklist(Path(self.tmp.name) / "blacklist.json")
        lists = Blacklist(path)
        log = self.log = WorkLog(self.db, lambda: "aster", clock=lambda: T0 + 60, blacklist=lists)
        coding = self.segment()
        log.complete_segment(coding, L1)
        errand, code = log.upsert_task(card("角色的差事")), log.upsert_task(card("写代码"))
        log.assign(coding, code)
        # Its session row is gone: the day is judged by what is left of it.
        log.put_day("day", TODAY, {"timezone": "Asia/Shanghai", "headline": "角色跑了差事", "body": {}, "inject": "i",
                                   "partial": True, "sources": ["ses-gone"], "requires": []})

        def shown():
            return [c["id"] for c in log.tasks()], log.day(TODAY) is not None, "角色的差事" in log.inject(T0 + 700)
        self.assertEqual(shown(), ([code, errand], True, True))
        lists.set_mode("allow")
        self.assertEqual(shown(), ([errand], True, True))
        lists.add("app_names", "claude", allow=True)  # the coding card is still judged by its agent
        self.assertEqual(shown(), ([code, errand], True, True))
        lists.set_mode("deny")
        lists.add("title_patterns", "角色")
        self.assertEqual(shown(), ([code], False, False))
        lists.remove("title_patterns", "角色")
        path.write_text("{", encoding="utf-8")
        self.assertEqual(shown(), ([], False, False))

    def test_the_chat_text_judges_no_more_cards_than_it_can_hold(self):
        lists = Blacklist(deny_blacklist(Path(self.tmp.name) / "blacklist.json"))
        log = WorkLog(self.db, lambda: "aster", clock=lambda: T0 + 60, blacklist=lists)
        now = T0 + 3 * 86400
        for n in range(300):  # done cards are never cleared away
            ident = log.upsert_task(card(f"卡{n}", status=("active", "done", "parked")[n % 3], last_at=now - n * 600,
                                         next_step=None if n % 4 else "下一步", project=("Endfield", None)[n % 5 == 0]))
            session = self.segment(f"s{n}", start=now - n * 600 - 600)
            log.complete_segment(session, L1)
            log.assign(session, ident)
        lists.add("title_patterns", "卡4$")  # hides a card the text would show
        hides, loads = Blacklist.hides, Blacklist._load
        calls = {"hides": 0, "load": 0}

        def counted(name, real):
            def call(*args, **kwargs):
                calls[name] += 1
                return real(*args, **kwargs)
            return call
        with patch.object(Blacklist, "hides", counted("hides", hides)), \
                patch.object(Blacklist, "_load", counted("load", loads)):
            text = log.inject(now, ("Endfield",))
        self.assertIn("- 卡12 (Endfield, active)", text)
        self.assertNotIn("卡4 ", text)
        self.assertEqual(text.count("\n- "), INJECT_TASKS)
        # Each of the INJECT_TASKS + 1 cards judged has one session: under 60 windows and texts apiece.
        self.assertLessEqual(calls["hides"], (INJECT_TASKS + 1) * 60)
        self.assertEqual(calls["load"], 3)  # one for each read: today, yesterday, the cards


if __name__ == "__main__":
    unittest.main()
