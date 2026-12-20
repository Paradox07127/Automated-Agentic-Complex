"""Work-memory store: session summaries, task cards, day summaries and the chat injection text."""
import datetime
from pathlib import Path
import sys
import tempfile
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from infra.store import DataLifecycle, open_store
from personal.worklog import WorkLog

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
TODAY = "2026-11-04"
TABLES = ("session_summaries", "task_cards", "day_summaries")
L1 = {"title": "修 HostLink 断线重连", "goal": "断线后自动恢复会话", "goal_authority": "user_said", "did": [],
      "outcome": "swift test 通过", "status": "done", "blockers": [], "next_steps": [], "task_hint": "HostLink",
      "project": "Endfield", "user_facts": []}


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

    def test_delete_matching_removes_rows_a_hidden_title_appears_in(self):
        hidden = self.log.add_segment("foreground", "Secret|plan.doc", T0, T0 + 600, input_sha256="h",
                                      requires=[], sources=[])
        kept = self.segment()
        self.log.complete_segment(kept, L1)
        task = self.log.upsert_task(card("看 Secret 文档"))
        hides = lambda item: "Secret" in (item["app"] or "") or "Secret" in (item["title"] or "")  # noqa: E731
        self.assertEqual(set(self.log.delete_matching(hides)), {hidden, task})
        self.assertEqual([s["id"] for s in self.log.sessions_on(TODAY)], [kept])


if __name__ == "__main__":
    unittest.main()
