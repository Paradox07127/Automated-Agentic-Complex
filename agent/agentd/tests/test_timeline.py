"""observation.timeline.Timeline and POST /context/timeline."""
import json
import sqlite3
from pathlib import Path
import sys
import tempfile
import time
import types
import unittest

import support
from support import UI, deny_blacklist
from infra.store import truncate_owed  # noqa: E402
from observation.attention import AttentionStore  # noqa: E402
from observation.blacklist import Blacklist  # noqa: E402
from observation.timeline import SCHEMA_VERSION, Timeline  # noqa: E402
from daemon.agentd_server import AgentdServer  # noqa: E402

T0 = 1_800_000_000.0  # a segment start
FIXTURE = Path(__file__).resolve().parents[3] / "protocol" / "C6-agentd-api" / "fixtures" / "context-timeline.json"


def row(ts, **extra):
    """One checked record as _timeline_record returns it."""
    return {"ts": ts, "kind": "click", "app": "Code", "bundle_id": "x.Code", "pid": 7, "window_id": 3,
            "window_title": "server.py", "url_host": None,
            "target": {"role": "AXButton", "subrole": None, "title": "Run", "description": None,
                       "identifier": "run", "value": "写一半"},
            "keys": None, "text": None, "tree": {"mode": "diff", "text": "+ AXButton Run"}, **extra}


class TimelineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        self.root = Path(self.tmp.name)
        self.now = T0 + 3000
        self.timeline = self.open(Blacklist(deny_blacklist(self.root / "blacklist.json")))

    def tearDown(self):
        self.tmp.cleanup()

    def open(self, blacklist):
        timeline = Timeline(self.root / "timeline.sqlite", blacklist, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        return timeline

    def test_a_file_of_another_schema_version_starts_over(self):
        path = self.root / "old.sqlite"
        db = sqlite3.connect(str(path))
        db.execute("CREATE VIRTUAL TABLE summaries USING fts5(text, screen UNINDEXED, typed UNINDEXED, tokenize='unicode61')")
        db.execute("INSERT INTO summaries (rowid, text, screen, typed) VALUES (?, '旧摘要', 0, 0)", (int(T0),))
        db.execute("CREATE TABLE now (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)")
        db.execute("INSERT INTO now VALUES (1, ?)", (json.dumps({"app": "Code", "since": T0, "actions": []}),))
        db.commit()
        db.close()
        timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        self.assertEqual(timeline.db.execute("PRAGMA user_version").fetchone()[0], SCHEMA_VERSION)
        self.assertEqual(timeline.summaries(), [])
        self.assertIsNone(timeline.now()["app"])
        self.assertEqual(timeline.delete_hidden(lambda window: False), 0)

    def test_a_word_of_a_stored_summary_finds_it_until_it_is_deleted(self):
        path, segment, text = self.root / "words.sqlite", int(T0), "# 修复导出分页\n用户在修复 parser 的分页问题，测试已经通过"
        db = Timeline(path, self.timeline.blacklist, clock=lambda: self.now).db
        db.execute("DROP TABLE summaries")  # the table of a file whose summaries were found by whole runs of Chinese
        db.execute("CREATE VIRTUAL TABLE summaries USING fts5(text, screen UNINDEXED, typed UNINDEXED, windows UNINDEXED,"
                   " tokenize='unicode61')")
        db.execute("INSERT INTO summaries (rowid, text, screen, typed, windows) VALUES (?, ?, 1, 0, '[]')", (segment, text))
        db.commit()
        db.close()
        timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
        self.addCleanup(timeline.close)
        for query in ("分页", "导出", "测试", "修复导出分页", "Parser", "parser 分页"):
            self.assertEqual(timeline.search_summaries(query), [{"segment": segment, "text": text}], query)
        self.assertEqual(timeline.search_summaries("parser 预算"), [])
        timeline.clear_trees()
        self.assertEqual(timeline.summaries(), [])
        self.assertNotIn("分页".encode(), path.read_bytes() + Path(f"{path}-wal").read_bytes())

    def test_a_cleared_span_takes_no_late_record(self):
        self.timeline.clear(since=T0)
        self.assertEqual(self.timeline.ingest([row(self.now - 1), row(self.now + 1)]), 1)

    def test_a_summary_goes_after_30_days_or_with_the_shorter_history_retention(self):
        ages = {31: int(T0) - 31 * 86400, 8: int(T0) - 8 * 86400, 1: int(T0) - 86400}
        for retention, kept in ((None, {8, 1}), (30 * 86400, {8, 1}), (7 * 86400, {1})):
            with self.subTest(retention=retention):
                self.timeline.clear()
                for segment in ages.values():
                    self.assertTrue(self.timeline.add_summary(segment, "分页", self.timeline.revision))
                self.timeline.retention = lambda: retention
                self.timeline.expire(T0)
                self.assertEqual(self.timeline.summarized(), {ages[age] for age in kept})
                revision = self.timeline.revision
                self.timeline.expire(T0)
                self.assertEqual(self.timeline.revision, revision)

    def test_clear_typed_text_and_a_stale_generation_drop_the_text(self):
        generation = self.timeline.typed_generation
        self.timeline.ingest([row(T0 + 1, text="你好")])
        self.assertEqual(self.timeline.clear_typed_text(dry=True), 1)
        self.timeline.clear_typed_text()
        self.timeline.ingest([row(T0 + 2, text="再见")], typed_generation=generation)
        records = self.timeline.records(int(T0))
        self.assertEqual([(r["text"], r["target"]["value"]) for r in records], [(None, None), (None, None)])
        self.assertEqual(records[0]["target"]["title"], "Run")
        self.assertEqual(records[0]["tree"], {"mode": "diff", "text": "+ AXButton Run"})

    def test_what_a_clear_a_reader_blocked_removes_leaves_the_disk_once_the_reader_goes(self):
        marker = "TIMELINE-MARKER-" + "93b4e1" * 6
        target = {**row(0)["target"], "value": marker}
        clears = {"clear": lambda t: t.clear(), "delete_hidden": lambda t: t.delete_hidden(lambda window: True),
                  "clear_typed_text": lambda t: t.clear_typed_text(), "clear_trees": lambda t: t.clear_trees()}
        records = {"clear": {"window_title": marker}, "delete_hidden": {"window_title": marker},
                   "clear_typed_text": {"kind": "type", "text": marker, "target": target},
                   "clear_trees": {"tree": {"mode": "full", "text": marker}}}
        for name, clear in clears.items():
            with self.subTest(name):
                path = self.root / f"{name}.sqlite"
                timeline = Timeline(path, self.timeline.blacklist, clock=lambda: self.now)
                self.addCleanup(timeline.close)
                timeline.db.execute("PRAGMA busy_timeout=50")
                timeline.ingest([row(self.now - 5, **records[name])])
                reader = sqlite3.connect(path)
                reader.execute("BEGIN")
                reader.execute("SELECT COUNT(*) FROM timeline").fetchone()  # its snapshot holds the marker
                clear(timeline)
                wal = Path(f"{path}-wal")
                self.assertTrue(marker.encode() in wal.read_bytes(), "the reader did not block the checkpoint")
                reader.close()
                truncate_owed()  # as the daemon does each minute
                self.assertFalse(marker.encode() in (wal.read_bytes() if wal.exists() else b""), "left in the -wal")
                self.assertFalse(marker.encode() in path.read_bytes(), "left in the main file")


class TimelineServerTest(unittest.TestCase):
    request = support.request

    def setUp(self):
        support.enable_plugins(self, "screen_awareness")
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=sys.platform == "win32")
        state = Path(self.tmp.name)
        self.now = time.time()
        clock = lambda: self.now  # noqa: E731
        self.server = AgentdServer(("127.0.0.1", 0), "hook-token", UI)
        self.server.clock = clock
        blacklist = Blacklist(deny_blacklist(state / "blacklist.json"))
        self.server.attention = AttentionStore(state / "attention.sqlite", blacklist, clock=clock)
        self.addCleanup(self.server.attention.close)
        self.server.timeline = Timeline(state / "timeline.sqlite", blacklist, clock=clock)
        self.addCleanup(self.server.timeline.close)
        self.thread = support.serve_in_thread(self.server)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(2)
        self.tmp.cleanup()

    def record(self, ago=0.0, **extra):
        return {"ts": self.now - ago, "kind": "text_input", "app": "Code", "bundle_id": "x.Code", "pid": 1,
                "window_id": 9, "window_title": "server.py", "url_host": None,
                "target": {"role": "AXTextArea", "subrole": None, "title": "编辑器", "description": None,
                           "identifier": "editor", "value": "写一半"},
                "keys": None, "text": "写一半", "tree": {"mode": "full", "text": "AXWindow server.py"}, **extra}

    def post(self, *records):
        return self.request("POST", "/context/timeline", {"records": list(records)})

    def save(self, **settings):
        path = Path(self.tmp.name) / "config.json"
        path.write_text(json.dumps(settings), encoding="utf-8")
        self.server.privacy_config = str(path)

    def share_window_text(self, level="window"):
        self.server.capture = types.SimpleNamespace(share_text=True, vision=None, tick=lambda: None)
        self.save(share_window_text=True, screen_context_level=level, share_typed_text=True, share_actions=True)

    def secure_input(self, on):
        front = {"app": "Code", "bundle_id": "x.Code", "pid": 1, "window_id": 9, "title": "server.py"}
        self.assertEqual(self.request("POST", "/user/coarse", {"ts": self.now, "idle_s": 0.0, "window": {
            "front": front, "mouse": None, "secure_input": on}})[0], 200)

    def stored(self):
        timeline = self.server.timeline
        return [r for s in timeline.segments() for r in timeline.records(s["segment"])]

    def test_the_c6_sample_is_accepted(self):
        sample = json.loads(FIXTURE.read_text(encoding="utf-8"))
        for i, item in enumerate(sample["records"]):
            item["ts"] = self.now - len(sample["records"]) + i
        self.assertEqual(self.request("POST", "/context/timeline", sample),
                         (200, {"stored": len(sample["records"]), "dropped": 0}))

    def test_records_from_an_ended_pause_are_dropped(self):
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": True})[0], 200)
        self.now += 10
        self.assertEqual(self.request("PUT", "/observation/quiet", {"on": False})[0], 200)
        self.now += 10
        self.assertEqual(self.post(self.record(15), self.record()), (200, {"stored": 1, "dropped": 1}))

    def test_without_share_actions_nothing_is_stored(self):
        for settings in ({"share_actions": False}, {}):
            with self.subTest(settings=settings):
                self.save(share_window_text=True, screen_context_level="window", **settings)
                self.assertEqual(self.post(self.record()), (200, {"paused": True}))
                self.assertEqual(self.stored(), [])

    def test_secure_input_keeps_no_text_value_or_tree(self):
        self.server.share_typed_text = True
        self.secure_input(True)
        self.share_window_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        [stored] = self.stored()
        self.assertEqual((stored["tree"], stored["text"], stored["target"]["value"]), (None, None, None))

    def test_without_typed_text_text_and_value_go_and_the_tree_stays(self):
        self.share_window_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        [stored] = self.stored()
        self.assertEqual((stored["text"], stored["target"]["value"], stored["target"]["title"]), (None, None, "编辑器"))
        self.assertEqual(stored["tree"], {"mode": "full", "text": "AXWindow server.py"})

    def test_revoking_typed_text_drops_the_kept_text(self):
        self.server.share_typed_text = True
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        self.server.share_typed_text = False
        self.server.sync_privacy()
        [stored] = self.stored()
        self.assertEqual((stored["text"], stored["target"]["value"]), (None, None))

    def test_revoking_window_text_drops_the_kept_trees(self):
        self.share_window_text()
        self.assertEqual(self.post(self.record()), (200, {"stored": 1, "dropped": 0}))
        self.server.capture = None
        self.server.sync_privacy()
        [stored] = self.stored()
        self.assertIsNone(stored["tree"])

    def test_startup_drops_the_kept_trees_only_without_window_text(self):
        from daemon.start_observation import startup_privacy
        timeline = self.server.timeline
        record = self.record()
        timeline.ingest([{**record, "text": None, "target": {**record["target"], "value": None}}])
        [segment] = [s["segment"] for s in timeline.segments()]
        timeline.add_summary(segment, "screen", timeline.revision)
        self.share_window_text("focused")
        startup_privacy(self.server)
        [stored] = self.stored()
        self.assertEqual(stored["tree"], {"mode": "full", "text": "AXWindow server.py"})
        self.assertEqual(timeline.summarized(), {segment})
        self.server.capture = None
        startup_privacy(self.server)
        [stored] = self.stored()
        self.assertIsNone(stored["tree"])
        self.assertEqual(timeline.summarized(), set())
