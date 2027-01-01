"""Work-memory store: session summaries, day summaries and the chat injection text."""
from concurrent.futures import ThreadPoolExecutor
import datetime
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from daemon.start_storage import follow_work_records
from infra.store import DataLifecycle, open_store
from personal.worklog import WorkLog

T0 = datetime.datetime(2026, 11, 4, 10, 0).timestamp()
TODAY = "2026-11-04"
TABLES = ("session_summaries", "day_summaries")
L1 = {"title": "修 HostLink 断线重连", "goal": "断线后自动恢复会话", "did": [],
      "outcome": "swift test 通过", "status": "done", "next_steps": [], "task_hint": "HostLink",
      "project": "Endfield"}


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

    def segment(self, key="s1", start=T0, requires=("window_text",)):
        return self.log.add_segment("agent_session", key, start, start + 600, input_sha256="h", requires=requires,
                                    sources=["obs-1"], agent="claude", project="Endfield", cwd="/w")

    def test_a_report_that_cannot_be_dismissed_leaves_its_week_and_the_store_as_they_were(self):
        report = {"headline": "h", "body": {}, "inject": "", "partial": False, "requires": []}
        self.log.put_day("day", TODAY, {**report, "sources": [self.segment()]})
        self.log.put_day("week", "2026-11-02", {**report, "sources": [f"aster-day-{TODAY}"]})
        before = self.db.execute("SELECT * FROM day_summaries ORDER BY id").fetchall()
        self.db.execute("CREATE TEMP TRIGGER full BEFORE INSERT ON day_summaries BEGIN SELECT RAISE(ABORT, 'full'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.log.dismiss_day(TODAY)
        self.assertFalse(self.db.in_transaction)
        self.assertEqual(self.db.execute("SELECT * FROM day_summaries ORDER BY id").fetchall(), before)

    def test_the_words_said_to_a_coding_tool_no_longer_tie_a_record_to_typed_text(self):
        both, summaries = ["agent_sessions", "typed_text"], "tl-1793800200"
        session = self.segment("s", requires=both)
        for period, date, sources in (("day", "2026-11-03", [session]), ("day", TODAY, [session, summaries]),
                                      ("week", "2026-10-26", ["aster-day-2026-11-03"]), ("week", "2026-11-02", [f"aster-day-{TODAY}"])):
            self.log.put_day(period, date, {"headline": "h", "body": {}, "inject": "", "partial": False, "sources": sources,
                                            "requires": both})
        follow_work_records(NS(db=self.db, lock=self.log.lock))
        self.assertEqual({(period, date): requires for period, date, requires in
                          self.db.execute("SELECT period, date, json(requires) FROM day_summaries")},
                         {("day", "2026-11-03"): '["agent_sessions"]', ("week", "2026-10-26"): '["agent_sessions"]',
                          ("day", TODAY): json.dumps(both, separators=(",", ":")), ("week", "2026-11-02"): json.dumps(both, separators=(",", ":"))})
        self.log.delete_permissions({"typed_text"})
        self.assertEqual([self.count(t) for t in TABLES], [1, 2])
        self.log.delete_permissions({"agent_sessions"})
        self.assertEqual([self.count(t) for t in TABLES], [0, 0])

    def test_a_restart_keeps_the_permissions_of_previous_headlines_and_expired_days(self):
        both = ["agent_sessions", "typed_text"]
        session = self.segment("older", requires=both)
        report = {"headline": "typed", "body": {}, "inject": "", "partial": False, "requires": both}
        day = self.log.put_day("day", "2026-11-03", {**report, "sources": [session, "tl-1793800200"]})
        self.log.clock = lambda: T0 + 120
        week = self.log.put_day("week", "2026-11-02", {**report, "sources": [day]})
        later = self.log.put_day("day", TODAY, {**report, "sources": ["episode:chat"]})
        next_session = self.segment("next", start=T0 + 5 * 86400, requires=both)
        next_day = self.log.put_day("day", "2026-11-09", {**report, "sources": [next_session]})
        next_week = self.log.put_day("week", "2026-11-09", {**report, "sources": [next_day]})
        self.log.expire_days(T0 + 90)
        follow_work_records(NS(db=self.db, lock=self.log.lock))
        follow_work_records(NS(db=self.db, lock=self.log.lock))
        self.assertEqual(set(self.log.delete_permissions({"typed_text"})), {week, later, next_week})

    def test_data_lifecycle_clears_both_tables(self):
        self.log.complete_segment(self.segment(), L1)
        self.log.put_day("day", TODAY, {"timezone": "Asia/Shanghai", "headline": "h", "body": {}, "inject": "i",
                                        "partial": True, "sources": [], "requires": []})
        lifecycle = DataLifecycle([self.db])
        self.assertTrue(all(lifecycle.counts()[t] == 1 for t in TABLES))
        lifecycle.clear()
        self.assertEqual([self.count(t) for t in TABLES], [0, 0])

    def test_a_switch_during_dismissal_leaves_the_other_characters_report_intact(self):
        self.log.character = lambda: character
        for character in ("birch", "aster"):
            self.log.put_day("day", TODAY, {"headline": character, "body": {}, "inject": "", "partial": False,
                                            "sources": [], "requires": []})

        def switch_if_free():
            nonlocal character
            if self.log.lock.acquire(blocking=False):
                try:
                    with self.log.changing_character():
                        character = "birch"
                finally:
                    self.log.lock.release()

        put = self.log.put_day
        with ThreadPoolExecutor(1) as worker:
            def put_during_switch(*args, **kwargs):
                worker.submit(switch_if_free).result()
                return put(*args, **kwargs)

            self.log.put_day = put_during_switch
            self.log.dismiss_day(TODAY)
        self.assertEqual(dict(self.db.execute("SELECT character_id, state FROM day_summaries")),
                         {"aster": "dismissed", "birch": "completed"})

    def test_a_result_asked_for_before_a_delete_is_not_stored(self):
        ident = self.segment()
        asked = self.log.generation
        self.log.delete_permissions({"typed_text"})
        self.assertFalse(self.log.complete_segment(ident, L1, generation=asked))

    def test_delete_permissions_removes_rows_that_required_the_revoked_consent(self):
        typed = self.segment("typed", requires=["typed_text", "window_text"])
        kept = self.segment("page", start=T0 + 700)
        for ident in (typed, kept):
            self.log.complete_segment(ident, L1)
        for date, requires in (("2026-11-03", ["typed_text"]), (TODAY, ["window_text"])):
            self.log.put_day("day", date, {"timezone": "Asia/Shanghai", "headline": "h", "body": {}, "inject": "i",
                                           "partial": False, "sources": [], "requires": requires})
        deleted = self.log.delete_permissions({"typed_text"})
        self.assertEqual(set(deleted), {typed, "aster-day-2026-11-03"})
        self.assertEqual([s["id"] for s in self.log.sessions_on(TODAY)], [kept])
        self.assertIsNone(self.log.day("2026-11-03"))
        self.assertIsNotNone(self.log.day(TODAY))

    def test_delete_matching_removes_rows_a_hidden_title_appears_in(self):
        hidden = self.log.add_segment("agent_session", "s0", T0, T0 + 600, input_sha256="h", requires=[], sources=[],
                                      agent="Secret")
        kept = self.segment()
        self.log.complete_segment(kept, L1)
        hides = lambda item: "Secret" in (item["app"] or "") or "Secret" in (item["title"] or "")  # noqa: E731
        self.assertEqual(set(self.log.delete_matching(hides)), {hidden})
        self.assertEqual([s["id"] for s in self.log.sessions_on(TODAY)], [kept])
